import { useEffect, useRef, useState } from 'react';
import { knowledgeApi } from '../lib/knowledge-api.js';
import type { KnowledgeRadarRun } from '@core/knowledge-radar-types.js';
import type { KnowledgePreparationHandoff } from '../lib/conversation-api.js';
const lines = (value: string) => [...new Set(value.split('\n').map(line => line.trim()).filter(Boolean))];
export function KnowledgeRadarPanel({projectId, cwd, selectedPath, onPreparation}: {projectId:string; cwd:string; selectedPath:string; onPreparation?:(value:KnowledgePreparationHandoff)=>void}) {
  const [status, setStatus] = useState<Awaited<ReturnType<typeof knowledgeApi.radarStatus>> | null>(null);
  const [subscriptions, setSubscriptions] = useState(''), [keywords, setKeywords] = useState('');
  const [run, setRun] = useState<KnowledgeRadarRun | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const mounted = useRef(false), lock = useRef(false);
  useEffect(() => { mounted.current = true; void knowledgeApi.radarStatus().then(value => { if (mounted.current) {setStatus(value);setSubscriptions(value.config.subscriptions.join('\n'));setKeywords(value.config.publicKeywords.join('\n'));} }).catch(cause => {if(mounted.current)setError(String(cause.message));}); return () => {mounted.current = false;}; }, []);
  async function action(operation:()=>Promise<void>) { if(lock.current)return;lock.current=true;setBusy(true);setError('');try{await operation();}catch(cause){if(mounted.current)setError(cause instanceof Error?cause.message:String(cause));}finally{lock.current=false;if(mounted.current)setBusy(false);} }
  const dirty = !!status && (subscriptions !== status.config.subscriptions.join('\n') || keywords !== status.config.publicKeywords.join('\n'));
  async function save(relatedPaths = status!.config.relatedPaths) {
    if(!status)return;
    const value = await knowledgeApi.radarSave({expectedScope:status.scope,config:{subscriptions:lines(subscriptions),publicKeywords:lines(keywords),searchProvider:lines(keywords).length?'bing_rss':null,relatedPaths}});
    if(mounted.current){setStatus(value);setRun(null);setSubscriptions(value.config.subscriptions.join('\n'));setKeywords(value.config.publicKeywords.join('\n'));setNotice('已保存当前知识库的发现范围。');}
  }
  return <section className="knowledge-library-panel" aria-label="发现知识资料"><h3>发现知识资料</h3>
    <p>按需查找公开资料，最多读取每个来源前 5 条、合计 12 篇正文。网页内容仅作为资料，送到知识收件后由 AI 整理并交本人审阅。</p>
    {!status && !error && <p role="status">正在读取当前知识库设置…</p>}
    {status && <><label className="field-label">公开订阅 URL（RSS / Atom，每行一个）<textarea aria-label="公开订阅 URL" value={subscriptions} disabled={busy} onChange={event=>setSubscriptions(event.target.value)} /></label>
    <label className="field-label">公开检索词（每行一个）<textarea aria-label="公开检索词" value={keywords} disabled={busy} onChange={event=>setKeywords(event.target.value)} /></label>
    <p>填写检索词并保存即选择 Bing RSS 公开搜索。开始发现时，仅将这里列出的检索词发送给 Bing；个人资料正文保留在本轮知识处理范围。</p>
    <button className="ghost-button" disabled={busy} onClick={()=>void action(()=>save())}>保存发现范围</button>
    <p>关联探索：只读取本人选择的库内页，从其中真实公开引用发现资料。</p>
    {selectedPath && <button className="ghost-button" disabled={busy || status.config.relatedPaths.includes(selectedPath)} onClick={()=>void action(()=>save([...status.config.relatedPaths,selectedPath]))}>选择当前资料：{selectedPath}</button>}
    {status.config.relatedPaths.map(path=><p key={path}>{path} <button className="ghost-button" disabled={busy} onClick={()=>void action(()=>save(status.config.relatedPaths.filter(value=>value!==path)))}>移除选择</button></p>)}
    <p>{status.config.publicKeywords.length ? `本轮公开搜索方：Bing；已确认检索词：${status.config.publicKeywords.join('、')}` : '尚未设置公开检索词。'}{!status.configured && '请登记订阅、检索词或选择当前资料。'}</p>
    <button className="primary-button" disabled={busy || dirty || !status.configured} onClick={()=>void action(async()=>{const value=await knowledgeApi.radarScan({expectedScope:status.scope,expectedConfigSha256:status.configSha256});if(mounted.current){setRun(value);setNotice('本次发现结束，逐源状态与正文读取结果见下方。');}})}>开始本次发现</button>{dirty && <p>请先保存变更，再开始本次发现。</p>}</>}
    {busy && <p role="status">正在处理本次范围…</p>}{error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    {run && <><h4>本次发现</h4><p>{run.createdAt} · {run.truncated?'已达到有限读取范围，未完整遍历来源。':'已处理本次选定范围。'}</p>
    {run.reports.map((report,index)=><p key={index}>{report.layer} · {report.source} · {report.status==='success'?'发现成功':report.status==='rate_limited'?'来源限流':'来源失败'} · {report.error || `返回 ${report.discovered} 条`} · 取得时间 {report.retrievedAt} · {report.updatedAt?`来源更新时间 ${report.updatedAt}`:'来源未提供更新时间'}{report.truncated?' · 只读取前 5 条':''}</p>)}
    {run.items.map(item=><article className="native-skills-panel__card" key={item.id}><h4>{item.source?.title || item.url}</h4><p>{item.url}</p><p>{item.publishedAt?`发表时间 ${item.publishedAt}`:'发表时间未提供'} · {item.error || `正文取得于 ${item.source?.retrievedAt}`}</p>{item.source && <><details><summary>查看来源正文与记录</summary><p>最终链接：{item.source.finalUrl}</p><p>正文 SHA-256：{item.source.sha256}</p><pre>{item.source.body}</pre></details><button className="ghost-button" disabled={busy || !projectId || !cwd || !onPreparation} onClick={()=>void action(async()=>{const receipt=await knowledgeApi.radarHandoff({projectId,runId:run.id,itemId:item.id});if(!mounted.current)return;setNotice('已送到知识收件，正在进入现有资料准备会话。');const preparation=await knowledgeApi.intakeStart({projectId,runId:receipt.id,cwd});if(preparation.link.preparation?.intake?.runId!==receipt.id || preparation.link.preparation.intake.projectId!==projectId || preparation.link.threadId!==preparation.thread.id)throw new Error('资料准备会话归属不匹配。');if(mounted.current)onPreparation?.(preparation);})}>送到知识收件并由 AI 整理</button></>}</article>)}
    {!run.items.length && <p>本次未取得候选正文，请查看各来源状态。</p>}</>}
  </section>;
}
