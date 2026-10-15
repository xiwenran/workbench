import type { ConversationEvent } from "@core/conversation-types.js";

export type ConversationControls = { provider?: import("@core/ai-provider-types.js").AiProviderId; model?: string; effort?: string; mode?: "default" | "plan"; serviceTier?: string; permissions?: string; approvalMode?: import("@core/conversation-permissions.js").ApprovalMode; summary?: "auto" | "concise" | "detailed" | "none" };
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
  if (event.method === "turn/started") return { ...state, turnId: id, busy: true, rerouted: null };
  if (item?.type === "contextCompaction" && event.method === "item/started") return { ...state, compaction: "running", compactionTurnId: id, busy: true };
  if (item?.type === "contextCompaction" && event.method === "item/completed") return { ...state, compaction: "running", compactionTurnId: id };
  if (event.method === "turn/completed" && (!state.turnId || state.turnId === id)) return {
    ...state, busy: false, compaction: state.compactionTurnId === id || state.compaction === "requested"
      ? turn?.status === "completed" ? "completed" : "failed" : state.compaction
  };
  return state;
}
export function contextLabel(usage: Usage | null): string {
  if (!usage) return "上下文：尚未取得用量";
  const count = Math.max(0, usage.last.totalTokens);
  const window = usage.modelContextWindow;
  return typeof window === "number" && window > 0
    ? `上下文估计 ${Math.min(100, Math.round(count / window * 100))}% · ${count.toLocaleString()} / ${window.toLocaleString()}`
    : `最近回合 ${count.toLocaleString()} tokens · 窗口大小未知`;
}
