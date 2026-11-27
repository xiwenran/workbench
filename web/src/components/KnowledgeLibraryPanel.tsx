import { useEffect, useRef, useState } from "react";
import { knowledgeApi, type KnowledgeConnection, type KnowledgeStatus } from "../lib/knowledge-api.js";
import { workbenchApi } from "../lib/workbench-api.js";
import { WorkbenchModal } from "./WorkbenchModal.js";

const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

export interface KnowledgeRegistryApi {
  list(): Promise<{ activeId: string | null; libraries: (KnowledgeConnection & { health: KnowledgeStatus['health'] })[] }>;
  register(connection: KnowledgeConnection): Promise<KnowledgeStatus>;
  activate(id: string): Promise<KnowledgeStatus>;
  remove(id: string): Promise<KnowledgeStatus>;
}
export interface KnowledgeLibraryPanelProps { registryApi?: KnowledgeRegistryApi; onConnectionChange?: (status: KnowledgeStatus) => void }
export function KnowledgeLibraryPanel({ registryApi, onConnectionChange }: KnowledgeLibraryPanelProps) {
  const [status, setStatus] = useState<KnowledgeStatus | null>(null);
  const [registry, setRegistry] = useState<Awaited<ReturnType<KnowledgeRegistryApi['list']>> | null>(null);
  const [draft, setDraft] = useState({ root: "", directories: "", enabled: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const sequence = useRef(0);
  const [confirmWholeLibrary, setConfirmWholeLibrary] = useState(false);

  function applyStatus(next: KnowledgeStatus) {
    setStatus(next);
    setConfirmWholeLibrary(false);
    setDraft({ root: next.connection?.root ?? "", directories: (next.connection?.allowedDirectories ?? []).join("\n"), enabled: next.connection?.enabled ?? false });
  }
  async function refreshRegistry() { if (registryApi) setRegistry(await registryApi.list()); }
  async function changed(next: KnowledgeStatus) { applyStatus(next); await refreshRegistry(); onConnectionChange?.(next); }
  useEffect(() => {
    const id = ++sequence.current;
    void Promise.all([knowledgeApi.status(), registryApi?.list()]).then(([next, saved]) => { if (id === sequence.current) { applyStatus(next); setRegistry(saved ?? null); } })
      .catch((cause: unknown) => { if (id === sequence.current) setError(errorText(cause)); });
    return () => { ++sequence.current; };
  }, [registryApi]);

  async function run(operation: () => Promise<void>) {
    if (busy) return;
    const id = ++sequence.current;
    setBusy(true); setError(""); setNotice("");
    try { await operation(); }
    catch (cause) { if (id === sequence.current) setError(errorText(cause)); }
    finally { if (id === sequence.current) setBusy(false); }
  }
  const allowedDirectories = [...new Set(draft.directories.split(/\r?\n/).map((value) => value.trim()).filter(Boolean))];

  return <section className="knowledge-library-panel settings-service-card" aria-label="知识库设置">
    <h4>连接 Obsidian 知识库</h4>
    
    <details><summary>了解读取范围</summary></details>
    <p role="status">{status ? !status.configured ? "尚未连接知识库" : status.connection?.enabled ? "已开启只读连接" : "连接已保存，尚未开启" : error ? "连接状态未读取" : "正在读取连接状态…"}</p>
    {status?.configured && <p className="muted">连接检查：{status.health.ok ? "可读取" : status.health.error || "当前不可读取"}</p>}
    {registryApi && <div aria-label="已登记知识库"><h5>已登记知识库</h5><ul>{registry?.libraries.map(connection => {
      const ok = connection.health?.ok ?? true;
      const rootLabel = connection.root || (connection as { name?: string }).name || connection.id || "知识库";
      const dirs = connection.allowedDirectories ?? [];
      return <li key={connection.id ?? rootLabel}>
      <span>{rootLabel} {connection.id === registry.activeId ? "（当前激活）" : "（未激活）"} · {connection.enabled ? "只读已启用" : "只读未启用"} · {ok ? "可读取" : connection.health?.error || "不可读取"}</span>
      <button type="button" className="ghost-button" disabled={busy} onClick={() => { setDraft({ root: rootLabel, directories: dirs.join("\n"), enabled: connection.enabled }); setConfirmWholeLibrary(false); }}>编辑读取范围</button>
      <button type="button" className="ghost-button" disabled={busy || !ok || connection.id === registry.activeId} onClick={() => void run(async () => { await changed(await registryApi.activate(connection.id!)); setNotice("当前知识库已切换。"); })}>设为当前知识库</button>
      <button type="button" className="ghost-button" disabled={busy} onClick={() => void run(async () => { await changed(await registryApi.remove(connection.id!)); setNotice("已撤销该库连接，原库文件保持原样。"); })}>撤销此库连接</button>
    </li>;
    })}</ul></div>}
    <form className="knowledge-library-panel__form" onSubmit={(event) => {
      event.preventDefault();
      if (!draft.root.trim() || !allowedDirectories.length) return;
      void run(async () => { await changed(await (registryApi?.register ?? knowledgeApi.register)({ root: draft.root.trim(), allowedDirectories, enabled: draft.enabled, readonly: true })); setNotice("只读连接已保存。"); });
    }}>
      <label className="field-label">知识库根目录<input aria-label="知识库根目录" readOnly required value={draft.root} disabled={busy} placeholder="选择本地知识库文件夹" onChange={(event) => setDraft({ root: event.target.value, directories: "", enabled: false })} /></label>
      <button type="button" className="ghost-button" disabled={busy} onClick={() => void run(async () => {
        const picked = await workbenchApi.pickProjectDirectory();
        if (picked && picked.path !== draft.root) { setDraft({ root: picked.path, directories: "", enabled: false }); setConfirmWholeLibrary(false); }
      })}>选择知识库文件夹</button>
      <div className="field-label">允许读取哪些文件夹</div>
      <ul className="knowledge-folder-list">{allowedDirectories.map(directory => <li key={directory}><span>{directory === "." ? "整个知识库（已明确选择）" : directory}</span><button type="button" className="ghost-button" disabled={busy} aria-label={`移出读取范围 ${directory}`} onClick={() => setDraft(value => ({ ...value, directories: allowedDirectories.filter(item => item !== directory).join("\n") }))}>移出</button></li>)}</ul>
      <button type="button" className="ghost-button" disabled={busy || !draft.root} onClick={() => void run(async () => {
        const picked = await workbenchApi.pickProjectDirectory();
        if (!picked) return;
        const root = draft.root.replace(/[\\/]+$/, "");
        const selected = picked.path.replace(/[\\/]+$/, "");
        if (selected !== root && !selected.startsWith(root + "/") && !selected.startsWith(root + "\\")) throw new Error("请选择知识库内的文件夹。");
        const relative = selected === root ? "." : selected.slice(root.length + 1).replace(/\\/g, "/");
        if (relative === ".") { setConfirmWholeLibrary(true); return; }
        setDraft(value => ({ ...value, directories: [...new Set([...allowedDirectories, relative])].join("\n") }));
      })}>选择允许读取的文件夹</button>
      
      <label className="knowledge-library-panel__toggle"><input type="checkbox" aria-label="开启只读连接" checked={draft.enabled} disabled={busy} onChange={(event) => setDraft((value) => ({ ...value, enabled: event.target.checked }))} />开启只读连接（保存后生效）</label>
      <div className="knowledge-library-panel__actions"><button type="submit" className="ghost-button" disabled={busy || !status || !draft.root.trim() || !allowedDirectories.length}>保存连接</button>
        {!registryApi && status?.configured && <button type="button" className="ghost-button" disabled={busy} onClick={() => void run(async () => { await changed(await knowledgeApi.remove()); setNotice("已移出连接，原库文件保持原样。"); })}>移出连接</button>}
        <button type="button" className="ghost-button" disabled={busy} onClick={() => void run(async () => { applyStatus(await knowledgeApi.status()); await refreshRegistry(); })}>刷新连接状态</button></div>
    </form>
    {confirmWholeLibrary && <WorkbenchModal compact label="允许读取整个知识库" onClose={() => setConfirmWholeLibrary(false)}><div className="settings-service-actions"><button className="ghost-button" onClick={() => setConfirmWholeLibrary(false)}>取消</button><button className="primary-button" onClick={() => { setDraft(value => ({ ...value, directories: [...new Set([...allowedDirectories, "."])].join("\n") })); setConfirmWholeLibrary(false); }}>确认加入读取范围</button></div></WorkbenchModal>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
