import {useState} from 'react';
import type {FeedbackAnalyticsRow,FeedbackAnalyticsMetric} from '@core/operations-feedback-analytics.js';
import {feedbackTopicGroups,feedbackTopicBatches} from '@core/operations-feedback-dashboard.js';

export function FeedbackTopics({rows,metric,label,onOpen,disabled}:{rows:FeedbackAnalyticsRow[];metric:FeedbackAnalyticsMetric;label:string;onOpen:(id:string)=>void;disabled:boolean}) {
  const [selected,setSelected]=useState('');
  const groups=feedbackTopicGroups(rows,metric,'tag');
  const current=groups.find(g=>g.name===selected)??groups[0];
  const max=Math.max(1,...groups.map(g=>g.median??0));
  const batches=feedbackTopicBatches(current?.rows??[],metric);
  const batchMax=Math.max(1,...batches.map(b=>b.median??0));
  return <section className="feedback-dashboard__chart feedback-dashboard__wide" aria-label="选题运营">
    <div className="feedback-dashboard__heading"><h3>选题表现与变化</h3><span className="feedback-dashboard__chip">按选题 · 单篇{label}中位数</span></div>
    <div className="feedback-topics__layout"><ul className="feedback-dashboard__bars feedback-topics__list">{groups.map(group=><li key={group.name}>
      <button aria-pressed={current?.name===group.name} disabled={disabled} onClick={()=>setSelected(group.name)}>{group.name}<small>{group.known}/{group.rows.length} 篇</small></button><strong>{group.median===null?'—':`${group.exact?'':'约 '}${group.median.toLocaleString('zh-CN')}`}</strong><span className="feedback-dashboard__track"><span style={{width:`${(group.median??0)/max*100}%`}}/></span>
    </li>)}</ul><div>{current&&<>
      <div className="feedback-topics__subhead"><h4>{current.name} · 代表作品</h4><span className="feedback-dashboard__chip" title={`按当前累计${label}排序，点击标题查看单篇记录`}>Top 5 · 累计</span></div>
      <ol className="feedback-topics__works">{current.rows.slice(0,5).map(row=><li key={row.publication.id}><button disabled={disabled} onClick={()=>onOpen(row.publication.id)}>{row.publication.title}</button><span>{row.selectedMetric?.value==null?'—':`${row.selectedMetric.exact?'':'约 '}${row.selectedMetric.value.toLocaleString('zh-CN')}`}</span><small>{row.account.name} · {row.publishDate??'时间未知'}</small></li>)}</ol>
      <div className="feedback-topics__subhead"><h4>按发布周回看</h4><span className="feedback-dashboard__chip" title={`比较各发布周截至目前的单篇${label}中位数；作品积累时长不同，仅作累计口径参考`}>周中位数 · 累计</span></div>
      <ul className="feedback-dashboard__bars" aria-label="选题发布批次">{batches.map(batch=><li key={batch.date}><span>{batch.date} 当周<small>{batch.known}/{batch.count} 篇</small></span><strong>{batch.median===null?'—':`${batch.exact?'':'约 '}${batch.median.toLocaleString('zh-CN')}`}</strong><span className="feedback-dashboard__track"><span style={{width:`${(batch.median??0)/batchMax*100}%`}}/></span></li>)}</ul>
    </>}</div></div>
  </section>;
}
