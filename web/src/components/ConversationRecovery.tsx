import { useEffect, useRef, useState } from "react";
import type { RecoveryCandidate } from "@core/conversation-recovery.js";
import { conversationApi, onConversationContinued } from "../lib/conversation-api.js";
import { WorkbenchModal } from "./WorkbenchModal.js";

const stateLabel = { ready: "可续做", running: "仍在运行", review: "需核对" };

export function ConversationRecovery({ onOpen }: { onOpen: (threadId: string, cwd: string) => void }) {
  const [rows, setRows] = useState<RecoveryCandidate[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [results, setResults] = useState<string[]>([]);
  const [check, setCheck] = useState(0);
  const submitting = useRef(false);
  const handledThreads = useRef(new Set<string>());
  const handledIds = useRef(new Set<string>());

  useEffect(() => onConversationContinued(threadId => {
    handledThreads.current.add(threadId);
    setRows(current => current.filter(row => row.threadId !== threadId));
  }), []);
  useEffect(() => { if (!rows.length) setOpen(false); }, [rows.length]);

  useEffect(() => {
    const controller = new AbortController();
    void conversationApi.recoveryCandidates(controller.signal).then(candidates => {
      if (controller.signal.aborted) return;
      const current = candidates.filter(row => !handledThreads.current.has(row.threadId) && !handledIds.current.has(row.id));
      setRows(current);
      setOpen(current.length > 0);
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "会话恢复清单不可用");
    });
    return () => controller.abort();
  }, [check]);

  const resumable = rows.filter(row => row.state !== "running").map(row => row.id);
  const all = resumable.length > 0 && resumable.every(id => selected.includes(id));
  async function resume(ids: string[]) {
    const candidates = rows.filter(row => row.state !== "running" && ids.includes(row.id));
    if (!candidates.length || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setResults([]);
    try {
      for (const row of candidates) {
        try {
          await conversationApi.resumeRecovery(row.id);
          handledIds.current.add(row.id);
          setRows(current => current.filter(entry => entry.id !== row.id));
          setResults(current => [...current, `${row.title}已开始核对进度`]);
        } catch (cause) {
          const reason = cause instanceof Error ? cause.message : "续做结果暂无法确认";
          setRows(current => current.map(entry => entry.id === row.id ? { ...entry, state: "review", reason } : entry));
        }
      }
      setSelected([]);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  async function dismiss(ids: string[]) {
    if (!ids.length || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setResults([]);
    try {
      const { dismissed } = await conversationApi.dismissRecovery(ids);
      for (const id of dismissed) handledIds.current.add(id);
      setRows(current => current.filter(row => !dismissed.includes(row.id)));
      setSelected(current => current.filter(id => !dismissed.includes(id)));
    } catch (cause) {
      setResults([cause instanceof Error ? cause.message : "提醒未确认忽略"]);
    } finally { submitting.current = false; setBusy(false); }
  }

  if (error) return <div className="conversation-recovery__notice">
    <span role="status">无法检查上次会话。{error}</span>
    <button type="button" className="ghost-button" onClick={() => { setError(""); setCheck(current => current + 1); }}>重新检查</button>
  </div>;
  if (!rows.length) return null;
  return <>
    {!open && <div className="conversation-recovery__notice">
      <button type="button" className="ghost-button" onClick={() => setOpen(true)}>查看待恢复会话（{rows.length}）</button>
      <button type="button" className="ghost-button" disabled={busy} onClick={() => void dismiss(rows.map(row => row.id))}>全部忽略</button>
    </div>}
    {open && <WorkbenchModal compact label={rows.length ? `上次有 ${rows.length} 个会话未完成` : "会话恢复结果"} onClose={() => { if (!busy) setOpen(false); }}>
      <div className="conversation-recovery">
        <p>在原会话里核对已保存进度。仍在运行的会话保留原任务；忽略只隐藏本次提醒。</p>
        {resumable.length > 0 && <label><input type="checkbox" checked={all} disabled={busy}
          onChange={event => setSelected(event.target.checked ? resumable : [])} /> 全选待恢复会话</label>}
        <ul>{rows.map(row => <li key={row.id}>
          <div className="conversation-recovery__row">
            {row.state !== "running" && <input type="checkbox" aria-label={`选择 ${row.title}`} checked={selected.includes(row.id)} disabled={busy}
              onChange={event => { const checked = event.target.checked; setSelected(current => checked ? [...current, row.id] : current.filter(id => id !== row.id)); }} />}
            <div>
              <strong>{row.title}</strong>
              <small title={row.cwd}>{row.cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? row.cwd} · {stateLabel[row.state]}</small>
              <small>{row.reason}</small>
            </div>
            <button type="button" className="ghost-button" disabled={busy} onClick={() => { setOpen(false); onOpen(row.threadId, row.cwd); }}>打开会话</button>
            <button type="button" className="ghost-button" aria-label={`忽略 ${row.title}`} disabled={busy} onClick={() => void dismiss([row.id])}>忽略</button>
          </div>
        </li>)}</ul>
        {results.length > 0 && <p role="status">{results.join("，")}</p>}
        <footer className="workbench-modal__actions">
          <button type="button" className="ghost-button" disabled={busy} onClick={() => setOpen(false)}>{rows.length ? "稍后处理" : "完成"}</button>
          <button type="button" className="ghost-button" disabled={busy} onClick={() => void dismiss(rows.map(row => row.id))}>全部忽略</button>
          {selected.length > 0 && !all && <button type="button" className="ghost-button" disabled={busy} onClick={() => void resume(selected)}>
            恢复所选（{selected.length}）
          </button>}
          <button type="button" className="primary-button" disabled={busy || !resumable.length} onClick={() => void resume(resumable)}>
            {busy ? "正在恢复…" : `全部恢复（${resumable.length}）`}
          </button>
        </footer>
      </div>
    </WorkbenchModal>}
  </>;
}
