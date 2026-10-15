import { useEffect, useRef, useState } from "react";
import type { CodexTurn } from "@core/conversation-types.js";
import { conversationApi } from "../lib/conversation-api.js";
import { applyTimelineEvent, emptyLiveTimeline, retainLiveChecks, timelineEntries } from "../lib/conversation-timeline.js";
import { verifiedSubtask } from "../lib/conversation-subtasks.js";
import { ConversationTimeline } from "./ConversationTimeline.js";

export function ConversationSubtaskViewer({ childId, parentId, parentCwd, onOpen, onClose, width = 400, maxWidth = 720, onResize }: { childId: string; parentId: string; parentCwd?: string; onOpen?: (id: string) => void; onClose: () => void; width?: number; maxWidth?: number; onResize?: (width: number) => void }) {
  const drag = useRef<{ node: HTMLElement; pointerId: number; start: number; width: number } | null>(null);
  const resize = (next: number) => onResize?.(Math.max(320, Math.min(maxWidth, next)));
  useEffect(() => () => { const current = drag.current; if (current?.node.hasPointerCapture?.(current.pointerId)) current.node.releasePointerCapture(current.pointerId); drag.current = null; }, []);
  const [turns, setTurns] = useState<CodexTurn[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [readAt, setReadAt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [unverified, setUnverified] = useState(false);
  const [failedOlder, setFailedOlder] = useState(false);
  const [revision, setRevision] = useState(0);
  const [live, setLive] = useState(emptyLiveTimeline);
  const [connected, setConnected] = useState(false);
  const [canOpen, setCanOpen] = useState(false);
  const generation = useRef(0);
  const closeEvents = useRef<(() => void) | null>(null);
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
        closeEvents.current?.(); closeEvents.current = null;
        setConnected(false); setCanOpen(false); setLive(emptyLiveTimeline());
        setTurns([]); setCursor(null); setReadAt(""); setUnverified(true); return;
      }
      setUnverified(false);
      setName(page.link?.hostTask?.name ?? (typeof page.thread.agentNickname === "string" ? page.thread.agentNickname : ""));
      setTurns((previous) => older ? [...page.turns, ...previous.filter((turn) => !page.turns.some((next) => next.id === turn.id))] : page.turns);
      setCursor(page.nextCursor);
      setReadAt(new Date().toLocaleTimeString());
      setRevision(current);
      setCanOpen(Boolean(!page.link?.hostTask && onOpen && parentCwd && page.thread.cwd === parentCwd));
      if (!older) {
        closeEvents.current?.();
        setLive((state) => state.epoch === page.eventEpoch && state.lastSequence > page.eventCursor
          ? state : retainLiveChecks(state, page.eventEpoch, page.eventCursor));
        const view = generation.current;
        setConnected(true);
        closeEvents.current = conversationApi.events(childId, (event) => {
          if (view !== generation.current || event.params.threadId !== childId) return;
          if (event.method === "conversation/eventsGap" || event.method === "history/gap") { void read(); return; }
          setLive((state) => applyTimelineEvent(state, event));
          if (event.method === "turn/completed") void read();
        }, () => {
          if (view !== generation.current) return;
          setConnected(false); setError("实时连接中断，可刷新子任务重新读取。"); setFailedOlder(false);
        }, `${page.eventEpoch}:${page.eventCursor}`);
      }
    } catch (cause) {
      if (current === sequence.current && !controller.signal.aborted) { setFailedOlder(older); setError(cause instanceof Error ? cause.message : String(cause)); }
    } finally { if (current === sequence.current) setBusy(false); }
  }
  useEffect(() => {
    ++generation.current;
    setTurns([]); setCursor(null); setReadAt(""); setName(""); setUnverified(false); setCanOpen(false); setLive(emptyLiveTimeline());
    void read();
    return () => { ++generation.current; sequence.current++; abort.current?.abort(); closeEvents.current?.(); closeEvents.current = null; };
  }, [childId, parentId]);
  const entries = timelineEntries(turns, live);
  return <aside className="conversation__preview conversation__subtask-viewer" aria-label="只读子任务详情">
    {onResize && <div className="conversation__panel-resize" role="separator" tabIndex={0} aria-label="调整子任务详情宽度" aria-orientation="vertical" aria-valuemin={320} aria-valuemax={maxWidth} aria-valuenow={Math.round(width)}
      onPointerDown={event => { if (event.button !== 0) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); drag.current = { node: event.currentTarget, pointerId: event.pointerId, start: event.clientX, width }; }}
      onPointerMove={event => { const current = drag.current; if (current?.pointerId === event.pointerId) resize(current.width + current.start - event.clientX); }}
      onPointerUp={event => { if (drag.current?.pointerId === event.pointerId) { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); drag.current = null; } }}
      onLostPointerCapture={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }}
      onKeyDown={event => { if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) { event.preventDefault(); resize(event.key === "Home" ? 320 : event.key === "End" ? maxWidth : width + (event.key === "ArrowLeft" ? 20 : -20)); } }} />}
    <header><strong>{name || `子任务 ${childId.slice(0, 8)}`}</strong><button type="button" onClick={onClose}>关闭</button></header>
    <p className="conversation__load-state">只读 · 截至本次读取{readAt ? ` ${readAt}` : ""}，{connected ? "实时更新已连接。" : "状态可能继续变化。"}</p>
    <button className="conversation__timeline-more" type="button" disabled={busy} onClick={() => void read()}>刷新子任务</button>
    {canOpen && <button type="button" disabled={busy || unverified} onClick={() => onOpen?.(childId)}>打开此会话</button>}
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
