import { useEffect, useState } from 'react';
import { knowledgeApi } from '../lib/knowledge-api.js';
import type { KnowledgeRelationsReview } from '@core/knowledge-relations-service.js';

/** 本人选页、逐条选择，再交给阅读页原有的预览确认。 */
export function KnowledgeRelationsPanel({ path, sha256, onReview }: {path: string; sha256: string; onReview: (path: string) => void}) {
  const [query,setQuery]=useState(''), [results,setResults]=useState<{path:string;name:string}[]>([]), [selected,setSelected]=useState<string[]>([]), [index,setIndex]=useState('');
  const [l3Target,setL3Target]=useState(''), [section,setSection]=useState(''), [reason,setReason]=useState(''), [risk,setRisk]=useState('');
  const [review,setReview]=useState<KnowledgeRelationsReview|null>(null), [busy,setBusy]=useState(false), [error,setError]=useState('');
  const storageKey=`knowledge-relations:${path}:${sha256}`;
  const message=(e:unknown)=>e instanceof Error?e.message:'关系审阅失败，请重试。';
  useEffect(()=>{let cancelled=false; const id=window.localStorage.getItem(storageKey);if(id)void knowledgeApi.relationsStatus({reviewId:id}).then(value=>{if(!cancelled)setReview(value);}).catch(e=>{if(!cancelled)setError(message(e));});return()=>{cancelled=true;};},[storageKey]);
  async function search(){setBusy(true);setError('');try{setResults((await knowledgeApi.search(query)).results);}catch(e){setError(message(e));}finally{setBusy(false);}}
  async function prepare(){setBusy(true);setError('');try{const value=await knowledgeApi.relationsPrepare({path,expectedSourceSha256:sha256,relatedPaths:selected,...(index?{indexPath:index}:{}),...(l3Target?{l3Candidates:[{targetPath:l3Target,suggestedSection:section,reason,risk}]}:{})});setReview(value);window.localStorage.setItem(storageKey,value.id);}catch(e){setError(message(e));}finally{setBusy(false);}}
  async function stage(id:string){if(!review)return;setBusy(true);setError('');try{const result=await knowledgeApi.relationsStage({reviewId:review.id,suggestionId:id});setReview(await knowledgeApi.relationsStatus({reviewId:review.id}));if(result.status!=='saved')onReview(result.path);}catch(e){setError(message(e));}finally{setBusy(false);}}
  async function check(){if(!review)return;setBusy(true);setError('');try{setReview(await knowledgeApi.relationsStatus({reviewId:review.id}));}catch(e){setError(message(e));}finally{setBusy(false);}}
  return <section aria-label="关系与索引审阅"><p>选择库内已有页面，检查显式资产链条、引用关系或索引。逐条载入工作台草稿后，继续预览并确认修改原文。</p>
    <label>查找关联页或索引页<input aria-label="查找关联页或索引页" value={query} onChange={e=>setQuery(e.target.value)}/></label><button className="ghost-button" disabled={busy||!query.trim()} onClick={()=>void search()}>查找知识页</button>
    {results.map(page=><div key={page.path}><span>{page.path}</span><label><input type="checkbox" checked={selected.includes(page.path)} onChange={()=>setSelected(previous=>previous.includes(page.path)?previous.filter(p=>p!==page.path):[...previous,page.path])}/>关联资料</label><button className="ghost-button" onClick={()=>setIndex(page.path)}>选为索引页</button><button className="ghost-button" onClick={()=>setL3Target(page.path)}>作为判断变更目标</button></div>)}
    {selected.length>0&&<p>已选择关联页：{selected.join('、')}</p>}{index&&<p>现有索引页：{index}<button onClick={()=>setIndex('')}>取消索引</button></p>}
    {l3Target&&<fieldset><legend>判断变更建议：{l3Target}</legend><p>只追加独立建议段，保留原正文与同步区。页面未声明层级时，按层级未知显示。</p><label>建议改段<input aria-label="建议改段" value={section} onChange={e=>setSection(e.target.value)}/></label><label>理由<input aria-label="理由" value={reason} onChange={e=>setReason(e.target.value)}/></label><label>风险<input aria-label="风险" value={risk} onChange={e=>setRisk(e.target.value)}/></label><button onClick={()=>setL3Target('')}>取消判断变更</button></fieldset>}
    <button className="primary-button" disabled={busy||!!l3Target&&(!section.trim()||!reason.trim()||!risk.trim())} onClick={()=>void prepare()}>生成关系与索引建议</button>
    {error&&<p role="alert">{error}</p>}
    {review&&<div><button className="ghost-button" disabled={busy} onClick={()=>void check()}>核对审阅结果</button>{review.warnings.map((w,i)=><p key={i}>{w}</p>)}{review.suggestions.length===0&&<p>选定资料中没有需要追加的关系或索引项。</p>}{review.suggestions.map(s=><article key={s.id}><h3>{s.level==='index'?'索引建议':s.level+' 关联'}：{s.targetPath}</h3><p>页面层级：{s.targetLayer==='unknown'?'未声明，层级未知':s.targetLayer}</p><p>建议改段：{s.section}</p><p>理由：{s.reason}</p><p>风险：{s.risk}</p><p>状态：{s.status==='pending'?'待选择':s.status==='staged'?'已载入工作台草稿，原文尚未保存':s.status==='saved'?'原文已读回核对':'结果待核对，请保留记录'}</p><details><summary>原文与建议全文</summary><pre>{s.originalContent}</pre><pre>{s.content}</pre></details><button className="primary-button" disabled={busy||s.status==='saved'||s.status==='unknown'||s.status==='staging'} onClick={()=>void stage(s.id)}>{s.status==='staged'?'继续原文预览':'选择此建议并预览原文'}</button></article>)}</div>}
  </section>;
}
