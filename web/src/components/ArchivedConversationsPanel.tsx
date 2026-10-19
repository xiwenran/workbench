import { useEffect, useRef, useState } from "react";
import type { CodexThread } from "@core/conversation-types.js";
import { conversationApi } from "../lib/conversation-api.js";
import { sessionTitle } from "../lib/conversation-session-state.js";
import { WorkbenchModal } from "./WorkbenchModal.js";

export function ArchivedConversationsPanel({ onOpen }: { onOpen: (threadId: string, cwd: string) => void }) {
  const [visible, setVisible] = useState(false);
  const [records, setRecords] = useState<CodexThread[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [restoring, setRestoring] = useState("");
  const [error, setError] = useState("");
  const mounted = useRef(true);
  const pending = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function load(next?: string) {
    if (pending.current) return;
    pending.current = true; setLoading(true); setError(""); setVisible(true);
    try {
      const result = await conversationApi.list(undefined, next, false, { archived: true });
      if (!mounted.current) return;
      setRecords((current) => next ? [...current, ...result.threads.filter((entry) => !current.some((old) => old.id === entry.id))] : result.threads);
      setCursor(result.nextCursor);
    } catch (cause) { if (mounted.current) setError(`归档记录读取失败：${String(cause)}`); }
    finally { pending.current = false; if (mounted.current) setLoading(false); }
  }
  async function restore(record: CodexThread) {
    if (pending.current || !record.cwd) return;
    pending.current = true; setRestoring(record.id); setError("");
    try {
      await conversationApi.native(record.id, "restore", {});
      if (!mounted.current) return;
      setRecords((current) => current.filter((entry) => entry.id !== record.id));
      onOpen(record.id, record.cwd);
    } catch (cause) { if (mounted.current) setError(`恢复失败：${String(cause)}`); }
    finally { pending.current = false; if (mounted.current) setRestoring(""); }
  }
  return <section className="archived-conversations settings-service-card"><h4>归档记录</h4><p>查看已归档的工作台会话，需要时恢复并继续。</p><button className="ghost-button" disabled={loading || Boolean(restoring)} onClick={() => void load()}>查看归档记录</button>
    {visible && <WorkbenchModal label="归档记录" onClose={() => setVisible(false)}><div className="conversation-data-records">
    <button className="ghost-button" disabled={loading || Boolean(restoring)} onClick={() => void load()}>刷新归档记录</button>
    {loading && <p role="status">正在读取…</p>}
    {error && <p role="alert">{error}</p>}
    {visible && !loading && !error && !records.length && <p role="status">暂无归档会话。</p>}
    {records.map((record) => <article key={record.id}><div><strong>{sessionTitle(record, "", false)}</strong><small title={record.cwd ?? undefined}>{record.cwd?.split(/[\\/]/).filter(Boolean).at(-1) ?? "目录信息不可用"}</small></div><button className="ghost-button" disabled={loading || Boolean(restoring) || !record.cwd} onClick={() => void restore(record)}>{restoring === record.id ? "正在恢复…" : "恢复并打开"}</button></article>)}
    {cursor && <button className="ghost-button" disabled={loading || Boolean(restoring)} onClick={() => void load(cursor)}>读取更多归档会话</button>}
    </div></WorkbenchModal>}
  </section>;
}
