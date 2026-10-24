import { useEffect, useRef, useState } from "react";
import { WorkbenchSelect } from "./WorkbenchSelect.js";
import { knowledgeMaintenanceApi, KnowledgeMaintenanceApiError, type ProfileInspection, type MaintenancePreview, type MaintenanceResult } from "../lib/knowledge-maintenance-api.js";

export function KnowledgeProfilePanel({ projectId, preparedPreview, onReturnRevision }: { projectId: string; preparedPreview?: MaintenancePreview; onReturnRevision?: () => void }) {
  const [targetPath, setTargetPath] = useState("关于我/项目总览.md");
  const [inspection, setInspection] = useState<ProfileInspection | null>(null), [operation, setOperation] = useState<"table_update" | "table_add">("table_update");
  const [tableId, setTableId] = useState(""), [rowId, setRowId] = useState(""), [cellValues, setCells] = useState<string[]>([]);
  const [preview, setPreview] = useState<MaintenancePreview | null>(null), [result, setResult] = useState<MaintenanceResult | null>(null), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const revision = useRef(0), active = useRef(false), flight = useRef<number | null>(null), scope = useRef(projectId); scope.current = projectId;
  const current = (id: number, owner: string) => active.current && revision.current === id && scope.current === owner;
  const clear = () => { ++revision.current; setPreview(null); setResult(null); setError(""); };
  const resetSelection = () => { setTableId(""); setRowId(""); setCells([]); };
  async function run(action: (id: number, owner: string) => Promise<void>) {
    if (flight.current !== null) return; const id = ++revision.current, owner = projectId; flight.current = id; setBusy(true); setError("");
    try { await action(id, owner); } catch (cause) { if (current(id, owner)) { setError(cause instanceof Error ? cause.message : "个人资料维护未完成"); if (cause instanceof KnowledgeMaintenanceApiError) setResult(cause.result ?? null); } }
    finally { if (flight.current === id) { flight.current = null; if (current(id, owner)) setBusy(false); } }
  }
  async function refresh(id: number, owner: string, selectedPath = targetPath) { const value = await knowledgeMaintenanceApi.profileInspect(selectedPath); if (current(id, owner)) { setInspection(value); resetSelection(); setPreview(null); setResult(null); } }
  useEffect(() => { const initialPath = preparedPreview?.changes[0]?.path ?? "关于我/项目总览.md"; setTargetPath(initialPath); active.current = true; ++revision.current; flight.current = null; setBusy(false); setInspection(null); resetSelection(); setPreview(null); setResult(null); setError(""); if (preparedPreview) { if (preparedPreview.expiresAt <= Date.now()) setError("维护建议已过期，请返回会话修订。"); else setPreview(preparedPreview); } else void run((id, owner) => refresh(id, owner, initialPath)); return () => { active.current = false; ++revision.current; flight.current = null; }; }, [projectId, preparedPreview?.previewId]);
  const table = inspection?.tables.find(table => table.id === tableId);
  const canPreview = !!table && cellValues.length === table.headers.length && (operation === "table_add" || !!rowId);
  return <section className="knowledge-library-panel" aria-label="项目总览维护">
    {onReturnRevision && <button className="ghost-button" disabled={busy} onClick={() => { clear(); onReturnRevision(); }}>返回会话修订</button>}
    <h4>维护项目总览</h4><p>读取已授权项目总览中的真实表格和行，只修改明确选择的对象。页面结构无法唯一定位时，请先在原库核对。</p>
    <label className="field-label">知识页相对路径<input aria-label="项目总览知识页路径" value={targetPath} disabled={busy} onChange={event => { clear(); setTargetPath(event.target.value); setInspection(null); resetSelection(); }} /></label>
    <button className="ghost-button" disabled={busy || !targetPath.trim()} onClick={() => { clear(); setInspection(null); resetSelection(); void run(refresh); }}>读取项目表格</button>
    {inspection?.unavailable.map(value => <p role="status" key={value}>{value}</p>)}
    <label className="field-label">维护方式<WorkbenchSelect label="个人资料维护方式" value={operation} disabled={busy} options={[{ value: "table_update", label: "更新现存项目行" }, { value: "table_add", label: "向现存项目表格新增行" }]} onChange={value => { clear(); setOperation(value as typeof operation); resetSelection(); }} /></label>
    <>
      <p>当前页面：{inspection?.path ?? targetPath}</p><label className="field-label">现存表格<WorkbenchSelect label="项目现存表格" value={tableId} disabled={busy} options={[{ value: "", label: "选择唯一表头的真实表格" }, ...(inspection?.tables ?? []).map(table => ({ value: table.id, label: table.headers.join(" / ") }))]} onChange={value => { clear(); setTableId(value); setRowId(""); setCells(inspection?.tables.find(table => table.id === value)?.headers.map(() => "") ?? []); }} /></label>
      {operation === "table_update" && <label className="field-label">现存行<WorkbenchSelect label="项目现存行" value={rowId} disabled={busy} options={[{ value: "", label: "选择要更新的原行" }, ...(table?.rows ?? []).map(row => ({ value: row.id, label: row.values.join(" / ") }))]} onChange={value => { clear(); setRowId(value); setCells(table?.rows.find(row => row.id === value)?.values ?? []); }} /></label>}
      {table?.headers.map((header, index) => <label className="field-label" key={header}>{header}<input aria-label={`项目字段 ${header}`} value={cellValues[index] ?? ""} disabled={busy || operation === "table_update" && !rowId} onChange={event => { clear(); setCells(values => values.map((value, position) => position === index ? event.target.value : value)); }} /></label>)}
    </>
    <button className="ghost-button" disabled={busy || !inspection || !canPreview} onClick={() => { setPreview(null); setResult(null); void run(async (id, owner) => { const input = { inspectId: inspection!.inspectId, operation, tableId, ...(operation === "table_update" ? { rowId } : {}), cellValues }; const value = await knowledgeMaintenanceApi.profilePreview(input); if (current(id, owner)) setPreview(value); }); }}>预览选中的资料变更</button>
    {busy && <p role="status">正在处理个人资料…</p>}{error && <p role="alert">{error}</p>}
    {preview && <section className="knowledge-library-panel__preview" aria-label="个人资料完整预览">{preview.changes.map(change => <div key={change.path}><p>{change.action}：{change.path}</p>{change.section && <p>目标章节：{change.section}</p>}<p>完整原文：</p><pre aria-label={`原文 ${change.path}`}>{change.before}</pre><p>完整结果：</p><pre aria-label={`结果 ${change.path}`}>{change.after}</pre><details><summary>查看差异</summary><pre aria-label={`差异 ${change.path}`}>{change.diff}</pre></details></div>)}<button className="ghost-button" disabled={busy} onClick={() => { if (flight.current !== null) return; const value = preview; setPreview(null); void run(async (id, owner) => { const saved = await knowledgeMaintenanceApi.profileConfirm({ previewId: value.previewId, expectedPreviewHash: value.previewHash, confirmed: true }); if (current(id, owner)) setResult(saved); }); }}>确认这次个人资料变更</button><button className="ghost-button" disabled={busy} onClick={clear}>取消本次资料变更</button></section>}
    {result && <section aria-label="个人资料维护结果"><p role={result.status === "saved" ? "status" : "alert"}>{result.status === "saved" ? "明确选择的个人资料变更已读回核对。" : "资料维护未完成，请核对现存文件与原文备份，不会自动重试或回滚。"}</p>{result.changed.map(value => <p key={value}>已核实变动：{value}</p>)}{result.unverified.map(value => <p key={value}>可能已变动，待核对：{value}</p>)}{result.unchanged.map(value => <p key={value}>本次未写：{value}</p>)}<details><summary>查看原文备份与操作记录</summary>{result.backupPaths.map(value => <p key={value}>{value}</p>)}{result.journalPath && <p>{result.journalPath}</p>}</details></section>}
  </section>;
}
