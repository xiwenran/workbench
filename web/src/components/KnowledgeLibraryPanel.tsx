import { useEffect, useRef, useState } from "react";
import { knowledgeApi, type KnowledgeDocument, type KnowledgeList, type KnowledgeSearch, type KnowledgeStatus } from "../lib/knowledge-api.js";
import { workbenchApi } from "../lib/workbench-api.js";

const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

export function KnowledgeLibraryPanel() {
  const [status, setStatus] = useState<KnowledgeStatus | null>(null);
  const [draft, setDraft] = useState({ root: "", directories: "", enabled: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [query, setQuery] = useState("");
  const [listing, setListing] = useState<KnowledgeList | null>(null);
  const [search, setSearch] = useState<KnowledgeSearch | null>(null);
  const [document, setDocument] = useState<KnowledgeDocument | null>(null);
  const sequence = useRef(0);

  function applyStatus(next: KnowledgeStatus) {
    setStatus(next);
    setDraft({ root: next.connection?.root ?? "", directories: next.connection?.allowedDirectories.join("\n") ?? "", enabled: next.connection?.enabled ?? false });
    setListing(null); setSearch(null); setDocument(null); setQuery("");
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
  const readable = Boolean(status?.connection?.enabled && status.health.ok);
  const results = search?.results ?? listing?.entries ?? [];
  const scan = search ?? listing;

  return <section className="knowledge-library-panel" aria-label="知识库设置">
    <p>连接本地 Obsidian 知识库，知识库工具仅读取允许目录中的 Markdown。原库保持只读，不复制正文，不自动上传或同步。</p>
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
    {readable && <section aria-label="知识库检索" className="knowledge-library-panel__browser">
      <form className="knowledge-library-panel__search" onSubmit={(event) => { event.preventDefault(); if (!query.trim()) return; setSearch(null); setListing(null); setDocument(null); void run(async () => setSearch(await knowledgeApi.search(query.trim()))); }}>
        <label className="field-label">搜索 Markdown 内容<input type="search" aria-label="搜索知识库内容" disabled={busy} value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        <button className="ghost-button" type="submit" disabled={busy || !query.trim()}>搜索</button>
      </form>
      <div className="knowledge-library-panel__actions">{status?.connection?.allowedDirectories.map((directory) => <button key={directory} className="ghost-button" disabled={busy} onClick={() => { setListing(null); setSearch(null); setDocument(null); void run(async () => setListing(await knowledgeApi.list(directory))); }}>浏览 {directory}</button>)}</div>
      {busy && <p role="status">正在读取…</p>}
      {scan && <p className="muted">扫描 {scan.scanned} 项，显示 {results.length} 项。{scan.truncated ? "已达到扫描或结果上限，结果不完整；请缩小允许目录或使用更具体的搜索词。" : ""}</p>}
      <div className="knowledge-library-panel__results">{results.map((entry) => <button type="button" className="knowledge-library-panel__entry" key={entry.path} disabled={busy} onClick={() => {
        setDocument(null);
        if ("type" in entry && entry.type === "directory") { setListing(null); setSearch(null); void run(async () => setListing(await knowledgeApi.list(entry.path))); }
        else void run(async () => setDocument(await knowledgeApi.read(entry.path)));
      }}><strong>{entry.name}{"type" in entry && entry.type === "directory" ? " /" : ""}</strong><span>{entry.path}</span>{"snippet" in entry && <span>{entry.snippet}</span>}</button>)}</div>
      {scan && !results.length && <p className="muted">未找到可读取的 Markdown。</p>}
      {document && <article className="knowledge-library-panel__preview" aria-label="知识库只读预览"><h4>{document.name}</h4><p className="muted">{document.path} · {document.size} 字节 · {document.modifiedAt}</p><pre><code>{document.content}</code></pre></article>}
    </section>}
  </section>;
}
