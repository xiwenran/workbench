import { useEffect, useRef, useState } from "react";
import type { CodexThread, SourceCodexSession, SourceCodexRecord } from "@core/conversation-types.js";
import { conversationApi } from "../lib/conversation-api.js";

const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
type TargetDirectory = { cwd: string; name: string; projectId?: string };

export function SourceConversationsPanel({ directories, currentCwd, nativeBusy, onView, onImported }: {
  directories: TargetDirectory[];
  currentCwd: string;
  nativeBusy: boolean;
  onView: (source: SourceCodexSession) => void;
  onImported: (thread: CodexThread, cwd: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [sources, setSources] = useState<SourceCodexSession[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<SourceCodexSession | null>(null);
  const [targetCwd, setTargetCwd] = useState("");
  const [importing, setImporting] = useState(false);
  const loadLock = useRef(false);

  async function load(next?: string) {
    if (loadLock.current) return;
    loadLock.current = true;
    setLoading(true);
    setError("");
    if (!next) setPending(null);
    try {
      const result = await conversationApi.sources(next);
      setSources((current) => next ? [...current, ...result.sources.filter((entry) => !current.some((previous) => previous.sourceKey === entry.sourceKey))] : result.sources);
      setCursor(result.nextCursor);
      setWarnings((current) => [...new Set([...(next ? current : []), ...result.warnings])]);
      setLoaded(true);
    } catch (cause) { setError(errorText(cause)); }
    finally { loadLock.current = false; setLoading(false); }
  }

  async function importSelected() {
    const target = directories.find((entry) => entry.cwd === targetCwd);
    if (!pending || !target || importing || nativeBusy) return;
    setImporting(true);
    setError("");
    try {
      const result = await conversationApi.importSource(pending, { cwd: target.cwd, ...(target.projectId ? { projectId: target.projectId } : {}) });
      if (result.thread.id === pending.threadId) throw new Error("导入没有返回新的会话，不能在原记录上继续。");
      setPending(null);
      onImported(result.thread, result.link.cwd);
    } catch (cause) { setError(errorText(cause)); }
    finally { setImporting(false); }
  }

  return <section className="conversation__source-list" aria-label="Codex 原记录">
    <button className="conversation__scan" aria-expanded={open} onClick={() => { setOpen((value) => !value); if (!open && !loaded) void load(); }}>Codex 原记录</button>
    {open && <>
      <button className="conversation__more" disabled={loading || importing} onClick={() => void load()}>刷新原记录列表</button>
      <p className="conversation__load-state">电脑上的 Codex 原记录。查看只读；导入会创建工作台的新会话。</p>
      {warnings.map((warning) => <p className="conversation__load-state" key={warning}>{warning}</p>)}
      {sources.map((source) => <article className="conversation__source-entry" key={source.sourceKey}>
        <strong>{source.title || "未命名会话"}</strong><small>{source.cwd}</small><small>{source.updatedAt || source.createdAt}{source.archived ? " · 已归档" : ""}</small>
        <div className="conversation__source-actions"><button onClick={() => onView(source)}>查看原记录</button><button disabled={nativeBusy || importing || !directories.length} onClick={() => { setPending(source); setTargetCwd(directories.find((entry) => entry.cwd === currentCwd)?.cwd ?? directories[0]?.cwd ?? ""); }}>导入并继续</button></div>
      </article>)}
      {pending && <div className="conversation__source-import">
        <strong>导入「{pending.title || "未命名会话"}」</strong>
        <label>继续工作的目录<select aria-label="导入后的工作目录" value={targetCwd} onChange={(event) => setTargetCwd(event.target.value)}>{directories.map((entry) => <option key={entry.cwd} value={entry.cwd}>{entry.name} · {entry.cwd}</option>)}</select></label>
        <p>导入已结束的记录快照，创建新的会话。历史内容按会话日志导入，原客户端设置不迁移。原记录保留；工具和图片的完整覆盖尚未核验。</p>
        <button disabled={importing || nativeBusy || !directories.some((entry) => entry.cwd === targetCwd)} onClick={() => void importSelected()}>{importing ? "正在导入…" : "确认导入并继续"}</button><button disabled={importing} onClick={() => setPending(null)}>取消</button>
      </div>}
      {loading && <p className="conversation__load-state" role="status">正在读取原记录目录…</p>}
      {error && <p className="conversation__load-state conversation__load-state--error" role="alert">{error}<button disabled={loading || importing} onClick={() => void load()}>重新读取目录</button></p>}
      {!loading && !error && loaded && !sources.length && <p className="conversation__load-state">未找到可列出的原记录。</p>}
      {cursor && <button className="conversation__more" disabled={loading || importing} onClick={() => void load(cursor)}>加载更多原记录</button>}
    </>}
  </section>;
}

export function SourceConversationViewer({ source, onClose }: { source: SourceCodexSession; onClose: () => void }) {
  const [records, setRecords] = useState<SourceCodexRecord[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const readSequence = useRef(0);
  const pageLock = useRef(false);
  const readAbort = useRef<AbortController | null>(null);

  async function load(next?: string) {
    if (pageLock.current) return;
    pageLock.current = true;
    const sequence = readSequence.current;
    const controller = new AbortController();
    readAbort.current = controller;
    setLoading(true);
    setError("");
    try {
      const result = await conversationApi.sourcePage(source, next, controller.signal);
      if (sequence !== readSequence.current) return;
      setRecords((current) => next ? [...current, ...result.items.filter((entry) => !current.some((previous) => previous.id === entry.id))] : result.items);
      setCursor(result.nextCursor);
      setWarnings((current) => [...new Set([...(next ? current : []), ...result.warnings])]);
    } catch (cause) { if (sequence === readSequence.current) setError(errorText(cause)); }
    finally { if (sequence === readSequence.current) { pageLock.current = false; setLoading(false); } }
  }

  useEffect(() => {
    void load();
    return () => { ++readSequence.current; readAbort.current?.abort(); pageLock.current = false; };
  }, [source.sourceKey, source.revision]);

  const labels: Record<string, string> = { userMessage: "用户", agentMessage: "Codex", commandExecution: "命令记录", mcpToolCall: "工具记录", imageGeneration: "图片记录", unsupported: "未支持的公开记录" };
  return <section className="conversation__main conversation__source-viewer" aria-label="原记录，只读">
    <header className="conversation__header"><div className="conversation__header-title"><strong>{source.title || "未命名会话"} · 原记录，只读</strong></div><button onClick={onClose}>回到工作台会话</button></header>
    <p className="conversation__notice">{source.cwd}。仅显示本页已支持的公开消息与工具记录；图片预览和完整工具覆盖尚未支持。</p>
    {warnings.map((warning) => <p className="conversation__notice" key={warning}>{warning}</p>)}
    <div className="conversation__messages">
      {records.map((record) => <article key={record.id} className={`conversation__timeline-row conversation__timeline-row--${record.type === "userMessage" ? "user" : record.type === "agentMessage" ? "agent" : "event"}`}>
        {record.type === "userMessage" || record.type === "agentMessage" ? <><span className="conversation__item-label">{labels[record.type]}</span><pre className="conversation__source-text">{record.text}</pre></> : <details><summary>{labels[record.type] ?? "公开记录"}{record.timestamp ? ` · ${record.timestamp}` : ""}</summary><pre className="conversation__source-text">{record.text}</pre></details>}
        {record.truncated && <small>这条公开记录已截断，当前未提供完整详情读取。</small>}
      </article>)}
      {loading && <p className="conversation__load-state" role="status">正在读取所选原记录…</p>}
      {error && <p className="conversation__load-state conversation__load-state--error" role="alert">原记录读取失败：{error}<button disabled={loading} onClick={() => void load(cursor ?? undefined)}>重试</button><button onClick={onClose}>返回重选</button></p>}
      {cursor && <button className="conversation__timeline-more" disabled={loading} onClick={() => void load(cursor)}>读取下一页原记录</button>}
    </div>
  </section>;
}
