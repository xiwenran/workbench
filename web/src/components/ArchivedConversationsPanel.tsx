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
  const [picked, setPicked] = useState<string[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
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
  async function deletePicked() {
    if (pending.current || !picked.length) return;
    pending.current = true; setDeleting(true); setError("");
    const failed: string[] = [], done: string[] = [];
    for (const id of picked) {
      try { await conversationApi.native(id, "delete", {}); done.push(id); }
      catch { failed.push(id); }
    }
    pending.current = false;
    if (!mounted.current) return;
    setRecords((current) => current.filter((entry) => !done.includes(entry.id)));
    setPicked(failed);
    setConfirmDelete(false); setDeleting(false);
    if (failed.length) setError(`已删除 ${done.length} 条（记录已备份到废纸篓），${failed.length} 条删除失败，仍保留在列表中，可再试一次。`);
  }
  const togglePicked = (id: string) => setPicked((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id]);
  const pickedRecords = records.filter((record) => picked.includes(record.id));
  return <section className="archived-conversations settings-service-card"><h4>归档记录</h4><p>查看已归档的工作台会话，需要时恢复并继续。</p><button className="ghost-button" disabled={loading || Boolean(restoring)} onClick={() => void load()}>查看归档记录</button>
    {visible && <div className="conversation-data-records archived-conversations__inline" aria-label="归档记录列表"><button className="ghost-button archived-conversations__collapse" type="button" onClick={() => setVisible(false)}>收起</button>
    <button className="ghost-button" disabled={loading || Boolean(restoring)} onClick={() => void load()}>刷新归档记录</button>
    {loading && <p role="status">正在读取…</p>}
    {error && <p role="alert">{error}</p>}
    {visible && !loading && !error && !records.length && <p role="status">暂无归档会话。</p>}
    {records.length > 0 && <div className="archived-conversations__bar"><label className="archived-conversations__all"><input type="checkbox" checked={picked.length === records.length} onChange={() => setPicked(picked.length === records.length ? [] : records.map((record) => record.id))} /><span>全选（已选 {picked.length} 条）</span></label><button className="ghost-button sc__danger" disabled={!picked.length || deleting || Boolean(restoring)} onClick={() => setConfirmDelete(true)}>彻底删除所选</button></div>}
    <div className="archived-conversations__list">
    {records.map((record) => <article key={record.id}><input type="checkbox" aria-label={`选择 ${sessionTitle(record, "", false)}`} checked={picked.includes(record.id)} onChange={() => togglePicked(record.id)} /><div><strong>{sessionTitle(record, "", false)}</strong><small title={record.cwd ?? undefined}>{record.cwd?.split(/[\\/]/).filter(Boolean).at(-1) ?? "目录信息不可用"}</small></div><button className="ghost-button" disabled={loading || Boolean(restoring) || !record.cwd} onClick={() => void restore(record)}>{restoring === record.id ? "正在恢复…" : "恢复并打开"}</button></article>)}
    </div>
    {cursor && <button className="ghost-button" disabled={loading || Boolean(restoring)} onClick={() => void load(cursor)}>读取更多归档会话</button>}
    </div>}
    {confirmDelete && <WorkbenchModal compact label="确认永久删除归档会话" onClose={() => { if (!deleting) setConfirmDelete(false); }}>
      <p>将删除下面 {pickedRecords.length} 条归档会话及其原生子线程。<strong>删除前会先把每条会话的记录文件复制一份到废纸篓</strong>，需要时可手动放回；备份失败的那一条不会被删除。只会删除你勾选的这些记录。</p>
      <ul className="archived-conversations__titles">{pickedRecords.map((record) => <li key={record.id}>{sessionTitle(record, "", false)}</li>)}</ul>
      <div className="archived-conversations__actions"><button className="ghost-button" disabled={deleting} onClick={() => setConfirmDelete(false)}>取消</button><button className="primary-button sc__danger" disabled={deleting} onClick={() => void deletePicked()}>{deleting ? "正在删除…" : `删除 ${pickedRecords.length} 条`}</button></div>
    </WorkbenchModal>}
  </section>;
}
