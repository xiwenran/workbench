import { useState } from 'react';
import { feedbackPerformanceTrend, feedbackScatter } from '@core/operations-feedback-dashboard.js';
import type { FeedbackAnalyticsRow, FeedbackAnalyticsMetric, FeedbackAnalyticsGroup } from '@core/operations-feedback-analytics.js';
import { WorkbenchSelect } from './WorkbenchSelect.js';

const number = (value: number | null, exact = true) => value === null ? '数据不足' : `${exact ? '' : '约 '}${value.toLocaleString('zh-CN', { maximumFractionDigits: 1 })}`;

export function FeedbackPerformanceCharts({ rows, accounts, metric, label, onOpen, disabled }: {
  rows: FeedbackAnalyticsRow[]; accounts: FeedbackAnalyticsGroup[]; metric: FeedbackAnalyticsMetric; label: string; onOpen: (id: string) => void; disabled: boolean;
}) {
  const [period, setPeriod] = useState<'day'|'week'>('day');
  const [trendView, setTrendView] = useState<'chart'|'table'>('chart');
  const [scatterMetric, setScatterMetric] = useState<'saves'|'likes'|'comments'|'shares'>('saves');
  const series = feedbackPerformanceTrend(rows, metric, period);
  const valid = series.filter(point => point.value !== null);
  const max = Math.max(1, ...valid.map(point => point.value!));
  const first = series[0]?.time ?? 0, last = series[series.length - 1]?.time ?? first;
  let path = '', connected = false;
  const points = series.map(point => {
    if (point.value === null) { connected = false; return null; }
    const x = 64 + (point.time - first) / Math.max(1, last - first) * 660, y = 192 - point.value / max * 150;
    path += `${connected && !point.gapBefore ? 'L' : 'M'}${x},${y} `; connected = true;
    return { ...point, x, y };
  });
  const comparisons = [...accounts].sort((a,b) => (b.metrics[metric].median ?? -1) - (a.metrics[metric].median ?? -1));
  const accountMax = Math.max(1, ...comparisons.map(account => account.metrics[metric].median ?? 0));
  const scatter = feedbackScatter(rows, scatterMetric);
  const xMax = Math.max(1, ...scatter.map(point => point.x)), yMax = Math.max(1, ...scatter.map(point => point.y));
  const yLabel = {saves:'收藏',likes:'点赞',comments:'评论',shares:'分享'}[scatterMetric];
  const viewsLabel = rows[0]?.platform === 'douyin' ? '播放量' : '浏览量';
  return <>
    <section className="feedback-dashboard__chart feedback-dashboard__chart--equal" aria-label="账号对比">
      <div className="feedback-dashboard__heading"><h4>账号对比</h4><span className="feedback-dashboard__chip">单篇{label}中位数</span></div>
      <ul className="feedback-dashboard__bars">{comparisons.map(account => <li key={account.key}><span>{account.label}<small>{account.publicationCount} 篇作品 · {account.metrics[metric].known} 篇有数据</small></span><strong>{number(account.metrics[metric].median,account.metrics[metric].exact)}</strong><span className="feedback-dashboard__track" aria-hidden="true"><span style={{width:`${(account.metrics[metric].median??0)/accountMax*100}%`}}/></span></li>)}</ul>
      <small className="feedback-dashboard__note">{accounts.length < 2 ? '选择全部账号可比较同平台的多个账号。' : '按单篇中位数比较，减少发布数量差异的影响；样本较少时仅作观察。'}</small>
    </section>
    <section className="feedback-dashboard__chart feedback-dashboard__chart--equal" aria-label="内容表现散点图">
      <div className="feedback-dashboard__heading"><h4>内容表现</h4><WorkbenchSelect label="散点图互动指标" value={scatterMetric} disabled={disabled} options={Object.entries({saves:'收藏',likes:'点赞',comments:'评论',shares:'分享'}).map(([value,label])=>({value,label}))} onChange={value=>setScatterMetric(value as typeof scatterMetric)}/></div>
      <p className="research-muted">横轴{viewsLabel}，纵轴{yLabel}。每个点代表一篇作品，点击查看详情。</p>
      {scatter.length ? <svg className="feedback-dashboard__plot" viewBox="0 0 780 260" role="group" aria-label={`${viewsLabel}与${yLabel}分布`}>
        {[0,.5,1].map(ratio => <g key={ratio}><line x1="64" x2="724" y1={192-ratio*150} y2={192-ratio*150} className="feedback-dashboard__baseline"/><text x="56" y={196-ratio*150} textAnchor="end">{number(yMax*ratio)}</text><text x={64+ratio*660} y="218" textAnchor="middle">{number(xMax*ratio)}</text></g>)}
        <text x="64" y="22">{yLabel}</text><text x="724" y="246" textAnchor="end">{viewsLabel}</text>
        {scatter.map(point => <circle key={point.id} cx={64+point.x/xMax*660} cy={192-point.y/yMax*150} r="6" role="button" tabIndex={disabled?-1:0} aria-disabled={disabled} aria-label={`${point.title}，${viewsLabel}${number(point.x,point.exact)}，${yLabel}${number(point.y,point.exact)}`} onClick={()=>{if(!disabled)onOpen(point.id);}} onKeyDown={event=>{if(!disabled&&(event.key==='Enter'||event.key===' ')){event.preventDefault();onOpen(point.id);}}}><title>{point.title} · {point.account}：{viewsLabel}{number(point.x,point.exact)}，{yLabel}{number(point.y,point.exact)}</title></circle>)}
      </svg> : <p className="feedback-dashboard__empty">尚无同时取得{viewsLabel}和{yLabel}的作品。</p>}
      <small className="feedback-dashboard__note">已展示 {scatter.length}／{rows.length} 篇；缺失指标不画成零，最新累计表现仅作分布观察。</small>
    </section>
    <section className="feedback-dashboard__chart feedback-dashboard__wide" aria-label="表现趋势">
      <div className="feedback-dashboard__heading">
        <h4>{label}变化趋势</h4>
        <div className="feedback-dashboard__heading-tools">
          <div className="feedback-pane-seg" role="tablist" aria-label="趋势展示方式">
            <button type="button" role="tab" aria-selected={trendView==='chart'} className={trendView==='chart'?'is-active':undefined} onClick={()=>setTrendView('chart')}>曲线</button>
            <button type="button" role="tab" aria-selected={trendView==='table'} className={trendView==='table'?'is-active':undefined} onClick={()=>setTrendView('table')}>数值</button>
          </div>
          <WorkbenchSelect label="趋势时间粒度" value={period} disabled={disabled} options={[{value:'day',label:'按日采集'},{value:'week',label:'按周采集'}]} onChange={value => setPeriod(value as 'day'|'week')}/>
        </div>
      </div>
      <p className="research-muted">所选 {rows.length} 篇作品的累计变化，按采集时间展示。每{period === 'day' ? '天' : '周'}取各篇最后一次记录；缺少任一篇数据时留空，并非每日新增{label}。</p>
      {trendView === 'chart' ? (
        valid.length < 2 ? <p className="feedback-dashboard__empty">历史数据不足：需要至少两个覆盖全部所选作品的采集{period === 'day' ? '日期' : '周'}，才能展示可比趋势。</p> : <svg className="feedback-dashboard__plot" viewBox="0 0 780 230" role="img" aria-label={`${label}变化趋势图`}>
          {[0,.5,1].map(ratio => <g key={ratio}><line x1="64" x2="724" y1={192-ratio*150} y2={192-ratio*150} className="feedback-dashboard__baseline"/><text x="56" y={196-ratio*150} textAnchor="end">{number(max*ratio)}</text></g>)}
          <path d={path} fill="none" stroke="currentColor" strokeWidth="2"/>
          {points.map(point => point && <circle key={point.date} cx={point.x} cy={point.y} r="4" tabIndex={0} aria-label={`${point.date}：${number(point.value,point.exact)}`}><title>{point.date}：{number(point.value,point.exact)}</title></circle>)}
          <text x="64" y="220">{series[0]!.date}</text><text x="724" y="220" textAnchor="end">{series[series.length-1]!.date}</text>
        </svg>
      ) : (
        series.length ? <div className="research-table-scroll ops-feedback__bounded-table"><table aria-label="表现趋势数值"><thead><tr><th>{period==='day'?'采集日期':'周起始日'}</th><th className="is-num">累计{label}</th><th className="is-num">已知／作品数</th></tr></thead><tbody>{series.map(point => <tr key={point.date}><td>{point.date}</td><td className="is-num">{number(point.value,point.exact)}</td><td className="is-num">{point.known}／{point.total}</td></tr>)}</tbody></table></div> : <p className="feedback-dashboard__empty">尚无累计采集记录。</p>
      )}
      <small className="feedback-dashboard__note">日期空档和指标缺失处断开；同日或同周采集时间可能不同，近似值保留约数标记。</small>
    </section>
  </>;
}
