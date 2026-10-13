import { useEffect, useRef, useState } from "react";
import { WorkbenchSelect } from "./WorkbenchSelect.js";
import { knowledgeMaintenanceApi, KnowledgeMaintenanceApiError, type PublicationInspection, type MaintenancePreview, type MaintenanceResult } from "../lib/knowledge-maintenance-api.js";

export function KnowledgePublicationPanel({ projectId, preparedPreview, onReturnRevision }: { projectId: string; preparedPreview?: MaintenancePreview; onReturnRevision?: () => void }) {
  const [inspection, setInspection] = useState<PublicationInspection | null>(null), [sourceId, setSourceId] = useState(""), [sectionId, setSectionId] = useState("");
  const [date, setDate] = useState(""), [title, setTitle] = useState(""), [platform, setPlatform] = useState("");
  const [preview, setPreview] = useState<MaintenancePreview | null>(null), [result, setResult] = useState<MaintenanceResult | null>(null), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const revision = useRef(0), active = useRef(false), flight = useRef<number | null>(null), scope = useRef(projectId); scope.current = projectId;
  const current = (id: number, owner: string) => active.current && revision.current === id && scope.current === owner;
  const clear = () => { ++revision.current; setPreview(null); setResult(null); setError(""); };
  async function run(action: (id: number, owner: string) => Promise<void>) {
    if (flight.current !== null) return; const id = ++revision.current, owner = projectId; flight.current = id; setBusy(true); setError("");
    try { await action(id, owner); } catch (cause) { if (current(id, owner)) { setError(cause instanceof Error ? cause.message : "文章归档未完成"); if (cause instanceof KnowledgeMaintenanceApiError) setResult(cause.result ?? null); } }
    finally { if (flight.current === id) { flight.current = null; if (current(id, owner)) setBusy(false); } }
  }
  async function refresh(id: number, owner: string) { const value = await knowledgeMaintenanceApi.publicationInspect(); if (current(id, owner)) { setInspection(value); setSourceId(""); setSectionId(""); setPreview(null); setResult(null); } }
  useEffect(() => {
    active.current = true; ++revision.current; flight.current = null; setBusy(false); setInspection(null); setSourceId(""); setSectionId(""); setDate(""); setTitle(""); setPlatform(""); setPreview(null); setResult(null); setError("");
    if (preparedPreview) { if (preparedPreview.expiresAt <= Date.now()) setError("维护建议已过期，请返回会话修订。"); else setPreview(preparedPreview); }
    else void run(refresh);
    return () => { active.current = false; ++revision.current; flight.current = null; };
  }, [projectId, preparedPreview?.previewId]);
  return <section className="knowledge-library-panel" aria-label="已发布文章归档">
    <h4>归档已发布文章</h4><p>选择本人已经发布的草稿，预览归档位置与个人简介中的发布记录后确认。此处记录发布结果，不向平台发送文章。</p>
    <button className="ghost-button" disabled={busy} onClick={() => { clear(); void run(refresh); }}>读取授权草稿与现存章节</button>
    {inspection?.unavailable.map(value => <p role="status" key={value}>{value}</p>)}
    <label className="field-label">源文章<WorkbenchSelect label="归档源文章" value={sourceId} disabled={busy} options={[{ value: "", label: "选择授权草稿" }, ...(inspection?.sources ?? []).map(source => ({ value: source.id, label: source.path }))]} onChange={value => { clear(); setSourceId(value); }} /></label>
    <label className="field-label">发布记录章节<WorkbenchSelect label="发布记录章节" value={sectionId} disabled={busy} options={[{ value: "", label: "选择个人简介现存章节" }, ...(inspection?.sections ?? []).map(section => ({ value: section.id, label: section.title }))]} onChange={value => { clear(); setSectionId(value); }} /></label>
    <label className="field-label">发布日期<input aria-label="文章发布日期" type="date" value={date} disabled={busy} onChange={event => { clear(); setDate(event.target.value); }} /></label>
    <label className="field-label">文章标题<input aria-label="归档文章标题" value={title} disabled={busy} onChange={event => { clear(); setTitle(event.target.value); }} /></label>
    <label className="field-label">发布平台<input aria-label="文章发布平台" value={platform} disabled={busy} onChange={event => { clear(); setPlatform(event.target.value); }} /></label>
    <button className="ghost-button" disabled={busy || !inspection || !sourceId || !sectionId || !date || !title.trim() || !platform.trim()} onClick={() => { setPreview(null); setResult(null); void run(async (id, owner) => { const value = await knowledgeMaintenanceApi.publicationPreview({ inspectId: inspection!.inspectId, sourceId, sectionId, date, title, platform }); if (current(id, owner)) setPreview(value); }); }}>预览文章归档与发布记录</button>
    {busy && <p role="status">正在处理文章归档…</p>}{error && <p role="alert">{error}</p>}
    {preview && <div className="knowledge-library-panel__preview" aria-label="文章归档完整预览">
      <p>归档和发布记录分步执行；原记录流程可能统一个人简介的行尾，请核对每个对象的完整差异。</p>
      {preview.changes.map(change => <section key={change.path}><p>{change.action}：{change.path}</p>{change.sourcePath && <p>移动源：{change.sourcePath} → 目标：{change.path}</p>}{change.section && <p>章节：{change.section}</p>}<p>完整原文：</p><pre aria-label={`原文 ${change.path}`}>{change.before}</pre><p>完整结果：</p><pre aria-label={`结果 ${change.path}`}>{change.after}</pre><details><summary>查看差异</summary><pre aria-label={`差异 ${change.path}`}>{change.diff}</pre></details></section>)}
      <button className="ghost-button" disabled={busy} onClick={() => { if (flight.current !== null) return; const value = preview; setPreview(null); void run(async (id, owner) => { const saved = await knowledgeMaintenanceApi.publicationConfirm({ previewId: value.previewId, expectedPreviewHash: value.previewHash, confirmed: true }); if (current(id, owner)) setResult(saved); }); }}>确认归档并追加这条发布记录</button>
      <button className="ghost-button" disabled={busy} onClick={clear}>取消本次归档</button>
      {onReturnRevision && <button className="ghost-button" disabled={busy} onClick={() => { clear(); onReturnRevision(); }}>返回会话修订</button>}
    </div>}
    {result && <section aria-label="文章归档结果"><p role={result.status === "saved" ? "status" : "alert"}>{result.status === "saved" ? "文章归档与发布记录已读回核对。" : "文章归档未全部完成，请按以下对象核对，不会自动重试或回滚。"}</p>{result.changed.map(value => <p key={value}>已核实变动：{value}</p>)}{result.unverified.map(value => <p key={value}>可能已变动，待核对：{value}</p>)}{result.unchanged.map(value => <p key={value}>本次未写：{value}</p>)}<details><summary>查看原文备份与操作记录</summary>{result.backupPaths.map(value => <p key={value}>{value}</p>)}{result.journalPath && <p>{result.journalPath}</p>}</details></section>}
  </section>;
}
