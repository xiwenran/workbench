import { useEffect, useRef, useState } from "react";
import { KnowledgeApiError, knowledgeApi, type KnowledgeInitializationPlan, type KnowledgeInitializationResult } from "../lib/knowledge-api.js";
import { workbenchApi } from "../lib/workbench-api.js";

export function KnowledgeInitializePanel() {
  const [parentDirectory, setParentDirectory] = useState("");
  const [name, setName] = useState("");
  const [preview, setPreview] = useState<KnowledgeInitializationPlan | null>(null);
  const [result, setResult] = useState<KnowledgeInitializationResult | null>(null);
  const [error, setError] = useState("");
  const [partial, setPartial] = useState<string[]>([]);
  const [failedTarget, setFailedTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const revision = useRef(0); const lock = useRef(false); const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; ++revision.current; }; }, []);
  function clear() { ++revision.current; setPreview(null); setResult(null); setError(""); setPartial([]); setFailedTarget(""); }
  async function run(operation: (id: number) => Promise<void>) {
    if (lock.current) return;
    lock.current = true; const id = ++revision.current;
    setBusy(true); setError(""); setPartial([]); setFailedTarget("");
    try { await operation(id); }
    catch (cause) {
      if (mounted.current && id === revision.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
        setPartial(cause instanceof KnowledgeApiError ? cause.partialCreatedPaths : []);
        setFailedTarget(cause instanceof KnowledgeApiError ? cause.target ?? "" : "");
        setPreview(null); setResult(null);
      }
    } finally { lock.current = false; if (mounted.current) setBusy(false); }
  }
  return <section className="knowledge-library-panel" aria-label="新建基础知识库">
    <h4>新建基础知识库</h4>
    <p>依据原规则生成目录与空白模板，先预览，再确认创建到全新目录。</p>
    <div className="knowledge-library-panel__form">
      <label className="field-label">父目录<input aria-label="新知识库父目录" value={parentDirectory} disabled={busy} placeholder="选择新知识库所在的文件夹" onChange={(event) => { clear(); setParentDirectory(event.target.value); }} /></label>
      <button className="ghost-button" disabled={busy} onClick={() => void run(async (id) => {
        const picked = await workbenchApi.pickProjectDirectory();
        if (mounted.current && id === revision.current && picked) { clear(); setParentDirectory(picked.path); }
      })}>选择父目录</button>
      <label className="field-label">知识库名称<input aria-label="新知识库名称" value={name} disabled={busy} placeholder="填写全新的目录名" onChange={(event) => { clear(); setName(event.target.value); }} /></label>
      <button className="ghost-button" disabled={busy || !parentDirectory || !name} onClick={() => void run(async (id) => {
        setPreview(null); setResult(null);
        const value = await knowledgeApi.planInitialization({ parentDirectory, name });
        if (mounted.current && id === revision.current) setPreview(value);
      })}>预览新知识库</button>
    </div>
    {busy && <p role="status">正在处理新库请求…</p>}
    {error && <p role="alert">新库创建未完成：{error}</p>}
    {failedTarget && <p role="alert">创建目标：{failedTarget}</p>}
    {!!partial.length && <div role="alert"><p>部分路径已创建，请核对以下清单后再决定后续处理：</p><ul>{partial.map((entry) => <li key={entry}>{entry}</li>)}</ul></div>}
    {preview && <section aria-label="新知识库创建预览">
      <p>目标：{preview.target}</p><p className="muted">规则版本：{preview.sourceVersion} · 来源摘要：{preview.sourceHash}</p>
      <p>将创建的目录：</p><ul>{preview.directories.map((directory) => <li key={directory}>{directory}</li>)}</ul>
      {preview.files.map((file) => <details key={file.path}><summary>{file.path}</summary><pre><code>{file.content}</code></pre></details>)}
      <button className="ghost-button" disabled={busy} onClick={() => void run(async (id) => {
        const value = await knowledgeApi.createInitialization({ parentDirectory, name, expectedPreviewHash: preview.previewHash });
        if (mounted.current && id === revision.current) { setResult(value); setPreview(null); }
      })}>确认创建新知识库</button>
    </section>}
    {result && <section aria-label="新知识库创建结果"><p role="status">基础知识库已创建：{result.target}</p>
      <p>实际创建的目录与文件：</p><ul>{[...result.createdDirectories, ...result.createdFiles].map((entry) => <li key={entry}>{entry}</li>)}</ul>
      <p className="muted">如需搜索阅读，请到设置中登记此库与允许目录。现有连接保持原样，备份需另行安排。</p>
    </section>}
  </section>;
}
