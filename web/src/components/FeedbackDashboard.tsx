import { feedbackPublicationTrend } from '@core/operations-feedback-dashboard.js';
import type { buildFeedbackAnalytics, FeedbackAnalyticsRow } from '@core/operations-feedback-analytics.js';
import { FeedbackPerformanceCharts } from './FeedbackPerformanceCharts.js';
import { FeedbackTopics } from './FeedbackTopics.js';

type Analysis = ReturnType<typeof buildFeedbackAnalytics>;
const labels = { xhs: '小红书', douyin: '抖音', x: 'X' };
const format = (value: number | null, exact = true) => value === null ? '未取得' : `${exact ? '' : '约 '}${value.toLocaleString('zh-CN', { maximumFractionDigits: 1 })}`;
const metricLabel = (key: string, platform: string) => key === 'views' ? platform === 'douyin' ? '播放量' : '浏览量' : ({ likes: '点赞', saves: '收藏', comments: '评论', shares: '分享', followersGained: '作品涨粉' })[key] || key;

function Bar({ value, max }: { value: number | null; max: number }) {
  return <span className="feedback-dashboard__track" aria-hidden="true"><span style={{ width: `${value === null || max === 0 ? 0 : value / max * 100}%` }}/></span>;
}

export function FeedbackDashboard({ analysis, disabled, onOpen, onOpenAllWorks }: { analysis: Analysis; disabled: boolean; onOpen: (id: string) => void; onOpenAllWorks?: () => void }) {
  const metric = analysis.filtersNormalized.metric;
  return <div className="feedback-dashboard" aria-label="运营看板">
    {!analysis.rows.length && <p className="feedback-dashboard__empty">当前范围没有作品，请调整账号或发布日期。</p>}
    {analysis.overview.map(group => {
      const rows = analysis.rows.filter(row => row.platform === group.platform);
      const ranked = rows.filter(row => row.selectedMetric?.status === 'available' && row.selectedMetric.value !== null).slice(0, 5);
      const max = Math.max(0, ...ranked.map(row => row.selectedMetric!.value!));
      const trend = feedbackPublicationTrend(analysis, group.platform);
      const trendMax = Math.max(1, ...trend.points.map(point => point.count));
      const keys = ['views', 'likes', 'saves', 'comments', ...(group.metrics.followersGained.known ? ['followersGained'] : [])] as Array<keyof typeof group.metrics>;
      const multiPlatform = analysis.overview.length > 1;
      return <section key={group.key} data-platform={group.platform} className="feedback-dashboard__platform">
        {multiPlatform && <div className="feedback-dashboard__heading"><h3>{labels[group.platform]}</h3></div>}
        <div className="feedback-dashboard__cards">
          <div className="feedback-dashboard__stat">
            <strong className="feedback-dashboard__value">{group.publicationCount.toLocaleString('zh-CN')}</strong>
            <div className="feedback-dashboard__stat-meta"><span>已记录作品</span><small>篇</small></div>
          </div>
          {keys.map(key => <div key={key} className="feedback-dashboard__stat">
            <strong className="feedback-dashboard__value">{format(group.metrics[key].value, group.metrics[key].exact)}</strong>
            <div className="feedback-dashboard__stat-meta"><span>{metricLabel(key, group.platform)}</span><small>{group.metrics[key].known}/{group.publicationCount}</small></div>
          </div>)}
        </div>
        <div className="feedback-dashboard__charts">
          <FeedbackTopics rows={rows} metric={metric} label={metricLabel(metric,group.platform)} disabled={disabled} onOpen={onOpen}/>
          <section className="feedback-dashboard__chart feedback-dashboard__chart--equal" aria-label="发布数量趋势">
            <div className="feedback-dashboard__heading"><h4>发布数量</h4><span className="feedback-dashboard__chip">{trend.stepDays === 1 ? '按日' : `每 ${trend.stepDays} 天`} · 北京时间</span></div>
            {trend.points.length ? <>
              <div className="feedback-dashboard__columns" role="list" aria-label={`${labels[group.platform]}发布数量`}>
                {trend.points.map(point => <div key={point.date} role="listitem" tabIndex={0} className="feedback-dashboard__column" aria-label={`${point.date}${point.date === point.endDate ? '' : ` 至 ${point.endDate}`}：${point.count} 篇`} title={`${point.date}${point.date === point.endDate ? '' : ` 至 ${point.endDate}`}：${point.count} 篇`}>
                  <span className="feedback-dashboard__column-value">{point.count}</span><span className="feedback-dashboard__column-track"><i style={{ height: `${point.count / trendMax * 100}%` }}/></span>
                </div>)}
              </div>
              <div className="feedback-dashboard__axis"><span>{trend.points[0]!.date}</span><span>{trend.points[trend.points.length - 1]!.endDate}</span></div>
            </> : <p className="feedback-dashboard__empty">暂无发布时间数据</p>}
            {trend.unknown > 0 && <small className="feedback-dashboard__note">未计入 · {trend.unknown} 篇无发布时间</small>}
          </section>
          <section className="feedback-dashboard__chart feedback-dashboard__chart--equal" aria-label="优秀作品">
            <div className="feedback-dashboard__heading">
              <h4>优秀作品</h4>
              <div className="feedback-dashboard__heading-tools">
                <span className="feedback-dashboard__chip">Top 5 · {metricLabel(metric, group.platform)}</span>
                {onOpenAllWorks && (
                  <button type="button" className="ghost-button feedback-dashboard__all-btn" disabled={disabled} onClick={onOpenAllWorks}>
                    查看全部作品
                  </button>
                )}
              </div>
            </div>
            {ranked.length ? <ol className="feedback-dashboard__bars feedback-dashboard__bars--ranked">{ranked.map((row, idx) => <li key={row.publication.id}>
              <button disabled={disabled} onClick={() => onOpen(row.publication.id)} title={row.publication.title}>
                <span className={`feedback-topics__rank${idx < 3 ? ' is-top' : ''}`}>{idx + 1}</span>
                <span className="feedback-dashboard__bar-label">{row.publication.title}</span>
              </button>
              <strong>{format(row.selectedMetric!.value, row.selectedMetric!.exact)}</strong>
              <Bar value={row.selectedMetric!.value} max={max}/>
            </li>)}</ol> : <p className="feedback-dashboard__empty">暂无{metricLabel(metric, group.platform)}数据</p>}
          </section>
          <FeedbackPerformanceCharts rows={rows} accounts={analysis.groups.accounts.filter(account=>account.platform===group.platform)} metric={metric} label={metricLabel(metric,group.platform)} disabled={disabled} onOpen={onOpen}/>
        </div>
      </section>;
    })}
  </div>;
}

/** Lifetime observations, not a synthetic daily-growth curve. Missing values break the line. */
export function FeedbackHistoryChart({ row, metric, label }: { row: FeedbackAnalyticsRow; metric: Analysis['filtersNormalized']['metric']; label: string }) {
  const points = row.historySeries.map(snapshot => ({ time: Date.parse(snapshot.observedAt), metric: snapshot.metrics[metric] }));
  const available = points.filter(point => point.metric?.status === 'available' && point.metric.value !== null);
  if (available.length < 2) return <p className="research-muted">尚无足够的历史记录，暂不绘制变化曲线。</p>;
  const first = points[0]!.time, last = points[points.length - 1]!.time;
  const max = Math.max(1, ...available.map(point => point.metric.value!));
  let path = '', connected = false;
  const plotted = points.map(point => {
    if (point.metric?.status !== 'available' || point.metric.value === null) { connected = false; return null; }
    const x = 48 + (point.time - first) / Math.max(1, last - first) * 704, y = 150 - point.metric.value / max * 125;
    path += `${connected ? 'L' : 'M'}${x},${y} `; connected = true;
    return { ...point, x, y };
  });
  const day = (time: number) => new Date(time).toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' });
  return <figure className="feedback-dashboard__history"><figcaption>{label}累计变化 · 按采集时间</figcaption><svg viewBox="0 0 800 180" role="img" aria-label={`${label}累计变化图，详细数值见下方累计历史序列`}>
    <text x="0" y="28">{format(max)}</text><text x="24" y="154">0</text><line x1="48" x2="752" y1="150" y2="150" className="feedback-dashboard__baseline"/>
    <path d={path} fill="none" stroke="currentColor" strokeWidth="2"/>
    {plotted.map((point, i) => point && <circle key={i} cx={point.x} cy={point.y} r="4"><title>{day(point.time)}：{format(point.metric.value, point.metric.exact)}</title></circle>)}
    <text x="48" y="176">{day(first)}</text><text x="752" y="176" textAnchor="end">{day(last)}</text>
  </svg><small>显示作品累计记录；缺失处断开，近似值见明细，不代表每日新增。</small></figure>;
}
