import { useCallback, useEffect, useRef, useState } from "react";
import type { CodexThread, CodexTurn, ConversationEvent, ConversationTurnInput } from "@core/conversation-types.js";
import { conversationUserDisplayText, emptyLiveTimeline, timelineEntries, timelineItemText, type LiveTimeline, type TimelineEntry } from "./conversation-timeline.js";

export type PendingTurn = { threadId: string; text: string; attachments?: ConversationTurnInput["attachments"]; productTemplateNames?: string[]; turnId?: string };
export type SessionState = { threadId: string; activeTurn: PendingTurn | null; status: string; stopPending: boolean; turnStatuses: Record<string, { status: string; message?: string }>; failure: string };
export const emptySession = (threadId = ""): SessionState => ({ threadId, activeTurn: null, status: "", stopPending: false, turnStatuses: {}, failure: "" });
const terminal = new Set(["completed", "failed", "interrupted", "cancelled"]);
export const turnIsTerminal = (turn: CodexTurn) => terminal.has(turn.status);
export type SessionAction =
  | { type: "select"; threadId: string }
  | { type: "begin"; pending: PendingTurn }
  | { type: "started"; threadId: string; pending: PendingTurn; turnId: string }
  | { type: "sendFailed"; threadId: string; pending: PendingTurn }
  | { type: "read"; threadId: string; turns: CodexTurn[] }
  | { type: "event"; threadId: string; event: ConversationEvent }
  | { type: "stop" | "stopFailed" | "stopAccepted" | "disconnected" | "dismissFailure"; threadId: string };

function readTurnErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return "";
}

export function sessionReducer(state: SessionState, action: SessionAction): SessionState {
  if (action.type === "select") return action.threadId === state.threadId ? state : emptySession(action.threadId);
  if (action.type === "begin") return { ...emptySession(action.pending.threadId), activeTurn: action.pending, status: "发送中" };
  if (action.threadId !== state.threadId) return state;
  switch (action.type) {
    case "started": {
      if (state.activeTurn !== action.pending) return state;
      const confirmed = state.turnStatuses[action.turnId];
      return confirmed && terminal.has(confirmed.status)
        ? { ...emptySession(state.threadId), failure: confirmed.status === "failed" ? confirmed.message ?? "" : "" }
        : { ...state, activeTurn: { ...action.pending, turnId: action.turnId }, status: "正在处理" };
    }
    case "sendFailed": return state.activeTurn === action.pending ? emptySession(state.threadId) : state;
    case "read": {
      const turn = state.activeTurn ? action.turns.find((entry) => entry.id === state.activeTurn?.turnId) : action.turns.at(-1);
      const message = readTurnErrorMessage(turn?.error);
      return turn && turnIsTerminal(turn) ? { ...emptySession(state.threadId), failure: turn.status === "failed" ? message : "" } : {
        ...state, turnStatuses: Object.fromEntries(action.turns.map((entry) => {
          const message = readTurnErrorMessage(entry.error);
          return [entry.id, { status: entry.status, ...(message ? { message } : {}) }];
        }))
      };
    }
    case "event":
      if (state.activeTurn && !state.activeTurn.turnId) return state;
      if (state.activeTurn?.turnId) {
        const id = action.event.params.turnId ?? (action.event.params.turn as { id?: unknown } | undefined)?.id;
        if (typeof id === "string" && id !== state.activeTurn.turnId) return state;
      }
      if (action.event.method === "turn/started") return { ...state, status: "正在处理" };
      if (action.event.method === "turn/error") {
        const errorObj = action.event.params.error ?? (action.event.params.turn as { error?: unknown } | undefined)?.error ?? action.event.params.message;
        const message = readTurnErrorMessage(errorObj) || "执行失败，请检查本机 CLI 状态。";
        return { ...emptySession(state.threadId), failure: message };
      }
      if (action.event.method === "turn/completed") {
        const turn = action.event.params.turn as { status?: unknown; error?: unknown } | undefined;
        if (turn?.status === "failed") {
          const message = readTurnErrorMessage(turn.error) || "本轮执行失败。";
          return { ...emptySession(state.threadId), failure: message };
        }
        return { ...state, status: "正在同步本轮结果" };
      }
      return state;
    case "stop": return { ...state, stopPending: true };
    case "stopFailed": return { ...state, stopPending: false };
    case "stopAccepted": return state.stopPending ? { ...state, status: "正在停止…" } : state;
    case "disconnected": return { ...state, status: "连接中断，正在重连…" };
    case "dismissFailure": return { ...state, failure: "" };
  }
}

export function useConversationSession() {
  const [state, setState] = useState(emptySession);
  const ref = useRef(state);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const dispatch = useCallback((action: SessionAction) => {
    if (!mounted.current) return;
    ref.current = sessionReducer(ref.current, action);
    setState(ref.current);
  }, []);
  return { state, ref, dispatch };
}

/** UI projection only: never writes synthetic placeholders into native turns. */
export function sessionMessages(threadId: string, turns: CodexTurn[], live: LiveTimeline, pending: PendingTurn | null, snapshotCursor = -1, snapshotEpoch = ""): TimelineEntry[] {
  const stored = timelineEntries(turns, emptyLiveTimeline());
  const identity = (entry: TimelineEntry) => `${entry.turnId}:${entry.item.id ?? (entry.item.type === "turnPlan"
    ? `${entry.turnId}:turn/plan/updated` : entry.item.type === "turnDiff" ? `${entry.turnId}:turn/diff/updated` : entry.key)}`;
  const streamed = timelineEntries([], live, pending?.turnId ?? "live");
  const latest = new Map(streamed.map((entry) => [identity(entry), entry]));
  const ids = new Set(stored.map(identity));
  const replayKind = (entry: TimelineEntry) => entry.item.type === "contextCompaction" ? "compact"
    : entry.item.type === "agentMessage" && entry.item.phase === "commentary" ? "commentary" : "";
  const replayed = new Map<string, TimelineEntry[]>();
  for (const entry of stored) {
    const kind = replayKind(entry);
    if (!kind) continue;
    const key = JSON.stringify([entry.turnId, kind]);
    const matches = replayed.get(key) ?? [];
    matches.push(entry);
    replayed.set(key, matches);
  }
  const aliases = new Set<string>();
  for (const entry of streamed) {
    const id = identity(entry);
    const sequence = Number((entry.item.type === "contextCompaction" ? entry.item.uiFirstEventSequence : entry.item.uiEventSequence) ?? -1);
    const index = entry.item.timelineReplayIndex;
    const kind = replayKind(entry);
    if (ids.has(id) || !snapshotEpoch || live.epoch !== snapshotEpoch || sequence < 0 || sequence > snapshotCursor
      || !kind || typeof index !== "number" || !Number.isInteger(index) || index < 0) continue;
    const matched = replayed.get(JSON.stringify([entry.turnId, kind]))?.[index];
    if (!matched || !/^item-\d+$/.test(matched.item.id ?? "") || latest.has(identity(matched))
      || kind === "commentary" && timelineItemText(matched.item).trim() !== timelineItemText(entry.item).trim()) continue;
    latest.set(identity(matched), entry);
    aliases.add(id);
  }
  // Native history can assign new item IDs when rebuilding a finished turn from its rollout.
  const finishedKinds = new Map(turns.filter(turnIsTerminal).map(turn =>
    [turn.id, new Set((turn.items ?? []).map(item => item.type))]));
  const projection = stored.map((entry) => {
    const update = latest.get(identity(entry));
    const finishedCompaction = entry.item.type === "contextCompaction"
      && update?.item.status === "completed" && entry.item.status === "inProgress";
    return entry.turnStatus === "inProgress" && update && (finishedCompaction || Number(update.item.uiEventSequence ?? -1) > snapshotCursor)
      ? { ...entry, item: { ...entry.item, ...update.item, id: entry.item.id }, live: true } : entry;
  });
  const messages = [...projection, ...streamed.filter((entry) =>
    !ids.has(identity(entry)) && !aliases.has(identity(entry)) && !finishedKinds.get(entry.turnId)?.has(entry.item.type)
  ).map((entry) => ({ ...entry, key: identity(entry) }))];
  if (pending?.threadId === threadId) {
    const confirmed = pending.turnId && messages.find(entry => entry.turnId === pending.turnId && entry.item.type === "userMessage");
    if (confirmed) {
      if (pending.productTemplateNames?.length && !confirmed.item.productTemplateNames) {
        messages[messages.indexOf(confirmed)] = { ...confirmed, item: { ...confirmed.item, productTemplateNames: pending.productTemplateNames } };
      }
    } else {
      messages.push({ key: `ui-optimistic:${threadId}`, turnId: pending.turnId ?? "ui-pending", live: true,
        item: { type: "userMessage", text: pending.text, content: pending.attachments, productTemplateNames: pending.productTemplateNames, optimistic: true } });
    }
  }
  return messages;
}

export function sessionTitle(thread: { id?: string; name?: string | null; preview?: string | null }, intent = "", short = true): string {
  if (typeof thread.name === "string" && thread.name.trim()) return thread.name;
  const raw = typeof thread.preview === "string" && thread.preview.trim() ? conversationUserDisplayText(thread.preview) : intent.trim() || "新会话";
  if (!short) return raw;
  const characters = Array.from(raw.trim().split(/\r?\n/, 1)[0]);
  return characters.length > 28 ? `${characters.slice(0, 28).join("")}…` : characters.join("");
}

function recencyMilliseconds(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === "string") return Date.parse(value) || 0;
  return 0;
}

export function sortSessionThreads(threads: CodexThread[], sent: Readonly<Record<string, number>> = {}): CodexThread[] {
  const recency = (thread: CodexThread) => Math.max(sent[thread.id] ?? 0,
    recencyMilliseconds(thread.recencyAt ?? thread.updatedAt ?? thread.createdAt));
  return threads.toSorted((left, right) => recency(right) - recency(left));
}

export function mergeThreadMetadata(previous: CodexThread | undefined, next: CodexThread): CodexThread {
  const hasActivity = previous?.recencyAt != null || next.recencyAt != null;
  const previousRecency = hasActivity ? previous?.recencyAt : previous?.updatedAt;
  const nextRecency = hasActivity ? next.recencyAt : next.updatedAt;
  return { ...previous, ...next,
    recencyAt: recencyMilliseconds(previousRecency) > recencyMilliseconds(nextRecency) ? previousRecency : nextRecency,
    name: typeof next.name === "string" && next.name.trim() ? next.name : previous?.name,
    preview: typeof next.preview === "string" && next.preview.trim() ? next.preview : previous?.preview };
}

export function sessionThreads(sources: CodexThread[], threadId: string, messages: TimelineEntry[]): CodexThread[] {
  const known = new Map<string, CodexThread>();
  for (const thread of sources) known.set(thread.id, mergeThreadMetadata(thread, known.get(thread.id) ?? thread));
  const user = messages.find((entry) => entry.item.type === "userMessage");
  const intent = user ? timelineItemText(user.item).trim() : "";
  return [...known.values()].map((thread) => thread.id === threadId && !(typeof thread.preview === "string" && thread.preview.trim()) && intent
    ? { ...thread, preview: intent } : thread);
}
