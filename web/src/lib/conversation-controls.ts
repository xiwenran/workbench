import type { ConversationEvent } from "@core/conversation-types.js";

export type ConversationControls = { provider?: "openai" | "codex" | "agy" | "grok" | "deepseek" | "gemini"; model?: string; effort?: string; mode?: "default" | "plan"; permissionMode?: string; serviceTier?: string; permissions?: string; approvalMode?: import("@core/conversation-permissions.js").ApprovalMode; desktopApprovalMode?: import("@core/conversation-permissions.js").DesktopApprovalMode; summary?: "auto" | "concise" | "detailed" | "none" };
export type Usage = { last: { totalTokens: number; inputTokens?: number; outputTokens?: number; cachedInputTokens?: number }; total?: { totalTokens: number }; modelContextWindow?: number | null };
export type RuntimeState = { threadId: string; turnId: string; busy: boolean; usage: Usage | null; usageError?: string; compaction: "idle" | "requested" | "running" | "completed" | "failed"; compactionTurnId: string; rerouted: { from: string; to: string; reason: string } | null };
export const emptyRuntime = (threadId = ""): RuntimeState => ({ threadId, turnId: "", busy: false, usage: null, compaction: "idle", compactionTurnId: "", rerouted: null });
export function runtimeEvent(state: RuntimeState, event: ConversationEvent): RuntimeState {
  const p = event.params;
  if (p.threadId !== state.threadId) return state;
  const turn = p.turn as { id?: string; status?: string } | undefined;
  const item = p.item as { type?: string } | undefined;
  const id = typeof p.turnId === "string" ? p.turnId : turn?.id ?? "";
  if (event.method === "thread/tokenUsage/updated") {
    const usage = p.tokenUsage as Usage | undefined;
    return usage && typeof usage.last?.totalTokens === "number" ? { ...state, usage, usageError: undefined } : state;
  }
  if (event.method === "model/rerouted" && typeof p.toModel === "string" && (!state.turnId || state.turnId === id)) return {
    ...state, rerouted: { from: String(p.fromModel ?? ""), to: p.toModel, reason: String(p.reason ?? "") }
  };
  if (event.method === "turn/started") return { ...state, turnId: id, busy: true, rerouted: null,
    compactionTurnId: state.compaction === "requested" ? id : state.compactionTurnId };
  if (item?.type === "contextCompaction" && event.method === "item/started" && (!state.turnId || state.turnId === id)) {
    return { ...state, compaction: "running", compactionTurnId: id, busy: true };
  }
  if (item?.type === "contextCompaction" && event.method === "item/completed" && (!state.turnId || state.turnId === id)) {
    return { ...state, compaction: "completed", compactionTurnId: id };
  }
  if (event.method === "turn/completed" && (!state.turnId || state.turnId === id)) return {
    ...state, busy: false, compaction: runtimeCompactionResult(state, id, turn?.status)
  };
  return state;
}

function runtimeCompactionResult(state: RuntimeState, id: string, status?: string): RuntimeState["compaction"] {
  return id && state.compactionTurnId === id && ["requested", "running"].includes(state.compaction)
    ? status === "completed" ? "completed" : "failed" : state.compaction;
}

export function runtimeTerminalTurn(state: RuntimeState, turn: { id: string; status: string }): RuntimeState {
  if (state.turnId !== turn.id && state.compactionTurnId !== turn.id) return state;
  return { ...state, busy: state.turnId && state.turnId !== turn.id ? state.busy : false,
    compaction: runtimeCompactionResult(state, turn.id, turn.status) };
}
export function contextLabel(usage: Usage | null): string {
  if (!usage) return "上下文：尚未取得用量";
  const count = Math.max(0, usage.last.totalTokens);
  const window = usage.modelContextWindow;
  return typeof window === "number" && window > 0
    ? `上下文已用约 ${Math.min(100, Math.round(count / window * 100))}%`
    : "模型容量未知，无法估算上下文占比";
}
