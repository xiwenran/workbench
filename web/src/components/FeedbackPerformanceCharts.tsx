import { useState } from 'react';
import { feedbackPerformanceTrend, feedbackScatter } from '@core/operations-feedback-dashboard.js';
import type { FeedbackAnalyticsRow, FeedbackAnalyticsMetric, FeedbackAnalyticsGroup } from '@core/operations-feedback-analytics.js';
import { WorkbenchSelect } from './WorkbenchSelect.js';

const number = (value: number | null, exact = true) => value === null ? '数据不足' : `${exact ? '' : '约 '}${value.toLocaleString('zh-CN', { maximumFractionDigits: 1 })}`;

export function FeedbackPerformanceCharts({ rows, accounts, metric, label, onOpen, disabled }: {
  rows: FeedbackAnalyticsRow[]; accounts: FeedbackAnalyticsGroup[]; metric: FeedbackAnalyticsMetric; label: string; onOpen: (id: string) => void; disabled: boolean;
}) {
  const [period, setPeriod] = useState<'day'|'week'>('day');
  const [rightTab, setRightTab] = useState<'trend'|'scatter'|'table'>('trend');
  const [scatterMetric, setScatterMetric] = useState<'saves'|'likes'|'comments'|'shares'>('saves');
  const series = feedbackPerformanceTrend(rows, metric, period);
  const valid = series.filter(point => point.value !== null);
  const max = Math.max(1, ...valid.map(point => point.value!));
  const first = series[0]?.time ?? 0, last = series[series.length - 1]?.time ?? first;
  let path = '', connected = false;
  const points = series.map(point => {
    if (point.value === null) { connected = false; return null; }
    const x = 64 + (point.time - first) / Math.max(1, last - first) * 660, y = 172 - point.value / max * 136;
    path += `${connected && !point.gapBefore ? 'L' : 'M'}${x},${y} `; connected = true;
    return { ...point, x, y };
  });
  const comparisons = [...accounts].sort((a,b) => (b.metrics[metric].median ?? -1) - (a.metrics[metric].median ?? -1));
  const accountMax = Math.max(1, ...comparisons.map(account => account.metrics[metric].median ?? 0));
  const scatter = feedbackScatter(rows, scatterMetric);
  const xMax = Math.max(1, ...scatter.map(point => point.x)), yMax = Math.max(1, ...scatter.map(point => point.y));
  const yLabel = {saves:'收藏',likes:'点赞',comments:'评论',shares:'分享'}[scatterMetric];
  const viewsLabel = rows[0]?.platform === 'douyin' ? '播放量' : '浏览量';

  return (
    <section className="feedback-dashboard__chart feedback-dashboard__wide feedback-master-detail feedback-compare-card" aria-label="账号对比与趋势">
      <div className="feedback-master-detail__side" aria-label="账号对比">
        <div className="feedback-master-detail__head">
          <div className="feedback-master-detail__title">
            <h4>账号对比</h4>
            <span className="feedback-master-detail__sub">按单篇{label}中位数对比 · 共 {comparisons.length} 个账号</span>
          </div>
        </div>
        <ul className="feedback-dashboard__bars feedback-compare-card__accounts">
          {comparisons.map(account => (
            <li key={account.key}>
              <span>
                {account.label}
                <small>{account.publicationCount} 篇 · {account.metrics[metric].known} 篇有数</small>
              </span>
              <strong>{number(account.metrics[metric].median, account.metrics[metric].exact)}</strong>
              <span className="feedback-dashboard__track" aria-hidden="true">
                <span style={{ width: `${(account.metrics[metric].median ?? 0) / accountMax * 100}%` }} />
              </span>
            </li>
          ))}
        </ul>
        <small className="feedback-dashboard__note">
          {accounts.length < 2 ? '选择全部账号可比较同平台多账号表现。' : '按单篇中位数对比，减少发稿量差异影响。'}
        </small>
      </div>

      <div className="feedback-master-detail__main" aria-label={rightTab === 'scatter' ? '内容表现散点图' : '表现趋势'}>
        <div className="feedback-master-detail__head">
          <div className="feedback-master-detail__title">
            <h4>{rightTab === 'scatter' ? `内容表现分布` : `${label}变化趋势`}</h4>
            <span className="feedback-master-detail__sub">
              {rightTab === 'scatter'
                ? `横轴${viewsLabel} · 纵轴${yLabel} · 点击散点查看详情`
                : `所选 ${rows.length} 篇累计采集快照对比（缺失留空）`}
            </span>
          </div>
          <div className="feedback-dashboard__heading-tools">
            <div className="feedback-pane-seg" role="tablist" aria-label="趋势对比视角">
              <button type="button" role="tab" aria-selected={rightTab === 'trend'} className={rightTab === 'trend' ? 'is-active' : undefined} onClick={() => setRightTab('trend')}>变化趋势</button>
              <button type="button" role="tab" aria-selected={rightTab === 'scatter'} className={rightTab === 'scatter' ? 'is-active' : undefined} onClick={() => setRightTab('scatter')}>互动分布</button>
              <button type="button" role="tab" aria-selected={rightTab === 'table'} className={rightTab === 'table' ? 'is-active' : undefined} onClick={() => setRightTab('table')}>快照数值</button>
            </div>
            {rightTab === 'scatter' ? (
              <WorkbenchSelect label="散点图互动指标" value={scatterMetric} disabled={disabled} options={Object.entries({ saves: '收藏', likes: '点赞', comments: '评论', shares: '分享' }).map(([value, label]) => ({ value, label }))} onChange={value => setScatterMetric(value as typeof scatterMetric)} />
            ) : (
              <WorkbenchSelect label="趋势时间粒度" value={period} disabled={disabled} options={[{ value: 'day', label: '按日采集' }, { value: 'week', label: '按周采集' }]} onChange={value => setPeriod(value as 'day'|'week')} />
            )}
          </div>
        </div>

        {rightTab === 'trend' && (
          valid.length < 2 ? (
            <p className="feedback-dashboard__empty">历史数据不足：需要至少两个覆盖全部所选作品的采集{period === 'day' ? '日期' : '周'}，才能展示可比趋势。</p>
          ) : (
            <svg className="feedback-dashboard__plot feedback-compare-card__plot" viewBox="0 0 780 205" role="img" aria-label={`${label}变化趋势图`}>
              {[0, .5, 1].map(ratio => (
                <g key={ratio}>
                  <line x1="64" x2="724" y1={172 - ratio * 136} y2={172 - ratio * 136} className="feedback-dashboard__baseline" />
                  <text x="56" y={176 - ratio * 136} textAnchor="end">{number(max * ratio)}</text>
                </g>
              ))}
              <path d={path} fill="none" stroke="currentColor" strokeWidth="2" />
              {points.map(point => point && (
                <circle key={point.date} cx={point.x} cy={point.y} r="4" tabIndex={0} aria-label={`${point.date}：${number(point.value, point.exact)}`}>
                  <title>{point.date}：{number(point.value, point.exact)}</title>
                </circle>
              ))}
              <text x="64" y="198">{series[0]!.date}</text>
              <text x="724" y="198" textAnchor="end">{series[series.length - 1]!.date}</text>
            </svg>
          )
        )}

        {rightTab === 'scatter' && (
          scatter.length ? (
            <svg className="feedback-dashboard__plot feedback-compare-card__plot" viewBox="0 0 780 220" role="group" aria-label={`${viewsLabel}与${yLabel}分布`}>
              {[0, .5, 1].map(ratio => (
                <g key={ratio}>
                  <line x1="64" x2="724" y1={172 - ratio * 136} y2={172 - ratio * 136} className="feedback-dashboard__baseline" />
                  <text x="56" y={176 - ratio * 136} textAnchor="end">{number(yMax * ratio)}</text>
                  <text x={64 + ratio * 660} y="196" textAnchor="middle">{number(xMax * ratio)}</text>
                </g>
              ))}
              <text x="64" y="20">{yLabel}</text>
              <text x="724" y="214" textAnchor="end">{viewsLabel}</text>
              {scatter.map(point => (
                <circle key={point.id} cx={64 + point.x / xMax * 660} cy={172 - point.y / yMax * 136} r="5.5" role="button" tabIndex={disabled ? -1 : 0} aria-disabled={disabled} aria-label={`${point.title}，${viewsLabel}${number(point.x, point.exact)}，${yLabel}${number(point.y, point.exact)}`} onClick={() => { if (!disabled) onOpen(point.id); }} onKeyDown={event => { if (!disabled && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); onOpen(point.id); } }}>
                  <title>{point.title} · {point.account}：{viewsLabel}{number(point.x, point.exact)}，{yLabel}{number(point.y, point.exact)}</title>
                </circle>
              ))}
            </svg>
          ) : (
            <p className="feedback-dashboard__empty">尚无同时取得{viewsLabel}和{yLabel}的作品。</p>
          )
        )}

        {rightTab === 'table' && (
          series.length ? (
            <div className="research-table-scroll ops-feedback__bounded-table feedback-compare-card__table">
              <table aria-label="表现趋势数值">
                <thead>
                  <tr>
                    <th>{period === 'day' ? '采集日期' : '周起始日'}</th>
                    <th className="is-num">累计{label}</th>
                    <th className="is-num">已知／作品数</th>
                  </tr>
                </thead>
                <tbody>
                  {series.map(point => (
                    <tr key={point.date}>
                      <td>{point.date}</td>
                      <td className="is-num">{number(point.value, point.exact)}</td>
                      <td className="is-num">{point.known}／{point.total}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="feedback-dashboard__empty">尚无累计采集记录。</p>
          )
        )}
      </div>
    </section>
  );
}
