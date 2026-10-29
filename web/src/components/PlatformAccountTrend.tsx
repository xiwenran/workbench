import {useEffect,useRef,useState} from 'react';
import type {PlatformTrend,PlatformTrendPoint} from '@core/operations-feedback-platform-trend.js';
import {feedbackDateRange} from '@core/operations-feedback-dashboard.js';
import {operationsFeedbackApi as api} from '../lib/operations-feedback-api.js';
import type {OperationsFeedbackView} from '../lib/operations-feedback-api.js';
import {WorkbenchSelect} from './WorkbenchSelect.js';

export function PlatformAccountTrend({projectId,view,accountId,platform,dateRange,metric:sharedMetric}:{projectId:string;view:OperationsFeedbackView;accountId:string;platform:string;dateRange?:{publishedFrom:string;publishedTo:string};metric?:string}) {
  const account=view.accounts.find(a=>a.id===accountId);
  const resolved=account?.platform??(platform==='all'?(view.accounts[0]?.platform??'xhs'):platform);
  const [ownRange,setRange]=useState(()=>feedbackDateRange('7d',new Date(Date.now()-86400_000)));
  const [ownMetric,setMetric]=useState<Exclude<keyof PlatformTrendPoint,'date'>>('views');
  const shared=dateRange!==undefined;
  const range=shared&&dateRange.publishedFrom&&dateRange.publishedTo?dateRange:ownRange;
  const metric:Exclude<keyof PlatformTrendPoint,'date'>=shared?(['views','likes','saves','comments','followers','publications'].includes(sharedMetric??'')?sharedMetric as Exclude<keyof PlatformTrendPoint,'date'>:'views'):ownMetric;
  const [result,setResult]=useState<PlatformTrend|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const sequence=useRef(0),[hover,setHover]=useState<number|null>(null);
  useEffect(()=>{sequence.current++;setResult(null);setError('');setBusy(false);return()=>{sequence.current++;};},[projectId,accountId,resolved,range.publishedFrom,range.publishedTo]);
  const names={views:resolved==='douyin'?'播放量':'浏览量',likes:'点赞',saves:'收藏',comments:'评论',followers:'涨粉',publications:'发布数'};
  async function read(){const request=++sequence.current;setBusy(true);setError('');setResult(null);try{const data=await api.platformTrend(projectId,{accountId,platform:resolved as 'xhs'|'douyin',startDate:range.publishedFrom,endDate:range.publishedTo});if(sequence.current===request)setResult(data);}catch(e){if(sequence.current===request)setError(e instanceof Error?e.message:'平台历史读取失败');}finally{if(sequence.current===request)setBusy(false);}}
  const values=result?.points.map(p=>p[metric]).filter((v):v is number=>v!==null)??[];
  const low=Math.min(0,...values),high=Math.max(1,...values),span=high-low;
  const points=result?.points??[],first=Date.parse(points[0]?.date??''),last=Date.parse(points[points.length-1]?.date??'');
  let path='',connected=false,previous=0;
  const plotted=points.map(point=>{const value=point[metric],time=Date.parse(point.date);if(value===null){connected=false;return null;}const x=64+(time-first)/Math.max(86400_000,last-first)*660,y=192-(value-low)/span*150;path+=`${connected&&time-previous===86400_000?'L':'M'}${x},${y} `;previous=time;connected=true;return {...point,value,x,y};});
  return <section className="feedback-dashboard__chart" aria-label="平台账号趋势">
    <div className="feedback-dashboard__heading"><h3>账号最近变化</h3><span>{account?.name??(resolved==='douyin'?'抖音账号':'小红书账号')} · 每天的{names[metric]}</span></div>
    {shared?<div className="ops-feedback__form ops-feedback__form--shared"><span className="research-muted">{range.publishedFrom} 至 {range.publishedTo} · {names[metric]}</span><button className="primary-button" disabled={busy||!['xhs','douyin'].includes(resolved)} onClick={()=>void read()}>{busy?'正在读取…':'读取平台历史'}</button></div>:<div className="ops-feedback__form"><label>统计开始<input type="date" aria-label="平台趋势开始" value={range.publishedFrom} onChange={e=>setRange({...range,publishedFrom:e.target.value})}/></label><label>统计结束<input type="date" aria-label="平台趋势结束" value={range.publishedTo} onChange={e=>setRange({...range,publishedTo:e.target.value})}/></label>
      <WorkbenchSelect label="平台趋势指标" value={metric} options={Object.entries(names).map(([value,label])=>({value,label}))} onChange={value=>setMetric(value as typeof metric)}/>
      <button className="primary-button" disabled={busy||!['xhs','douyin'].includes(resolved)} onClick={()=>void read()}>{busy?'正在读取…':'读取平台历史'}</button>
    </div>}
    {error&&<p role="alert">{error}</p>}
    
    {result&&(values.length?<><svg key={`${metric}:${points.length}:${points[0]?.date}`} viewBox="0 0 780 230" className="feedback-dashboard__plot feedback-dashboard__plot--scrub" role="img" aria-label={`${names[metric]}平台日趋势`} onMouseLeave={()=>setHover(null)} onMouseMove={event=>{const box=event.currentTarget.getBoundingClientRect(),x=(event.clientX-box.left)/box.width*780;let best=-1,distance=Infinity;plotted.forEach((p,i)=>{if(p&&Math.abs(p.x-x)<distance){distance=Math.abs(p.x-x);best=i;}});setHover(best<0?null:best);}}>
      {[0,.5,1].map(r=><g key={r}><line x1="64" x2="724" y1={192-r*150} y2={192-r*150} className="feedback-dashboard__baseline"/><text x="56" y={196-r*150} textAnchor="end">{(low+r*span).toLocaleString('zh-CN',{maximumFractionDigits:0})}</text></g>)}
      <path d={path} pathLength={1} fill="none" stroke="currentColor" strokeWidth="2" className="feedback-dashboard__line"/>{plotted.map((p,i)=>p&&<circle key={p.date} cx={p.x} cy={p.y} r={hover===i?6:4} className={hover===i?'is-active':''} tabIndex={0} onFocus={()=>setHover(i)} onBlur={()=>setHover(null)} aria-label={`${p.date}：${p.value.toLocaleString('zh-CN')}`}><title>{p.date}：{p.value.toLocaleString('zh-CN')}</title></circle>)}
      {hover!==null&&plotted[hover]&&(()=>{const p=plotted[hover]!,left=p.x>560;return <g className="feedback-dashboard__scrub" pointerEvents="none"><line x1={p.x} x2={p.x} y1="36" y2="192"/><g transform={`translate(${left?p.x-150:p.x+12},${Math.max(36,Math.min(140,p.y-26))})`}><rect width="138" height="48" rx="8"/><text x="12" y="20">{p.date}</text><text x="12" y="38" className="is-value">{names[metric]} {p.value.toLocaleString('zh-CN')}</text></g></g>;})()}
      <text x="64" y="220">{points[0]?.date}</text><text x="724" y="220" textAnchor="end">{points[points.length-1]?.date}</text>
    </svg></>:<p>平台在这个范围内没有返回该指标。可更换日期或指标。</p>)}
  </section>;
}
