import {useState} from 'react';
import {WorkbenchSelect} from './WorkbenchSelect.js';
import type {FeedbackAnalyticsRow,FeedbackAnalyticsMetric} from '@core/operations-feedback-analytics.js';
import {feedbackTopicGroups,feedbackTopicBatches} from '@core/operations-feedback-dashboard.js';

export function FeedbackTopics({rows,metric,label,onOpen,disabled}:{rows:FeedbackAnalyticsRow[];metric:FeedbackAnalyticsMetric;label:string;onOpen:(id:string)=>void;disabled:boolean}) {
  const [mode,setMode]=useState<'tag'|'title'>(rows.some(row=>row.publication.topic.trim())?'tag':'title');
  const [selected,setSelected]=useState('');
  const groups=feedbackTopicGroups(rows,metric,mode);
  const current=groups.find(g=>g.name===selected)??groups[0];
  const max=Math.max(1,...groups.map(g=>g.median??0));
  const batches=feedbackTopicBatches(current?.rows??[],metric);
  const batchMax=Math.max(1,...batches.map(b=>b.median??0));
  return <section className="feedback-dashboard__chart feedback-dashboard__wide" aria-label="选题运营">
    <div className="feedback-dashboard__heading"><h3>选题表现与变化</h3><WorkbenchSelect label="选题分组方式" value={mode} options={[{value:'tag',label:'已标注选题'},{value:'title',label:'标题中的课题（临时分组）'}]} onChange={v=>{setMode(v as typeof mode);setSelected('');}}/></div>
    <p className="research-muted">{mode==='title'?'从标题的《课题》临时归组，未写回选题标签。':'按已保存的选题标签分组。'}点击选题查看代表作品；未分类单列。</p>
    <div className="feedback-topics__layout"><ul className="feedback-dashboard__bars feedback-topics__list">{groups.map(group=><li key={group.name}>
      <button aria-pressed={current?.name===group.name} disabled={disabled} onClick={()=>setSelected(group.name)}>{group.name}<small>{group.rows.length} 篇 · {group.known} 篇有数</small></button><strong>{group.median===null?'未取得':`${group.exact?'':'约 '}${group.median.toLocaleString('zh-CN')}`}</strong><span className="feedback-dashboard__track"><span style={{width:`${(group.median??0)/max*100}%`}}/></span>
    </li>)}</ul><div>{current&&<><h4>{current.name} · 代表作品</h4><small>左侧比较单篇{label}中位数；下方按当前累计{label}排序。</small><ol className="feedback-topics__works">{current.rows.slice(0,5).map(row=><li key={row.publication.id}><button disabled={disabled} onClick={()=>onOpen(row.publication.id)}>{row.publication.title}</button><span>{row.selectedMetric?.value==null?'未取得':`${row.selectedMetric.exact?'':'约 '}${row.selectedMetric.value.toLocaleString('zh-CN')}`}</span><small>{row.account.name} · {row.publishDate??'发布时间未知'}</small></li>)}</ol>
      <h4>这个选题的变化</h4><p className="research-muted">选题的每日流量需要作品级按日数据，账号整体趋势不能分摊到选题。当前可点击代表作品查看其已有历史。</p>
      <h4>按发布周回看当前表现</h4><ul className="feedback-dashboard__bars" aria-label="选题发布批次">{batches.map(batch=><li key={batch.date}><span>{batch.date} 当周<small>{batch.count} 篇 · {batch.known} 篇有数据</small></span><strong>{batch.median===null?'未取得':`${batch.exact?'':'约 '}${batch.median.toLocaleString('zh-CN')}`}</strong><span className="feedback-dashboard__track"><span style={{width:`${(batch.median??0)/batchMax*100}%`}}/></span></li>)}</ul><small>比较各发布批次截至目前的单篇{label}中位数；作品积累时长不同，不能据此直接判断选题进步或退步。</small>
    </>}</div></div>
  </section>;
}
