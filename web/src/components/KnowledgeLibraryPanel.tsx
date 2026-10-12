import { useEffect, useRef, useState } from "react";
import { knowledgeApi, type KnowledgeStatus } from "../lib/knowledge-api.js";
import { workbenchApi } from "../lib/workbench-api.js";

const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

export function KnowledgeLibraryPanel() {
  const [status, setStatus] = useState<KnowledgeStatus | null>(null);
  const [draft, setDraft] = useState({ root: "", directories: "", enabled: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const sequence = useRef(0);

  function applyStatus(next: KnowledgeStatus) {
    setStatus(next);
    setDraft({ root: next.connection?.root ?? "", directories: next.connection?.allowedDirectories.join("\n") ?? "", enabled: next.connection?.enabled ?? false });
  }
  useEffect(() => {
    const id = ++sequence.current;
    void knowledgeApi.status().then((next) => { if (id === sequence.current) applyStatus(next); })
      .catch((cause: unknown) => { if (id === sequence.current) setError(errorText(cause)); });
    return () => { ++sequence.current; };
  }, []);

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
    <p>连接本地 Obsidian 知识库，知识库工具仅读取允许目录中的 Markdown。原库保持只读，不复制正文，不自动上传或同步。</p>
    <p className="muted">需要搜索或阅读知识库内容时，可在新建创作会话中提出要求。</p>
    <p className="muted">启用后，新建的创作会话可搜索、读取知识库。已有会话与导入会话暂不自动获得这些工具，需新建会话。</p>
    <p className="muted">目录范围仅约束知识库工具，无法限制 Codex 原生命令工具读取本地文件。</p>
    <p role="status">{status ? !status.configured ? "尚未连接知识库" : status.connection?.enabled ? "已开启只读连接" : "连接已保存，尚未开启" : error ? "连接状态未读取" : "正在读取连接状态…"}</p>
    {status?.configured && <p className="muted">连接检查：{status.health.ok ? "可读取" : status.health.error || "当前不可读取"}</p>}
    <form className="knowledge-library-panel__form" onSubmit={(event) => {
      event.preventDefault();
      if (!draft.root.trim() || !allowedDirectories.length) return;
      void run(async () => { applyStatus(await knowledgeApi.register({ root: draft.root.trim(), allowedDirectories, enabled: draft.enabled, readonly: true })); setNotice("只读连接已保存。"); });
    }}>
      <label className="field-label">知识库根目录<input aria-label="知识库根目录" required value={draft.root} disabled={busy} placeholder="选择本地知识库文件夹" onChange={(event) => setDraft({ root: event.target.value, directories: "", enabled: false })} /></label>
      <button type="button" className="ghost-button" disabled={busy} onClick={() => void run(async () => {
        const picked = await workbenchApi.pickProjectDirectory();
        if (picked) setDraft({ root: picked.path, directories: "", enabled: false });
      })}>选择知识库文件夹</button>
      <label className="field-label">允许读取的相对目录<textarea aria-label="允许读取的相对目录" required rows={3} disabled={busy} value={draft.directories} placeholder="每行一个目录，如：项目/图言" onChange={(event) => setDraft((value) => ({ ...value, directories: event.target.value }))} /></label>
      <p className="muted">以知识库根目录为起点，每行填写一个目录。允许全库读取时需明确填写「.」。</p>
      <label className="knowledge-library-panel__toggle"><input type="checkbox" aria-label="开启只读连接" checked={draft.enabled} disabled={busy} onChange={(event) => setDraft((value) => ({ ...value, enabled: event.target.checked }))} />开启只读连接（保存后生效）</label>
      <div className="knowledge-library-panel__actions"><button type="submit" className="ghost-button" disabled={busy || !status || !draft.root.trim() || !allowedDirectories.length}>保存连接</button>
        {status?.configured && <button type="button" className="ghost-button" disabled={busy} onClick={() => void run(async () => { applyStatus(await knowledgeApi.remove()); setNotice("已移出连接，原库文件保持原样。"); })}>移出连接</button>}
        <button type="button" className="ghost-button" disabled={busy} onClick={() => void run(async () => applyStatus(await knowledgeApi.status()))}>刷新连接状态</button></div>
    </form>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
