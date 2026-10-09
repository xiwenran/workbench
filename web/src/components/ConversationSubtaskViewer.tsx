import { useEffect, useRef, useState } from "react";
import type { CodexTurn } from "@core/conversation-types.js";
import { conversationApi } from "../lib/conversation-api.js";
import { emptyLiveTimeline, timelineEntries } from "../lib/conversation-timeline.js";
import { verifiedSubtask } from "../lib/conversation-subtasks.js";
import { ConversationTimeline } from "./ConversationTimeline.js";

export function ConversationSubtaskViewer({ childId, parentId, onClose }: { childId: string; parentId: string; onClose: () => void }) {
  const [turns, setTurns] = useState<CodexTurn[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [readAt, setReadAt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [unverified, setUnverified] = useState(false);
  const [failedOlder, setFailedOlder] = useState(false);
  const [revision, setRevision] = useState(0);
  const sequence = useRef(0);
  const abort = useRef<AbortController | null>(null);
  async function read(older = false) {
    const current = ++sequence.current;
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setBusy(true); setError("");
    try {
      const page = await conversationApi.readPage(childId, { cursor: older ? cursor ?? undefined : undefined, signal: controller.signal });
      if (current !== sequence.current || controller.signal.aborted) return;
      if (!verifiedSubtask(page.thread, childId, parentId)) {
        setTurns([]); setCursor(null); setReadAt(""); setUnverified(true); return;
      }
      setUnverified(false);
      setName(typeof page.thread.agentNickname === "string" ? page.thread.agentNickname : "");
      setTurns((previous) => older ? [...page.turns, ...previous.filter((turn) => !page.turns.some((next) => next.id === turn.id))] : page.turns);
      setCursor(page.nextCursor);
      setReadAt(new Date().toLocaleTimeString());
      setRevision(current);
    } catch (cause) {
      if (current === sequence.current && !controller.signal.aborted) { setFailedOlder(older); setError(cause instanceof Error ? cause.message : String(cause)); }
    } finally { if (current === sequence.current) setBusy(false); }
  }
  useEffect(() => {
    setTurns([]); setCursor(null); setReadAt(""); setName(""); setUnverified(false);
    void read();
    return () => { sequence.current++; abort.current?.abort(); };
  }, [childId, parentId]);
  const entries = timelineEntries(turns, emptyLiveTimeline());
  return <aside className="conversation__preview conversation__subtask-viewer" aria-label="只读子任务详情">
    <header><strong>{name || `子任务 ${childId.slice(0, 8)}`}</strong><button type="button" onClick={onClose}>关闭</button></header>
    <p className="conversation__load-state">只读 · 截至本次读取{readAt ? ` ${readAt}` : ""}，状态可能继续变化。</p>
    <button className="conversation__timeline-more" type="button" disabled={busy} onClick={() => void read()}>刷新子任务</button>
    {busy && <p role="status">正在读取子任务…</p>}
    {unverified && <p role="alert">归属待核实，暂不展示子任务正文。</p>}
    {error && <p role="alert">子任务读取失败：{error}<button type="button" onClick={() => void read(failedOlder)}>重试</button></p>}
    {cursor && <button type="button" disabled={busy} onClick={() => void read(true)}>读取更早记录</button>}
    <ConversationTimeline key={`${parentId}:${childId}:${revision}`} entries={entries} onArtifact={() => {}} readOnly mediaThreadId={childId}
      onLoadDetail={async ({ turnId, item }, offset) => {
        if (!item.id || unverified) throw new Error("这条记录没有可读取的详情标识。");
        const current = sequence.current;
        const result = await conversationApi.readItemDetail(childId, turnId, item.id, offset);
        if (current !== sequence.current) throw new Error("子任务视图已切换，请重新读取。");
        return result;
      }} />
  </aside>;
}
