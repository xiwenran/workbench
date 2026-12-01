import {useEffect,useRef,useState} from 'react';
import type {PlatformTrend,PlatformTrendPoint} from '@core/operations-feedback-platform-trend.js';
import type {FeedbackPlatform} from '@core/operations-feedback.js';
import {operationsFeedbackApi as api} from '../lib/operations-feedback-api.js';

type TrendMetric = Extract<keyof PlatformTrendPoint, 'views'|'likes'|'saves'|'comments'>;
const labels = { xhs:'小红书', douyin:'抖音', x:'X' };
export function PlatformAccountTrend({projectId,accountIds,accountLabel,platform,dateRange:range,metric}:{projectId:string;accountIds:string[];accountLabel:string;platform:FeedbackPlatform;dateRange:{publishedFrom:string;publishedTo:string};metric:TrendMetric|'shares'}) {
  const [result,setResult]=useState<PlatformTrend|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const sequence=useRef(0),[hover,setHover]=useState<number|null>(null);
  const accountKey=JSON.stringify(accountIds);
  useEffect(()=>{sequence.current++;setResult(null);setError('');setBusy(false);setHover(null);return()=>{sequence.current++;};},[projectId,accountKey,platform,range.publishedFrom,range.publishedTo]);
  const names={views:platform==='douyin'?'播放量':'浏览量',likes:'点赞',saves:'收藏',comments:'评论'};
  const rangeReady=!!range.publishedFrom&&!!range.publishedTo&&range.publishedFrom<=range.publishedTo;
  async function read(){
    if(platform==='x'||metric==='shares'||!rangeReady)return;
    const request=++sequence.current;setBusy(true);setError('');
    try{const data=await api.platformTrend(projectId,{accountIds,platform,startDate:range.publishedFrom,endDate:range.publishedTo});if(sequence.current===request){setResult(data);setHover(null);}}
    catch(e){if(sequence.current===request)setError(e instanceof Error?e.message:'平台历史读取失败');}
    finally{if(sequence.current===request)setBusy(false);}
  }
  const title=<h3>{labels[platform]}账号日趋势</h3>;
  if(metric==='shares'||platform==='x')return <section className="feedback-dashboard__chart" aria-label="平台账号趋势">
    <div className="feedback-dashboard__heading">{title}<span>{accountLabel}</span></div>
    <p className="research-muted">{metric==='shares'?'平台未提供分享日趋势':'暂未接入 X 的账号日趋势。'}</p>
  </section>;
  const values=result?.points.map(p=>p[metric]).filter((v):v is number=>v!==null)??[];
  const low=Math.min(0,...values),high=Math.max(1,...values),span=high-low;
  const points=result?.points??[],first=Date.parse(points[0]?.date??''),last=Date.parse(points[points.length-1]?.date??'');
  let path='',connected=false,previous=0;
  const plotted=points.map(point=>{const value=point[metric],time=Date.parse(point.date);if(value===null){connected=false;return null;}const x=64+(time-first)/Math.max(86400_000,last-first)*660,y=192-(value-low)/span*150;path+=`${connected&&time-previous===86400_000?'L':'M'}${x},${y} `;previous=time;connected=true;return {...point,value,x,y};});
  return <section className="feedback-dashboard__chart" aria-label="平台账号趋势">
    <div className="feedback-dashboard__heading">{title}<span>{accountLabel} · 每天的{names[metric]}</span></div>
    <div className="ops-feedback__form ops-feedback__form--shared"><span className="research-muted">{rangeReady?`${range.publishedFrom} 至 ${range.publishedTo}`:'请填写有效的起止日期。'}</span><button type="button" className="primary-button" aria-label={`读取${labels[platform]}平台历史`} disabled={busy||!rangeReady} onClick={()=>void read()}>{busy?'正在读取…':'读取平台历史'}</button></div>
    {error&&<p role="alert">{error}</p>}
    
    {result&&(values.length?<><svg key={`${metric}:${points.length}:${points[0]?.date}`} viewBox="0 0 780 230" className="feedback-dashboard__plot feedback-dashboard__plot--scrub" role="img" aria-label={`${names[metric]}平台日趋势`} onMouseLeave={()=>setHover(null)} onMouseMove={event=>{const box=event.currentTarget.getBoundingClientRect(),x=(event.clientX-box.left)/box.width*780;let best=-1,distance=Infinity;plotted.forEach((p,i)=>{if(p&&Math.abs(p.x-x)<distance){distance=Math.abs(p.x-x);best=i;}});setHover(best<0?null:best);}}>
      {[0,.5,1].map(r=><g key={r}><line x1="64" x2="724" y1={192-r*150} y2={192-r*150} className="feedback-dashboard__baseline"/><text x="56" y={196-r*150} textAnchor="end">{(low+r*span).toLocaleString('zh-CN',{maximumFractionDigits:0})}</text></g>)}
      <path d={path} pathLength={1} fill="none" stroke="currentColor" strokeWidth="2" className="feedback-dashboard__line"/>{plotted.map((p,i)=>p&&<circle key={p.date} cx={p.x} cy={p.y} r={hover===i?6:4} className={hover===i?'is-active':''} tabIndex={0} onFocus={()=>setHover(i)} onBlur={()=>setHover(null)} aria-label={`${p.date}：${p.value.toLocaleString('zh-CN')}`}><title>{p.date}：{p.value.toLocaleString('zh-CN')}</title></circle>)}
      {hover!==null&&plotted[hover]&&(()=>{const p=plotted[hover]!,left=p.x>560;return <g className="feedback-dashboard__scrub" pointerEvents="none"><line x1={p.x} x2={p.x} y1="36" y2="192"/><g transform={`translate(${left?p.x-150:p.x+12},${Math.max(36,Math.min(140,p.y-26))})`}><rect width="138" height="48" rx="8"/><text x="12" y="20">{p.date}</text><text x="12" y="38" className="is-value">{names[metric]} {p.value.toLocaleString('zh-CN')}</text></g></g>;})()}
      <text x="64" y="220">{points[0]?.date}</text><text x="724" y="220" textAnchor="end">{points[points.length-1]?.date}</text>
    </svg></>:<p>平台在这个范围内没有返回该指标。可更换日期或指标。</p>)}
  </section>;
}
