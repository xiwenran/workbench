import type { AuxJob, AuxStatus, AuxWorker } from "@core/aux-worker-types.js";
import type { ConversationService } from "@core/conversation-service.js";
import type { RecoveryCandidate } from "@core/conversation-recovery.js";
import { getNativeBridge } from "./native-bridge.js";
import { isTauriRuntime, setActiveTauriThread } from "./tauri-bridge.js";
import type { nativeProductTurn, ProductAttachment } from "./xiaohongshu-product-api.js";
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

export type ConversationPublishingImportPreview = import('@core/zhifa-integration-types.js').ZhifaImportPreview & { jobId?: string };

const base = "/api/conversations";
export const OPEN_LINKED_CONVERSATION = "workbench:open-linked-conversation";
type NativeProductTurn = ReturnType<typeof nativeProductTurn>;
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
    const payload = await response.json().catch(() => ({})) as { error?: string; code?: string };
    throw Object.assign(new Error(payload.error ?? `请求失败（${response.status}）`), { status: response.status, code: payload.code });
  }
  return response.json() as Promise<T>;
}

export interface KnowledgeMaintenanceHandoff { requestId: string; projectId: string; workflow: "publication" | "profile"; preview: import("./knowledge-maintenance-api.js").MaintenancePreview }
const continuedListeners = new Set<(threadId: string) => void>();
export function onConversationContinued(listener: (threadId: string) => void) {
  continuedListeners.add(listener);
  return () => { continuedListeners.delete(listener); };
}
function continued(threadId: string, turnId: unknown) {
  if (typeof turnId === "string" && turnId) for (const listener of continuedListeners) listener(threadId);
}
const legacyPolicyByThread = new Map<string, string>();
const pendingClientStateSaves = new Map<string, Promise<unknown>>();

function recordLegacyPolicy(id: string, payload: unknown): void {
  const key = (payload as { legacySendPolicy?: { key?: unknown } } | null)?.legacySendPolicy?.key;
  if (typeof key === "string" && /^[a-f0-9]{64}$/i.test(key)) {
    legacyPolicyByThread.set(id, key);
  } else {
    legacyPolicyByThread.delete(id);
  }
}

function trackClientStateSave<T>(key: string, save: () => Promise<T>): Promise<T> {
  const previous = pendingClientStateSaves.get(key);
  const tracked = (previous ? previous.catch(() => undefined).then(save) : save()).finally(() => {
    if (pendingClientStateSaves.get(key) === tracked) pendingClientStateSaves.delete(key);
  });
  pendingClientStateSaves.set(key, tracked);
  return tracked;
}

async function refreshLegacyPolicy(id: string): Promise<string | undefined> {
  const pending = pendingClientStateSaves.get(id);
  if (pending) await pending.catch(() => undefined);
  const data = await request<ConversationReadResult>(`${base}/${encodeURIComponent(id)}?recent=1`);
  recordLegacyPolicy(id, data);
  return legacyPolicyByThread.get(id);
}

function isLegacyPolicyChangedError(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const { status, code, message } = cause as { status?: unknown; code?: unknown; message?: unknown };
  if (code === "legacyPolicyChanged") return true;
  return status === 409 && typeof message === "string" && message.includes("旧会话权限选择已变化");
}

type DesktopStartInput = ConversationStartInput & { access?: "read-only" | "workspace"; approvalMode?: "request" | "auto" };
function toTauriStartInput(input: DesktopStartInput): Record<string, unknown> {
  const result: Record<string, unknown> = { cwd: input.cwd };
  if (input.projectId) result.projectId = input.projectId;
  if (input.access) result.access = input.access;
  if (input.approvalMode) result.approvalMode = input.approvalMode;
  if (input.provider) result.provider = input.provider;
  return result;
}

function toTauriTurnInput(
  input: ConversationTurnInput,
  options: { submissionId?: string; expectedTurnId?: string; steering?: boolean; legacyPolicy?: string } = {}
): Record<string, unknown> {
  const source = input.composerSource;
  const direct = source?.text === input.text && source.userRanges.length === 1 && source.userRanges[0]?.start === 0 && source.userRanges[0]?.end === input.text.length;
  const rawFiles = [
    ...(input.attachments ?? []),
    ...(input.skillPaths ?? []).map((skill) => ({ ...skill, type: "skill" as const }))
  ];
  const attachments = [...new Map(rawFiles.map((file) => [`${file.type}:${file.path}`, file])).values()];
  if (options.legacyPolicy) {
    return {
      text: input.text,
      ...(direct ? { composerText: input.text } : {}),
      ...(options.submissionId ? { submissionId: options.submissionId } : {}),
      ...(attachments.length ? { attachments } : {}),
      workingMode: input.mode ?? "default",
      ...(input.researchJobId ? { researchJobId: input.researchJobId } : {}),
      ...(input.desktopApprovalMode ? { approvalPreset: input.desktopApprovalMode } : {}),
      legacyPolicy: options.legacyPolicy
    };
  }
  return {
    text: input.text,
    ...(direct ? { composerText: input.text } : {}),
    ...(options.submissionId ? { submissionId: options.submissionId } : {}),
    ...(options.expectedTurnId ? { expectedTurnId: options.expectedTurnId } : {}),
    ...(!options.steering && input.model && input.effort ? { execution: { model: input.model, effort: input.effort } } : {}),
    ...(!options.steering && input.mode ? { workingMode: input.mode } : {}),
    ...(!options.steering && input.researchJobId ? { researchJobId: input.researchJobId } : {}),
    ...(!options.steering && input.desktopApprovalMode ? { approvalPreset: input.desktopApprovalMode } : {}),
    ...(attachments.length ? { attachments } : {})
  };
}

async function sendTurn(id: string, buildPayload: (legacyPolicy?: string) => object) {
  const tauri = isTauriRuntime();
  const dispatch = (legacyPolicy?: string) =>
    request<{ turnId: string; execution?: { model: string; effort: string }; warning?: string }>(`${base}/${encodeURIComponent(id)}/turns`, "POST", buildPayload(legacyPolicy));
  let legacyPolicy = tauri && legacyPolicyByThread.has(id)
    ? await refreshLegacyPolicy(id).catch(() => legacyPolicyByThread.get(id))
    : undefined;
  let result: Awaited<ReturnType<typeof dispatch>>;
  try {
    result = await dispatch(legacyPolicy);
  } catch (cause) {
    if (!tauri || !isLegacyPolicyChangedError(cause)) throw cause;
    legacyPolicy = await refreshLegacyPolicy(id);
    result = await dispatch(legacyPolicy);
  }
  continued(id, result.turnId);
  return result;
}

export const conversationApi = {
  publishingImportPreview: (id: string, signal?: AbortSignal) => request<ConversationPublishingImportPreview | null>(`${base}/${encodeURIComponent(id)}/publishing-preview`, 'GET', undefined, signal),
  confirmPublishingImport: (id: string, previewId: string) => request<{ jobId: string }>(`${base}/${encodeURIComponent(id)}/publishing-preview/confirm`, 'POST', { previewId, confirmed: true }),
  recoveryCandidates: (signal?: AbortSignal) => request<RecoveryCandidate[]>(`${base}/recovery`, "GET", undefined, signal),
  resumeRecovery: (id: string) => request<{ turnId: string }>(`${base}/recovery/${encodeURIComponent(id)}`, "POST", { confirmed: true }),
  dismissRecovery: (ids: string[]) => request<{ dismissed: string[] }>(`${base}/recovery/dismiss`, "POST", { ids, confirmed: true }),
  auxWorkerStatus: () => isTauriRuntime() ? Promise.resolve([] as AuxStatus[]) : request<AuxStatus[]>(`${base}/aux-workers/status`),
  connectAuxWorker: (worker: AuxWorker, executorPath: string) => request<AuxStatus[]>(`${base}/aux-workers/connection`, "PUT", {worker, executorPath}),
  prepareAuxWorker: (id: string, input: {turnId: string}) => request<AuxJob>(`${base}/${encodeURIComponent(id)}/aux-workers/prepare`, "POST", input),
  auxWorkerJobs: (id: string, turnId = "") => isTauriRuntime() ? Promise.resolve({ jobs: [] as AuxJob[], request: null as { turnId: string } | null }) : request<{jobs: AuxJob[]; request: {turnId: string} | null}>(`${base}/${encodeURIComponent(id)}/aux-workers?turnId=${encodeURIComponent(turnId)}`),
  confirmAuxWorker: (id: string, runId: string) => request<AuxJob>(`${base}/${encodeURIComponent(id)}/aux-workers/${encodeURIComponent(runId)}/confirm`, "POST", {confirmRunId: runId, nonSensitive: true}),
  collectAuxWorker: (id: string, runId: string) => request<AuxJob>(`${base}/${encodeURIComponent(id)}/aux-workers/${encodeURIComponent(runId)}/collect`, "POST", {}),
  stopAuxWorker: (id: string, runId: string) => request<AuxJob>(`${base}/${encodeURIComponent(id)}/aux-workers/${encodeURIComponent(runId)}/stop`, "POST", {}),
  listCollaborationOutcomes(id: string) {
    return request<Awaited<ReturnType<ConversationService["listCollaborationOutcomes"]>>>(`${base}/${encodeURIComponent(id)}/collaboration/outcomes`, "GET");
  },
  prepareCollaborationOutcome(id: string, taskId: string, input: Parameters<ConversationService["prepareCollaborationOutcome"]>[2]) {
    return request<Awaited<ReturnType<ConversationService["prepareCollaborationOutcome"]>>>(`${base}/${encodeURIComponent(id)}/collaboration/tasks/${encodeURIComponent(taskId)}/outcomes/prepare`, "POST", input);
  },
  saveCollaborationOutcome(id: string, taskId: string, input: Parameters<ConversationService["saveCollaborationOutcome"]>[2]) {
    return request<Awaited<ReturnType<ConversationService["saveCollaborationOutcome"]>>>(`${base}/${encodeURIComponent(id)}/collaboration/tasks/${encodeURIComponent(taskId)}/outcomes/save`, "POST", input);
  },
  prepareCollaboration(id: string, input: Parameters<ConversationService["prepareCollaboration"]>[1]) {
    return request<Awaited<ReturnType<ConversationService["prepareCollaboration"]>>>(`${base}/${encodeURIComponent(id)}/collaboration/prepare`, "POST", input);
  },
  async confirmCollaboration(id: string, input: Parameters<ConversationService["confirmCollaboration"]>[1]): Promise<import("@core/conversation-types.js").CollaborationConfirmResult> {
    const confirm = getNativeBridge()?.confirmCollaboration;
    if (!confirm) throw Object.assign(new Error("请在桌面应用中确认创建与派发"), { status: 403 });
    const task = await confirm(id, input);
    if (!task) throw Object.assign(new Error("已取消本次创建与派发"), { status: 403 });
    if ("rejected" in task) throw Object.assign(new Error(task.error), { status: 403 });
    return task;
  },
  claimCollaborationPreview(id:string,input:Parameters<ConversationService["claimCollaborationPreview"]>[1]) {
    return request<{claimed:true}>(`${base}/${encodeURIComponent(id)}/collaboration/claim-preview`,"POST",input);
  },
  cancelCollaborationPreview(id: string, previewId: string) {
    return request<{cancelled:true}>(`${base}/${encodeURIComponent(id)}/collaboration/cancel-preview`, "POST", {previewId});
  },
  readCollaboration(id: string, signal?: AbortSignal) {
    return request<Awaited<ReturnType<ConversationService["readCollaboration"]>>>(`${base}/${encodeURIComponent(id)}/collaboration`, "GET", undefined, signal);
  },
  sendCollaboration(id: string, taskId: string, input: Parameters<ConversationService["sendCollaboration"]>[2]) {
    return request<Awaited<ReturnType<ConversationService["sendCollaboration"]>>>(`${base}/${encodeURIComponent(id)}/collaboration/tasks/${encodeURIComponent(taskId)}/messages`, "POST", input);
  },
  stopCollaboration(id: string, taskId: string, input: Parameters<ConversationService["stopCollaboration"]>[2]) {
    return request<Awaited<ReturnType<ConversationService["stopCollaboration"]>>>(`${base}/${encodeURIComponent(id)}/collaboration/tasks/${encodeURIComponent(taskId)}/stop`, "POST", input);
  },
  answerCollaboration(id: string, questionId: string, input: Parameters<ConversationService["answerCollaboration"]>[2]) {
    return request<Awaited<ReturnType<ConversationService["answerCollaboration"]>>>(`${base}/${encodeURIComponent(id)}/collaboration/questions/${encodeURIComponent(questionId)}/answer`, "POST", input);
  },
  verifyCollaboration(id: string, taskId: string, input: Parameters<ConversationService["verifyCollaboration"]>[2]) {
    return request<Awaited<ReturnType<ConversationService["verifyCollaboration"]>>>(`${base}/${encodeURIComponent(id)}/collaboration/tasks/${encodeURIComponent(taskId)}/verify`, "POST", input);
  },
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
  list(cwd?: string, cursor?: string, scan = false, filter: { searchTerm?: string; archived?: boolean; projectId?: string; includePinned?: boolean } = {}) {
    const query = new URLSearchParams();
    if (cwd) query.set("cwd", cwd);
    if (filter.projectId && isTauriRuntime()) query.set("projectId", filter.projectId);
    if (filter.includePinned && isTauriRuntime()) query.set("includePinned", "1");
    if (cursor) query.set("cursor", cursor);
    if (scan) query.set("scan", "1");
    if (filter.searchTerm) query.set("search", filter.searchTerm);
    if (filter.archived !== undefined) query.set("archived", filter.archived ? "1" : "0");
    return request<ConversationListResult & { pinnedThreads?: CodexThread[] }>(query.size ? `${base}?${query}` : base);
  },
  async start(input: DesktopStartInput) {
    const payload = isTauriRuntime() ? toTauriStartInput(input) : input;
    const result = await request<{ thread: CodexThread; link?: ConversationLink }>(base, "POST", payload);
    if (result?.thread?.id) setActiveTauriThread(result.thread.id);
    return result;
  },
  async read(id: string) {
    setActiveTauriThread(id);
    const result = await request<ConversationReadResult>(`${base}/${encodeURIComponent(id)}`);
    if (isTauriRuntime()) recordLegacyPolicy(id, result);
    return result;
  },
  readCaptureSuggestion(id: string, input: { turnId: string; itemId: string; expectedTextSha256: string }) {
    if (isTauriRuntime()) return Promise.resolve({ suggestion: null as import("@core/conversation-types.js").CaptureRecordSuggestion | null });
    return request<{ suggestion: import("@core/conversation-types.js").CaptureRecordSuggestion | null }>(`${base}/${encodeURIComponent(id)}/capture-suggestion?${new URLSearchParams(input)}`);
  },
  readMaintenanceSuggestion(id: string, input: { turnId: string; itemId: string; expectedTextSha256: string }) {
    if (isTauriRuntime()) return Promise.resolve({ suggestion: null as { workflow: "publication" | "profile"; preview: import("./knowledge-maintenance-api.js").MaintenancePreview } | null });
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
    if (isTauriRuntime()) return Promise.resolve(null);
    return request<import("@core/echo-sync-audit.js").EchoSyncAudit | null>(`${base}/${encodeURIComponent(id)}/sync-audit`, "GET", undefined, signal);
  },
  async readPage(id: string, options: { cursor?: string; signal?: AbortSignal; activate?: boolean } = {}): Promise<ConversationPageResult> {
    if (options.activate !== false) setActiveTauriThread(id);
    if (isTauriRuntime()) {
      const query = options.cursor ? `?before=${encodeURIComponent(options.cursor)}` : "?recent=1";
      const data = await request<ConversationReadResult & Partial<ConversationPageResult> & { olderCursor?: string | null }>(
        `${base}/${encodeURIComponent(id)}${query}`,
        "GET",
        undefined,
        options.signal
      );
      if (!options.cursor) recordLegacyPolicy(id, data);
      return {
        ...data,
        nextCursor: data.nextCursor ?? data.olderCursor ?? null,
        historyMode: data.historyMode ?? "native",
        eventCursor: typeof data.eventCursor === "number" ? data.eventCursor : 0,
        eventEpoch: typeof data.eventEpoch === "string" ? data.eventEpoch : "tauri"
      };
    }
    const url = `${base}/${encodeURIComponent(id)}/page${options.cursor ? `?cursor=${encodeURIComponent(options.cursor)}` : ""}`;
    return request<ConversationPageResult>(url, "GET", undefined, options.signal);
  },
  readItemDetail(id: string, turnId: string, itemId: string, offset = 0) {
    const url = `${base}/${encodeURIComponent(id)}/turns/${encodeURIComponent(turnId)}/items/${encodeURIComponent(itemId)}?offset=${offset}`;
    return request<{ text: string; nextOffset: number | null; detailMode: "nativeTurnPage" | "fullThreadRead" }>(url);
  },
  async send(id: string, input: ConversationTurnInput, submissionId?: string) {
    const tauri = isTauriRuntime();
    const buildPayload = (legacyPolicy?: string) => tauri
      ? toTauriTurnInput(input, { submissionId, legacyPolicy })
      : (submissionId ? { ...input, submissionId } : input);
    return sendTurn(id, buildPayload);
  },
  async sendProduct(id: string, input: NativeProductTurn, submissionId?: string) {
    const buildPayload = (legacyPolicy?: string) => legacyPolicy
      ? {
          text: input.text,
          ...(input.composerText ? { composerText: input.composerText } : {}),
          ...(submissionId ? { submissionId } : {}),
          ...(input.attachments?.length ? { attachments: input.attachments } : {}),
          workingMode: input.workingMode ?? "default",
          ...(input.approvalPreset ? { approvalPreset: input.approvalPreset } : {}),
          legacyPolicy
        }
      : (submissionId ? { ...input, submissionId } : input);
    return sendTurn(id, buildPayload);
  },
  async steer(id: string, input: ConversationTurnInput & { expectedTurnId: string }) {
    const payload = isTauriRuntime()
      ? toTauriTurnInput(input, { expectedTurnId: input.expectedTurnId, steering: true })
      : input;
    const result = await request<{ turnId: string }>(`${base}/${encodeURIComponent(id)}/steer`, "POST", payload);
    continued(id, result.turnId);
    return result;
  },
  async followProduct(id: string, expectedTurnId: string, input: NativeProductTurn, steer: boolean) {
    const url = `${base}/${encodeURIComponent(id)}/${steer ? "steer" : "queue"}`;
    const result = await request<{ turnId?: string }>(url, "POST", steer ? { ...input, expectedTurnId } : { expectedTurnId, input });
    if (steer) continued(id, result.turnId);
    return result;
  },
  async compact(id: string) {
    const tauri = isTauriRuntime();
    let legacyPolicy = tauri && legacyPolicyByThread.has(id)
      ? await refreshLegacyPolicy(id).catch(() => legacyPolicyByThread.get(id))
      : undefined;
    try {
      return await request<{ ok: true }>(`${base}/${encodeURIComponent(id)}/compact`, "POST", legacyPolicy ? { legacyPolicy } : undefined);
    } catch (cause) {
      if (!tauri || !isLegacyPolicyChangedError(cause)) throw cause;
      legacyPolicy = await refreshLegacyPolicy(id);
      return request<{ ok: true }>(`${base}/${encodeURIComponent(id)}/compact`, "POST", legacyPolicy ? { legacyPolicy } : undefined);
    }
  },
  realtime(id: string, action: "start" | "stop", sdp?: string) { return request(`${base}/${encodeURIComponent(id)}/realtime/${action}`, "POST", { sdp }); },
  native(id: string, action: string, input: Record<string, unknown> = {}) {
    return request<Record<string, unknown>>(`${base}/${encodeURIComponent(id)}/native/${encodeURIComponent(action)}`, "POST", input);
  },
  modes() { return request<{ data: Array<{ name: string; mode?: "default" | "plan" | null }> }>(`${base}/modes`); },
  nativeCapabilities() { return request<{ actions: import("@core/conversation-native-actions.js").NativeAction[] }>(`${base}/native-capabilities`); },
  clientState() { return request<Record<string, { draft: string; controls?: import("./conversation-controls.js").ConversationControls; attachments?: Array<{ path: string; name: string; type: "localImage" | "mention" }> }>>(`${base}/client-state`); },
  saveClientState(key: string, value: { draft: string; controls?: import("./conversation-controls.js").ConversationControls; attachments?: Array<{ path: string; name: string; type: "localImage" | "mention" }> }) { return trackClientStateSave(key, () => request(`${base}/client-state`, "PUT", { key, value })); },
  saveProductDraft(key: string, value: { draft: string; controls?: import("./conversation-controls.js").ConversationControls; attachments: ProductAttachment[] }) { return trackClientStateSave(key, () => request(`${base}/client-state`, "PUT", { key, value })); },
  queue(id: string, expectedTurnId: string, input: ConversationTurnInput) {
    const payload = isTauriRuntime() ? toTauriTurnInput(input) : input;
    return request(`${base}/${encodeURIComponent(id)}/queue`, "POST", { expectedTurnId, input: payload });
  },
  queued(id: string) { return request<{ queued: { expectedTurnId: string; input: ConversationTurnInput } | null; failed?: { input: ConversationTurnInput }; error?: string }>(`${base}/${encodeURIComponent(id)}/queue`); },
  cancelQueue(id: string) { return request(`${base}/${encodeURIComponent(id)}/queue`, "DELETE"); },
  review(id: string, target: Record<string, unknown>) { return request<{ turn: { id: string }; reviewThreadId: string }>(`${base}/${encodeURIComponent(id)}/review`, "POST", target); },
  async interrupt(id: string, expectedTurnId?: string) {
    let targetTurnId = expectedTurnId;
    if (isTauriRuntime() && !targetTurnId) {
      const latest = await request<ConversationReadResult>(`${base}/${encodeURIComponent(id)}?recent=1`).catch(() => null);
      const runningTurn = latest?.turns?.slice().reverse().find((turn) =>
        turn.status !== "completed" && turn.status !== "failed" && turn.status !== "interrupted"
      );
      if (runningTurn?.id) {
        targetTurnId = runningTurn.id;
      } else if (latest) {
        return { ok: true as const };
      }
    }
    return request<{ ok: true }>(`${base}/${encodeURIComponent(id)}/interrupt`, "POST", targetTurnId ? { expectedTurnId: targetTurnId } : {});
  },
  skills(cwd: string, forceReload = false, threadId?: string) {
    return request<NativeSkillsResult>(
      `${base}/skills?cwd=${encodeURIComponent(cwd)}${forceReload ? "&forceReload=1" : ""}${threadId ? `&threadId=${encodeURIComponent(threadId)}` : ""}`
    );
  },
  skillRegistrations() { return request<{ registrations: RegisteredSkill[] }>(`${base}/skill-registrations`); },
  setSkillEnabled(input: { cwd: string; path: string; enabled: boolean }) { return request<NativeSkillsResult>(`${base}/skills/config`, "POST", input); },
  trashSkill(input: { cwd: string; path: string }) { return request<NativeSkillsResult>(`${base}/skills/trash`, "POST", input); },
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
