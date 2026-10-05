import { useEffect, useRef, useState } from "react";
import { knowledgeApi, type KnowledgeDocument, type KnowledgeList, type KnowledgeSearch, type KnowledgeStatus, type KnowledgeLintResult } from "../lib/knowledge-api.js";

const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

export function KnowledgeLibraryBrowser({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const [status, setStatus] = useState<KnowledgeStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [listing, setListing] = useState<KnowledgeList | null>(null);
  const [search, setSearch] = useState<KnowledgeSearch | null>(null);
  const [document, setDocument] = useState<KnowledgeDocument | null>(null);
  const [lint, setLint] = useState<KnowledgeLintResult | null>(null);
  const mounted = useRef(true);
  const lock = useRef(false);
  async function run(operation: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError("");
    try { await operation(); }
    catch (cause) { if (mounted.current) setError(errorText(cause)); }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  }
  const refresh = async () => {
    setStatus(null); setListing(null); setSearch(null); setDocument(null); setLint(null);
    const next = await knowledgeApi.status();
    if (mounted.current) setStatus(next);
  };
  useEffect(() => {
    mounted.current = true;
    void run(refresh);
    return () => { mounted.current = false; };
  }, []);
  const readable = Boolean(status?.connection?.enabled && status.health.ok);
  const results = search?.results ?? listing?.entries ?? [];
  const scan = search ?? listing;
  return <section className="knowledge-library-panel" aria-label="知识库搜索与阅读">
    <p>在已连接知识库的允许目录中搜索、浏览与只读阅读。</p>
    <button className="ghost-button" disabled={busy} onClick={() => void run(refresh)}>刷新连接状态</button>
    {status && !status.configured && <p role="status">尚未连接知识库。请先到「设置 → 知识库」选择知识库和允许读取的目录。</p>}
    {status?.configured && !status.connection?.enabled && <p role="status">连接已保存，尚未开启。请在知识库设置中开启只读连接。</p>}
    {status?.configured && !status.health.ok && <p role="alert">连接不可读取：{status.health.error || "请检查知识库目录与读取权限"}</p>}
    {!readable && onOpenSettings && <button className="ghost-button" onClick={onOpenSettings}>打开设置</button>}
    {busy && <p role="status">正在读取…</p>}
    {error && <p role="alert">读取失败：{error}</p>}
    {readable && <div className="knowledge-library-panel__browser">
      <p className="muted">来源：{status?.connection?.root} · 只读 · 允许目录：{status?.connection?.allowedDirectories.join("、")}</p>
      <button className="ghost-button" disabled={busy} onClick={() => {
        setLint(null);
        void run(async () => { const result = await knowledgeApi.lint(); if (mounted.current) setLint(result); });
      }}>只读巡检</button>
      <p className="muted">仅检查当前允许目录，最多 100 篇、4 MiB；补链与关联分组只代表本次子图。需要本机 Python 3.10+ 与已核验的原检查来源。</p>
      {lint && <article aria-label="只读巡检结果" className="knowledge-library-panel__preview">
        <h4>只读巡检结果</h4>
        <p>范围：{lint.scope.join("、")} · 实际读取 {lint.documentsRead} 篇 · {lint.bytesRead} 字节 · {lint.truncated ? "部分范围（已截断或存在读取失败）" : "本次范围读取完成"}</p>
        <p className="muted">检查版本：{lint.sourceVersion.slice(0, 12)} · 本次子图中的无反链页面与关联分组，不能代表整库；不包含完整断链检查。</p>
        {lint.notices.map((notice, index) => <p key={index}>{notice}</p>)}
        <h5>补链建议</h5>{lint.summary.suggestions.map((suggestion, index) => <p key={index}>{suggestion.page_a} ↔ {suggestion.page_b}：{suggestion.reasons.join("、")}</p>)}
        <h5>无反链页面（仅本次子图）</h5>{lint.summary.zero_backlinks.map((page) => <p key={page.path}>{page.path}</p>)}
        <h5>关联分组</h5><p>{lint.summary.community_count} 组；{lint.summary.loose_communities.length} 组连接较松散。</p>
        {lint.summary.loose_communities.map((group, index) => <p key={index}>连接较松散的分组：{group.members.join("、")}</p>)}
        <h5>基础问题</h5>{lint.summary.health_issues.map((issue, index) => <p key={index}>{issue.path} · {issue.type}：{issue.detail}</p>)}
        <details><summary>查看原检查报告（纯文本）</summary><pre><code>{lint.markdown}</code></pre></details>
      </article>}
      <form className="knowledge-library-panel__search" onSubmit={(event) => {
        event.preventDefault(); if (!query.trim()) return;
        setSearch(null); setListing(null); setDocument(null);
        void run(async () => { const value = await knowledgeApi.search(query.trim()); if (mounted.current) setSearch(value); });
      }}>
        <label className="field-label">搜索 Markdown 内容<input type="search" aria-label="搜索知识库内容" disabled={busy} value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        <button className="ghost-button" type="submit" disabled={busy || !query.trim()}>搜索</button>
      </form>
      <div className="knowledge-library-panel__actions">{status?.connection?.allowedDirectories.map((directory) => <button key={directory} className="ghost-button" disabled={busy} onClick={() => {
        setListing(null); setSearch(null); setDocument(null);
        void run(async () => { const value = await knowledgeApi.list(directory); if (mounted.current) setListing(value); });
      }}>浏览 {directory}</button>)}</div>
      {scan && <p className="muted">扫描 {scan.scanned} 项，显示 {results.length} 项。{scan.truncated ? "已达到扫描或结果上限，结果不完整；请缩小允许目录或使用更具体的搜索词。" : ""}</p>}
      <div className="knowledge-library-panel__results">{results.map((entry) => <button type="button" className="knowledge-library-panel__entry" key={entry.path} disabled={busy} onClick={() => {
        setDocument(null);
        if ("type" in entry && entry.type === "directory") {
          setListing(null); setSearch(null);
          void run(async () => { const value = await knowledgeApi.list(entry.path); if (mounted.current) setListing(value); });
        } else void run(async () => { const value = await knowledgeApi.read(entry.path); if (mounted.current) setDocument(value); });
      }}><strong>{entry.name}{"type" in entry && entry.type === "directory" ? " /" : ""}</strong><span>{entry.path}</span>{"snippet" in entry && <span>{entry.snippet}</span>}</button>)}</div>
      {scan && !results.length && <p className="muted">未找到可读取的 Markdown。</p>}
      {document && <article className="knowledge-library-panel__preview" aria-label="知识库只读预览"><h4>{document.name}</h4><p className="muted">{document.path} · {document.size} 字节 · {document.modifiedAt}</p><pre><code>{document.content}</code></pre></article>}
    </div>}
  </section>;
}
