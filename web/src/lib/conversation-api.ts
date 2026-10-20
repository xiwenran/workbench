import type {
  CodexThread, ConversationApprovalInput, ConversationEvent, ConversationListResult,
  ConversationPageResult, ConversationReadResult, ConversationStartInput, ConversationTurnInput,
  NativeSkillsResult, RegisteredSkill, SourceCodexSession, SourceCodexListResult, SourceCodexPageResult, ConversationLink
} from "@core/conversation-types.js";

export type KnowledgePreparationHandoff = {
  requestId: string;
  thread: CodexThread;
  link: ConversationLink;
  intent: string;
};

const base = "/api/conversations";
export type ConversationPreferences = {
  pinnedThreads: Array<{ id: string; title: string; cwd: string }>;
  collapsedCwds: string[];
  hiddenCwds?: string[];
};

async function request<T>(url: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    method,
    signal,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(payload.error ?? `请求失败（${response.status}）`);
  }
  return response.json() as Promise<T>;
}

export interface KnowledgeMaintenanceHandoff { requestId: string; projectId: string; workflow: "publication" | "profile"; preview: import("./knowledge-maintenance-api.js").MaintenancePreview }
export const conversationApi = {
  sources(cursor?: string) {
    return request<SourceCodexListResult>(`${base}/sources${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
  },
  sourcePage(source: SourceCodexSession, cursor?: string, signal?: AbortSignal) {
    const query = new URLSearchParams({ revision: source.revision });
    if (cursor) query.set("cursor", cursor);
    return request<SourceCodexPageResult>(`${base}/sources/${encodeURIComponent(source.sourceKey)}/page?${query}`, "GET", undefined, signal);
  },
  importSource(source: SourceCodexSession, input: { cwd: string; projectId?: string }) {
    return request<{ thread: CodexThread; link: ConversationLink }>(`${base}/sources/${encodeURIComponent(source.sourceKey)}/import`, "POST", { revision: source.revision, ...input });
  },
  preferences() { return request<ConversationPreferences>(`${base}/preferences`); },
  approvalRequirements() { return request<import("@core/conversation-permissions.js").ApprovalRequirements>(`${base}/approval-requirements`); },
  savePreferences(input: ConversationPreferences) { return request<ConversationPreferences>(`${base}/preferences`, "PUT", input); },
  list(cwd?: string, cursor?: string, scan = false, filter: { searchTerm?: string; archived?: boolean } = {}) {
    const query = new URLSearchParams();
    if (cwd) query.set("cwd", cwd);
    if (cursor) query.set("cursor", cursor);
    if (scan) query.set("scan", "1");
    if (filter.searchTerm) query.set("search", filter.searchTerm);
    if (filter.archived !== undefined) query.set("archived", filter.archived ? "1" : "0");
    return request<ConversationListResult>(query.size ? `${base}?${query}` : base);
  },
  start(input: ConversationStartInput) {
    return request<{ thread: CodexThread; link?: ConversationLink }>(base, "POST", input);
  },
  read(id: string) {
    return request<ConversationReadResult>(`${base}/${encodeURIComponent(id)}`);
  },
  readCaptureSuggestion(id: string, input: { turnId: string; itemId: string; expectedTextSha256: string }) {
    return request<{ suggestion: import("@core/conversation-types.js").CaptureRecordSuggestion | null }>(`${base}/${encodeURIComponent(id)}/capture-suggestion?${new URLSearchParams(input)}`);
  },
  readMaintenanceSuggestion(id: string, input: { turnId: string; itemId: string; expectedTextSha256: string }) {
    return request<{ suggestion: { workflow: "publication" | "profile"; preview: import("./knowledge-maintenance-api.js").MaintenancePreview } | null }>(`${base}/${encodeURIComponent(id)}/maintenance-suggestion?${new URLSearchParams(input)}`);
  },
  prepareCapturePlan(id: string, input: { projectId: string; turnId: string; itemId: string; expectedTextSha256: string; recordType: string; title: string; candidatePaths: string[]; planCategory?: string; concepts?: { name: string; reason: string }[] }) {
    return request<import("@core/knowledge-capture-plan.js").CapturePlanPreview>(`${base}/${encodeURIComponent(id)}/capture-plan`, "POST", input);
  },
  cancelCapturePlan(id: string, planId: string) { return request<{ cancelled: true }>(`${base}/${encodeURIComponent(id)}/capture-plan/cancel`, "POST", { planId }); },
  saveCaptureDraft(id: string, input: { projectId: string; turnId: string; itemId: string; expectedTextSha256: string; confirmed: true; planId?: string }) {
    return request<import("../components/KnowledgeSavePanel.js").KnowledgeSaveHandoff>(`${base}/${encodeURIComponent(id)}/capture-draft`, "POST", input);
  },
  usage(id: string, signal?: AbortSignal) {
    return request<import("@core/conversation-usage.js").ConversationUsageSnapshot>(`${base}/${encodeURIComponent(id)}/usage`, "GET", undefined, signal);
  },
  syncAudit(id: string, signal?: AbortSignal) {
    return request<import("@core/echo-sync-audit.js").EchoSyncAudit | null>(`${base}/${encodeURIComponent(id)}/sync-audit`, "GET", undefined, signal);
  },
  readPage(id: string, options: { cursor?: string; signal?: AbortSignal } = {}) {
    const url = `${base}/${encodeURIComponent(id)}/page${options.cursor ? `?cursor=${encodeURIComponent(options.cursor)}` : ""}`;
    return request<ConversationPageResult>(url, "GET", undefined, options.signal);
  },
  readItemDetail(id: string, turnId: string, itemId: string, offset = 0) {
    const url = `${base}/${encodeURIComponent(id)}/turns/${encodeURIComponent(turnId)}/items/${encodeURIComponent(itemId)}?offset=${offset}`;
    return request<{ text: string; nextOffset: number | null; detailMode: "fullThreadRead" }>(url);
  },
  send(id: string, input: ConversationTurnInput) {
    return request<{ turnId: string; execution?: { model: string; effort: string } }>(`${base}/${encodeURIComponent(id)}/turns`, "POST", input);
  },
  steer(id: string, input: ConversationTurnInput & { expectedTurnId: string }) {
    return request<{ turnId: string }>(`${base}/${encodeURIComponent(id)}/steer`, "POST", input);
  },
  compact(id: string) { return request<{ ok: true }>(`${base}/${encodeURIComponent(id)}/compact`, "POST"); },
  realtime(id: string, action: "start" | "stop", sdp?: string) { return request(`${base}/${encodeURIComponent(id)}/realtime/${action}`, "POST", { sdp }); },
  native(id: string, action: string, input: Record<string, unknown> = {}) {
    return request<Record<string, unknown>>(`${base}/${encodeURIComponent(id)}/native/${encodeURIComponent(action)}`, "POST", input);
  },
  modes() { return request<{ data: Array<{ name: string; mode?: "default" | "plan" | null }> }>(`${base}/modes`); },
  nativeCapabilities() { return request<{ actions: import("@core/conversation-native-actions.js").NativeAction[] }>(`${base}/native-capabilities`); },
  clientState() { return request<Record<string, { draft: string; controls?: import("./conversation-controls.js").ConversationControls; attachments?: Array<{ path: string; name: string; type: "localImage" | "mention" }> }>>(`${base}/client-state`); },
  saveClientState(key: string, value: { draft: string; controls?: import("./conversation-controls.js").ConversationControls; attachments?: Array<{ path: string; name: string; type: "localImage" | "mention" }> }) { return request(`${base}/client-state`, "PUT", { key, value }); },
  queue(id: string, expectedTurnId: string, input: ConversationTurnInput) { return request(`${base}/${encodeURIComponent(id)}/queue`, "POST", { expectedTurnId, input }); },
  queued(id: string) { return request<{ queued: { expectedTurnId: string; input: ConversationTurnInput } | null }>(`${base}/${encodeURIComponent(id)}/queue`); },
  cancelQueue(id: string) { return request(`${base}/${encodeURIComponent(id)}/queue`, "DELETE"); },
  review(id: string, target: Record<string, unknown>) { return request<{ turn: { id: string }; reviewThreadId: string }>(`${base}/${encodeURIComponent(id)}/review`, "POST", target); },
  interrupt(id: string, expectedTurnId?: string) {
    return request<{ ok: true }>(`${base}/${encodeURIComponent(id)}/interrupt`, "POST", expectedTurnId ? { expectedTurnId } : undefined);
  },
  skills(cwd: string, forceReload = false, threadId?: string) {
    return request<NativeSkillsResult>(
      `${base}/skills?cwd=${encodeURIComponent(cwd)}${forceReload ? "&forceReload=1" : ""}${threadId ? `&threadId=${encodeURIComponent(threadId)}` : ""}`
    );
  },
  skillRegistrations() { return request<{ registrations: RegisteredSkill[] }>(`${base}/skill-registrations`); },
  setSkillEnabled(input: { cwd: string; path: string; enabled: boolean }) { return request<NativeSkillsResult>(`${base}/skills/config`, "POST", input); },
  registerSkill(input: RegisteredSkill) { return request<{ registrations: RegisteredSkill[] }>(`${base}/skill-registrations`, "POST", input); },
  removeSkillRegistration(path: string) { return request<{ registrations: RegisteredSkill[] }>(`${base}/skill-registrations`, "DELETE", { path }); },
  approve(id: string, requestId: string, input: ConversationApprovalInput) {
    return request<{ ok: true }>(
      `${base}/${encodeURIComponent(id)}/approvals/${encodeURIComponent(requestId)}`, "POST", input
    );
  },
  events(id: string, onEvent: (event: ConversationEvent) => void, onError: () => void, after?: string) {
    const source = new EventSource(`${base}/${encodeURIComponent(id)}/events${after ? `?after=${encodeURIComponent(after)}` : ""}`);
    const receive = (message: MessageEvent) => {
      try { onEvent(JSON.parse(message.data) as ConversationEvent); } catch { /* malformed event */ }
    };
    source.onmessage = receive;
    source.addEventListener("gap", receive as EventListener);
    source.onerror = onError;
    return () => source.close();
  }
};
