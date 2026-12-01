import type { KnowledgeRadarConfig, KnowledgeRadarRun } from "@core/knowledge-radar-types.js";
import { isTauriRuntime, tauriInvoke } from "./tauri-bridge.js";
import { beforeKnowledgeConnectionChange } from "./knowledge-connection-guard.js";
import type { KnowledgeConnection, KnowledgeEntry } from "@core/knowledge-library.js";
import type { KnowledgeReaderState } from '@core/knowledge-reader-store.js';
export type { KnowledgeReaderState, KnowledgeAnnotation } from '@core/knowledge-reader-store.js';
import type { KnowledgeIngestRun, KnowledgeIngestPreview, KnowledgeIngestSnapshotInput, KnowledgeIngestConfirmInput, KnowledgeIngestBinding } from "@core/knowledge-ingest-types.js";
import type { KnowledgeIntakeRun, KnowledgeIntakeSnapshotInput, KnowledgeIntakeBinding, KnowledgeIntakeSaveInput, KnowledgeIntakeSaveResult } from "@core/knowledge-intake-types.js";
export type { KnowledgeIntakeRun, KnowledgeIntakeResult } from "@core/knowledge-intake-types.js";
import type { KnowledgePreparationHandoff } from "./conversation-api.js";
import type { EchoSyncRoutes, EchoSyncPreview } from "@core/echo-sync-write-service.js";
export type { EchoSyncRoutes, EchoSyncPreview } from "@core/echo-sync-write-service.js";
export type { KnowledgeIngestRun, KnowledgeIngestPreview } from "@core/knowledge-ingest-types.js";
import type { KnowledgeSaveInput, KnowledgeSaveConfirmInput, KnowledgeSavePreview, KnowledgeSaveResult, KnowledgeSaveError, KnowledgeMocInput, KnowledgeMocPreview } from "@core/knowledge-save-service.js";
export type { KnowledgeMocPreview } from "@core/knowledge-save-service.js";
export type { KnowledgeSavePreview, KnowledgeSaveResult } from "@core/knowledge-save-service.js";
import type { KnowledgeLintResult } from "@core/knowledge-lint-service.js";
export type { KnowledgeLintResult } from "@core/knowledge-lint-service.js";
import type { KnowledgeWorkflowRule, KnowledgeWorkflowDocument, KnowledgeWorkflowId, KnowledgeRuleCompanion } from "@core/knowledge-workflow-rules.js";
export type { KnowledgeWorkflowRule, KnowledgeWorkflowDocument, KnowledgeWorkflowId, KnowledgeRuleCompanion } from "@core/knowledge-workflow-rules.js";
import type { KnowledgeInitializerInput, KnowledgeInitializerCreateInput, KnowledgeInitializationPlan, KnowledgeInitializationResult } from "@core/knowledge-initializer.js";
export type { KnowledgeInitializationPlan, KnowledgeInitializationResult } from "@core/knowledge-initializer.js";
type NativeKnowledgeInitializationInput = { selectionId: string; name: string };
type KnowledgeInitializationParent = { path: string; selectionId?: string };
export type { KnowledgeConnection } from "@core/knowledge-library.js";
export interface KnowledgeStatus {
  configured: boolean;
  connection: KnowledgeConnection | null;
  health: { ok: boolean; error?: string; code?: string };
}
export interface KnowledgeList {
  entries: KnowledgeEntry[];
  truncated: boolean;
  scanned: number;
}
export interface KnowledgeSearch {
  results: { path: string; name: string; snippet: string }[];
  truncated: boolean;
  scanned: number;
}
export interface KnowledgeDocument { path: string; name: string; content: string; size: number; modifiedAt: string }
type KnowledgeReaderAction = 'annotation' | 'remove-annotation' | 'draft' | 'clear-draft' | 'archive' | 'location';
type ReaderSnapshot = {
  document: { path: string; name: string; content: string; sha256: string };
  state: KnowledgeReaderState;
  editingAvailable: boolean;
  compositeAvailable?: boolean;
  libraryRoot: string;
  scopeKey: string;
  connectionId?: string;
  authorizationRevision?: string;
  nativeVersions?: { annotations?: string; reading?: string };
};

export class KnowledgeApiError extends Error {
  constructor(message: string, public readonly code?: string, public readonly partialCreatedPaths: string[] = [], public readonly target?: string, public readonly stage?: KnowledgeSaveError["stage"], public readonly backupPath?: string, public readonly receiptPath?: string, public readonly status?: number) { super(message); }
}
async function request<T>(method: string, action: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const readSignal = method === "GET" ? AbortSignal.any([AbortSignal.timeout(15000), ...(signal ? [signal] : [])]) : undefined;
  try {
    const response = await fetch(`/api/knowledge/${action}`, {
      method, credentials: "same-origin", cache: "no-store",
      headers: { "Content-Type": "application/json" },
      ...(readSignal ? { signal: readSignal } : {}),
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    if (!response.ok) {
      const result = await response.json().catch(() => null) as { error?: string; code?: string; partialCreatedPaths?: string[]; target?: string; stage?: KnowledgeSaveError["stage"]; backupPath?: string; receiptPath?: string } | null;
      throw new KnowledgeApiError(result?.error || "知识库读取失败，请重试。", result?.code, result?.partialCreatedPaths, result?.target, result?.stage, result?.backupPath, result?.receiptPath, response.status);
    }
    return await response.json() as T;
  } catch (error) {
    if (readSignal?.aborted && readSignal.reason?.name === "TimeoutError") throw new KnowledgeApiError("知识库读取超时，请检查目录是否可访问后重试。", "KNOWLEDGE_READ_TIMEOUT");
    throw error;
  }
}
type KnowledgeRegistryResult = Awaited<ReturnType<import('@core/knowledge-library.js').KnowledgeLibrary['libraries']>>;
type NormalizedLibrary = KnowledgeRegistryResult["libraries"][number] & { scope?: string; name?: string };
type RawRustLibrary = Partial<KnowledgeConnection> & {
  id?: string;
  name?: string;
  root?: string;
  enabled?: boolean;
  scope?: string;
  directories?: string[];
  allowedDirectories?: string[];
  health?: KnowledgeStatus["health"];
};

let rustKnowledgeState: {
  detected: boolean;
  activeId: string | null;
  sortOrder: "name" | "modified";
  libraries: NormalizedLibrary[];
} = { detected: false, activeId: null, sortOrder: "name", libraries: [] };

function normalizeRustLibrary(item: RawRustLibrary): NormalizedLibrary {
  const root = typeof item.root === "string" && item.root ? item.root : (item.name || item.id || "知识库");
  const allowedDirectories = Array.isArray(item.allowedDirectories)
    ? item.allowedDirectories
    : Array.isArray(item.directories)
      ? item.directories
      : ["."];
  const scope = typeof item.scope === "string" ? item.scope : undefined;
  const library = {
    id: item.id ?? root,
    root,
    name: item.name ?? (root.split(/[\\/]/).filter(Boolean).at(-1) || root),
    enabled: Boolean(item.enabled),
    readonly: true as const,
    allowedDirectories,
    activationNonce: item.activationNonce ?? scope,
    authorizationRevision: item.authorizationRevision ?? scope,
    scope
  };
  return item.health?.ok === false
    ? { ...library, health: { ok: false, code: item.health.code ?? "KNOWLEDGE_UNAVAILABLE", error: item.health.error ?? "知识库当前不可读取" } }
    : { ...library, health: { ok: true } };
}

async function fetchNormalizedLibraries(signal?: AbortSignal): Promise<KnowledgeRegistryResult & { sortOrder?: "name" | "modified"; libraries: NormalizedLibrary[] }> {
  const raw = await request<{
    activeId?: string | null;
    activeLibraryId?: string | null;
    libraries?: RawRustLibrary[];
    sortOrder?: string;
  }>("GET", "libraries", undefined, signal);
  const rawList = Array.isArray(raw?.libraries) ? raw.libraries : [];
  const isRustPayload = typeof raw?.sortOrder === "string" || rawList.some(item => typeof item?.scope === "string");
  const libraries = rawList.map(normalizeRustLibrary);
  const activeId = raw?.activeId ?? raw?.activeLibraryId ?? libraries.find(item => item.enabled)?.id ?? libraries[0]?.id ?? null;
  const sortOrder: "name" | "modified" = raw?.sortOrder === "modified" ? "modified" : "name";
  rustKnowledgeState = { detected: isRustPayload, activeId, sortOrder, libraries };
  return { activeId, libraries, sortOrder };
}

async function resolveActiveRustLibrary(signal?: AbortSignal): Promise<NormalizedLibrary> {
  if (!rustKnowledgeState.libraries.length) {
    await fetchNormalizedLibraries(signal);
  }
  const active = rustKnowledgeState.libraries.find(item => item.id === rustKnowledgeState.activeId)
    ?? rustKnowledgeState.libraries.find(item => item.enabled)
    ?? rustKnowledgeState.libraries[0];
  if (!active || !active.id || !active.scope) {
    throw new KnowledgeApiError("当前尚未启用知识库，请先在设置中连接知识库。");
  }
  return active;
}

function useRustKnowledgeEndpoints(): boolean {
  return isTauriRuntime() || rustKnowledgeState.detected;
}

export const knowledgeApi = {
  radarStatus: () => request<{scope: string; configSha256: string; config: KnowledgeRadarConfig; configured: boolean}>('GET', 'radar/status'),
  radarSave: (input: {expectedScope: string; config: KnowledgeRadarConfig}) => request<Awaited<ReturnType<typeof knowledgeApi.radarStatus>>>('PUT', 'radar/config', input),
  radarScan: (input: {expectedScope: string; expectedConfigSha256: string}) => request<KnowledgeRadarRun>('POST', 'radar/scan', input),
  radarHandoff: (input: {projectId: string; runId: string; itemId: string}) => request<KnowledgeIntakeRun>('POST', 'radar/handoff', input),

  relationsPrepare: (input: import('@core/knowledge-relations-service.js').KnowledgeRelationsInput) => request<import('@core/knowledge-relations-service.js').KnowledgeRelationsReview>('POST', 'relations/prepare', input),
  relationsStatus: (input: {reviewId:string}) => request<import('@core/knowledge-relations-service.js').KnowledgeRelationsReview>('POST', 'relations/status', input),
  relationsStage: (input: {reviewId:string;suggestionId:string}) => request<{path:string;status:'staged'|'saved'}>('POST', 'relations/stage', input),
  pipelinePreview: (source: import('@core/echo-pipeline-review.js').PipelineSource) => request<import('@core/echo-pipeline-review.js').PipelineReview>('POST', 'pipeline/preview', source),
  pipelineDraft: (reviewId: string) => request<import('@core/echo-pipeline-review.js').PipelineReviewHandoff>('POST', 'pipeline/draft', { reviewId }),
  pipelineConstraint: (projectId: string, contentId: string) => request<{ targetPath: string; layer: string; operation: 'create_only' } | null>('GET', `pipeline/constraint?projectId=${encodeURIComponent(projectId)}&contentId=${encodeURIComponent(contentId)}`),

  attachmentDownloadUrl: (path: string, scope: string, libraryId?: string) => `/api/knowledge/attachments/download?path=${encodeURIComponent(path)}&scope=${encodeURIComponent(scope)}${libraryId ? '&libraryId=' + encodeURIComponent(libraryId) : ''}`,
  attachmentBrowse: (input: {projectId:string; sourceDirectory:string; directory:string}) => request<{entries:{name:string;path:string;type:'file'|'directory'}[];directories:{name:string;path:string;type:string}[];allowedDirectories:string[];directory:string;sourceDirectory:string}>('POST','attachments/browse',input),
  attachmentPreview: (input: import('@core/knowledge-attachments.js').KnowledgeAttachmentInput) => request<import('@core/knowledge-attachments.js').KnowledgeAttachmentPreview>('POST','attachments/preview',input),
  attachmentConfirm: (input: {previewId:string;expectedPreviewHash:string;confirmed:true}) => request<import('@core/knowledge-attachments.js').KnowledgeAttachmentReceipt>('POST','attachments/confirm',input),
  attachmentReconcile: (input: {previewId:string}) => request<import('@core/knowledge-attachments.js').KnowledgeAttachmentReceipt>('POST','attachments/reconcile',input),
  maintenanceSource: {
    status: () => request<import('@core/echo-maintenance-source.js').MaintenanceStatus>('GET', 'maintenance-source/status'),
    setRoot: (input: { root: string }) => request<import('@core/echo-maintenance-source.js').MaintenanceStatus>('POST', 'maintenance-source/setRoot', input),
    disconnect: () => request<import('@core/echo-maintenance-source.js').MaintenanceStatus>('POST', 'maintenance-source/disconnect', {}),
    context: (input: { sourceFile: import('@core/echo-maintenance-source.js').MaintenanceSourceFile }) => request<import('@core/echo-maintenance-source.js').MaintenanceContext>('POST', 'maintenance-source/context', input),
    prepare: (input: { sourceFile: import('@core/echo-maintenance-source.js').MaintenanceSourceFile; expectedSourceSha256: string; proposedContent: string }) => request<import('@core/echo-maintenance-source.js').SourceChangePlan>('POST', 'maintenance-source/prepare', input),
    reconcile: (input: { planId: string }) => request<import('@core/echo-maintenance-source.js').SourceChangeCheck>('POST', 'maintenance-source/reconcile', input),
  },
  compositePrepare: (input: import('@core/knowledge-composite-save.js').KnowledgeCompositeInput) => request<import('@core/knowledge-composite-save.js').KnowledgeCompositePreview | import('@core/knowledge-composite-save.js').KnowledgeCompositeStatus>('POST', 'composite/prepare', input),
  compositeAbandon: (input: import('@core/knowledge-composite-save.js').KnowledgeCompositeAbandonInput) => request<import('@core/knowledge-composite-save.js').KnowledgeCompositeAbandonResult>('POST', 'composite/abandon', input),
  compositeConfirm: (input: import('@core/knowledge-composite-save.js').KnowledgeCompositeConfirmation) => request<import('@core/knowledge-composite-save.js').KnowledgeCompositeStatus>('POST', 'composite/confirm', input),
  compositePending: (input: import('@core/knowledge-composite-save.js').KnowledgeCompositePendingInput) => request<import('@core/knowledge-composite-save.js').KnowledgeCompositeStatus | null>('POST', 'composite/pending', input),
  compositeStatus: (previewId: string) => request<import('@core/knowledge-composite-save.js').KnowledgeCompositeStatus>('GET', `composite/status?previewId=${encodeURIComponent(previewId)}`),
  readerDocument: async (path: string): Promise<ReaderSnapshot> => {
    if (useRustKnowledgeEndpoints()) {
      const lib = await resolveActiveRustLibrary();
      const query = new URLSearchParams({ libraryId: lib.id!, scope: lib.scope!, path });
      const data = await request<{
        path: string;
        content: string;
        sha256: string;
        annotations?: import('@core/knowledge-reader-store.js').KnowledgeAnnotation[];
        annotationsVersion?: string;
        reading?: { version?: string; archived?: boolean; offset?: number; readingOffset?: number };
      }>('GET', `read?${query}`);
      const name = path.split('/').pop() || path;
      return {
        document: { path: data.path || path, name, content: data.content ?? '', sha256: data.sha256 ?? '' },
        state: {
          documentId: data.path || path,
          libraryId: lib.id!,
          path: data.path || path,
          revision: 0,
          archived: Boolean(data.reading?.archived),
          annotations: Array.isArray(data.annotations) ? data.annotations : [],
          readingOffset: typeof data.reading?.readingOffset === 'number' ? data.reading.readingOffset : (typeof data.reading?.offset === 'number' ? data.reading.offset : 0)
        } as KnowledgeReaderState,
        editingAvailable: false,
        compositeAvailable: false,
        libraryRoot: lib.root,
        scopeKey: lib.scope!,
        connectionId: lib.id,
        authorizationRevision: lib.authorizationRevision,
        nativeVersions: { annotations: data.annotationsVersion, reading: data.reading?.version }
      };
    }
    return request<ReaderSnapshot>('GET', `reader/document?path=${encodeURIComponent(path)}`);
  },
  readerState: (input: { path: string; expectedRevision: number; expectedDocumentId: string; expectedLibraryId: string; action: KnowledgeReaderAction; value?: unknown }) => request<KnowledgeReaderState>('POST', 'reader/state', input),
  async updateNativeReader(snapshot: ReaderSnapshot, action: KnowledgeReaderAction, value: unknown): Promise<ReaderSnapshot> {
    const versions = snapshot.nativeVersions;
    const source = { libraryId: snapshot.state.libraryId, scope: snapshot.scopeKey, path: snapshot.document.path };
    if (action === "annotation" || action === "remove-annotation") {
      if (!versions?.annotations) throw new Error("批注版本不可读取，请重新打开知识页。");
      const selection = value as import('@core/knowledge-reader-store.js').KnowledgeAnnotation;
      const change = action === "remove-annotation" ? { action: "remove", id: value }
        : { action: "add", note: selection.note, color: selection.color,
          selection: { text: selection.text, start: selection.start, end: selection.end, prefix: selection.prefix, suffix: selection.suffix } };
      const result = await request<{ annotationsVersion: string; annotations: KnowledgeReaderState["annotations"] }>("POST", "annotations", {
        ...source, expectedSourceSha256: snapshot.document.sha256, expectedAnnotationsVersion: versions.annotations, change,
      });
      return { ...snapshot, state: { ...snapshot.state, annotations: result.annotations },
        nativeVersions: { ...versions, annotations: result.annotationsVersion } };
    }
    if (action === "location" || action === "archive") {
      if (!versions?.reading) throw new Error("阅读记录版本不可读取，请重新打开知识页。");
      const result = await request<{ version: string; offset: number; archived: boolean }>("POST", "reading-state", {
        ...source, expectedVersion: versions.reading,
        change: action === "location" ? { readingOffset: value } : { archived: value },
      });
      return { ...snapshot, state: { ...snapshot.state, readingOffset: result.offset, archived: result.archived },
        nativeVersions: { ...versions, reading: result.version } };
    }
    throw new Error("请通过「保存到知识库」修改正文。");
  },
  editPreview: (input: { path: string; expectedSourceSha256: string; expectedDocumentId: string; expectedLibraryId: string }) => request<import('@core/knowledge-page-editor.js').KnowledgeEditPreview>('POST', 'editor/preview', input),
  editConfirm: (input: { previewId: string; expectedPreviewHash: string; confirmed: true }) => request<{ status: 'saved'; path: string; sha256: string; recoveryId: string; warning?: string }>('POST', 'editor/confirm', input),
  syncRoutes: () => request<EchoSyncRoutes>("GET", "sync/routes"),
  pickSyncSource: () => tauriInvoke<{ root: string } | null>("workbench_pick_knowledge_sync_source"),
  startSyncDraft: (input: { projectId: string; routeId: string }) => request<KnowledgePreparationHandoff>("POST", "sync/start", input),
  saveSyncDraft: (input: { projectId: string; runId: string; threadId: string; turnId: string; itemId: string; expectedTextSha256: string; confirmed: true }) => request<import("../components/KnowledgeSavePanel.js").KnowledgeSaveHandoff>("POST", "sync/draft", input),
  syncPreview: (input: { projectId: string; contentId: string; routeId: string }) => request<EchoSyncPreview>("POST", "sync/preview", input),
  syncConfirm: (input: KnowledgeSaveConfirmInput) => request<KnowledgeSaveResult & { backupPath?: string; receiptPath?: string }>("POST", "sync/confirm", input),
  sortPreference: async () => {
    if (useRustKnowledgeEndpoints()) {
      const data = await fetchNormalizedLibraries();
      return { order: data.sortOrder ?? "name" };
    }
    try {
      return await request<{ order: 'name' | 'modified' }>('GET', 'sort-preference');
    } catch {
      const data = await fetchNormalizedLibraries();
      return { order: data.sortOrder ?? "name" };
    }
  },
  saveSortPreference: (order: 'name' | 'modified') => {
    if (useRustKnowledgeEndpoints()) {
      rustKnowledgeState.sortOrder = order;
      return request<{ order: 'name' | 'modified' }>('POST', 'sort-preference', { order });
    }
    return request<{ order: 'name' | 'modified' }>('PUT', 'sort-preference', { order });
  },
  usageRules: (source: "obsidian" | "feishu" = "obsidian") => request<{ rules: string }>("GET", `usage-rules?source=${source}`),
  saveUsageRules: (rules: string, source: "obsidian" | "feishu" = "obsidian") => request<{ rules: string }>("PUT", "usage-rules", { rules, source }),
  intakeSnapshot: (input: KnowledgeIntakeSnapshotInput) => request<KnowledgeIntakeRun>("POST", "intake/snapshot", input),
  intakeStart: (input: KnowledgeIntakeBinding & { cwd: string }) => request<KnowledgePreparationHandoff>("POST", "intake/start", input),
  intakeReview: (input: KnowledgeIntakeBinding & { threadId: string }) => request<KnowledgeIntakeRun>("POST", "intake/review", input),
  intakeSave: (input: KnowledgeIntakeSaveInput) => request<KnowledgeIntakeSaveResult>("POST", "intake/save", input),
  intakeList: (projectId: string, signal?: AbortSignal) => request<KnowledgeIntakeRun[]>("GET", `intake/list?projectId=${encodeURIComponent(projectId)}`, undefined, signal),
  intakeRun: (input: KnowledgeIntakeBinding) => request<KnowledgeIntakeRun>("GET", `intake/run?projectId=${encodeURIComponent(input.projectId)}&runId=${encodeURIComponent(input.runId)}`),
  ingestSnapshot: (input: KnowledgeIngestSnapshotInput) => request<KnowledgeIngestRun>("POST", "ingest/snapshot", input),
  ingestStart: (input: KnowledgeIngestBinding & { cwd: string }) => request<KnowledgePreparationHandoff>("POST", "ingest/start", input),
  ingestReview: (input: KnowledgeIngestBinding & { threadId: string }) => request<KnowledgeIngestRun>("POST", "ingest/review", input),
  ingestPreview: (input: KnowledgeIngestBinding & { entryId: string }) => request<KnowledgeIngestPreview>("POST", "ingest/preview", input),
  ingestConfirm: (input: KnowledgeIngestConfirmInput) => request<KnowledgeIngestRun>("POST", "ingest/confirm", input),
  ingestCancel: (input: KnowledgeIngestBinding) => request<KnowledgeIngestRun>("POST", "ingest/cancel", input),
  ingestMocPreview: (input: KnowledgeIngestBinding & { entryId: string }) => request<KnowledgeIngestPreview>("POST", "ingest/moc-preview", input),
  ingestMocConfirm: (input: KnowledgeIngestConfirmInput) => request<KnowledgeIngestRun>("POST", "ingest/moc-confirm", input),
  ingestInboxPreview: (input: KnowledgeIngestBinding) => request<import("@core/knowledge-ingest-types.js").KnowledgeInboxMarkPreview>("POST", "ingest/inbox-preview", input),
  ingestInboxConfirm: (input: KnowledgeIngestBinding & { previewId: string; expectedPreviewHash: string; confirmed: true }) => request<KnowledgeIngestRun>("POST", "ingest/inbox-confirm", input),
  ingestList: (projectId: string, signal?: AbortSignal) => request<KnowledgeIngestRun[]>("GET", `ingest/list?projectId=${encodeURIComponent(projectId)}`, undefined, signal),
  ingestRun: (input: KnowledgeIngestBinding) => request<KnowledgeIngestRun>("GET", `ingest/run?projectId=${encodeURIComponent(input.projectId)}&runId=${encodeURIComponent(input.runId)}`),
  previewMoc: (input: KnowledgeMocInput) => request<KnowledgeMocPreview>("POST", "moc/preview", input),
  confirmMoc: (input: KnowledgeSaveConfirmInput) => request<KnowledgeSaveResult>("POST", "moc/confirm", input),
  previewSave: (input: KnowledgeSaveInput) => request<KnowledgeSavePreview>("POST", "save/preview", input),
  saveSections: (input: import("@core/knowledge-save-service.js").KnowledgeSectionInput) => request<{ targetPath: string; captureType: "pitfall" | "standard"; anchors: string[] }>("GET", `save/sections?targetPath=${encodeURIComponent(input.targetPath)}&captureType=${input.captureType}`),
  confirmSave: (input: KnowledgeSaveConfirmInput) => request<KnowledgeSaveResult>("POST", "save/confirm", input),
  lint: () => request<KnowledgeLintResult>("POST", "lint", {}),
  pickInitializationParent: async (): Promise<KnowledgeInitializationParent | null> => {
    if (isTauriRuntime()) {
      return tauriInvoke<{ path: string; selectionId: string } | null>("workbench_pick_knowledge_initialization_parent");
    }
    const { workbenchApi } = await import("./workbench-api.js");
    return workbenchApi.pickProjectDirectory();
  },
  planInitialization: (input: KnowledgeInitializerInput | NativeKnowledgeInitializationInput) =>
    request<KnowledgeInitializationPlan>("POST", "initialize/plan", input),
  createInitialization: (input: KnowledgeInitializerCreateInput | (NativeKnowledgeInitializationInput & { expectedPreviewHash: string })) =>
    request<KnowledgeInitializationResult>("POST", "initialize/create", input),
  workflowRules: () => request<{ rules: KnowledgeWorkflowRule[]; companion: KnowledgeRuleCompanion }>("GET", "workflow-rules"),
  workflowRule: (id: KnowledgeWorkflowId) => request<KnowledgeWorkflowDocument>("GET", `workflow-rules/${encodeURIComponent(id)}`),
  libraries: () => fetchNormalizedLibraries(),
  registerLibrary: async (connection: KnowledgeConnection) => { await beforeKnowledgeConnectionChange(); return request<KnowledgeStatus>('POST', 'libraries/register', connection); },
  activateLibrary: async (id: string) => {
    await beforeKnowledgeConnectionChange();
    if (useRustKnowledgeEndpoints()) {
      const target = rustKnowledgeState.libraries.find(item => item.id === id);
      await request<unknown>('POST', 'libraries/activate', { id, ...(target?.scope ? { scope: target.scope } : {}) });
      return knowledgeApi.status();
    }
    return request<KnowledgeStatus>('POST', 'libraries/activate', { id });
  },
  removeLibrary: async (id: string) => {
    await beforeKnowledgeConnectionChange();
    if (useRustKnowledgeEndpoints()) {
      const target = rustKnowledgeState.libraries.find(item => item.id === id);
      await request<unknown>('POST', 'libraries/remove', { id, ...(target?.scope ? { scope: target.scope } : {}) });
      return knowledgeApi.status();
    }
    return request<KnowledgeStatus>('POST', 'libraries/remove', { id });
  },
  referenceDocument: (input: { libraryId: string; authorizationRevision: string; path: string }) => request<KnowledgeDocument & { sha256: string }>('POST', 'reference', input),
  status: async (signal?: AbortSignal): Promise<KnowledgeStatus> => {
    if (useRustKnowledgeEndpoints()) {
      try {
        const data = await fetchNormalizedLibraries(signal);
        const list = data.libraries;
        const active = list.find(item => item.id === data.activeId) ?? list.find(item => item.enabled) ?? list[0] ?? null;
        return {
          configured: list.length > 0,
          connection: active,
          health: active ? { ok: true } : { ok: false, error: "当前尚未启用知识库，请点击下方连接或选择知识库。" }
        };
      } catch (err) {
        if (signal?.aborted || (err instanceof KnowledgeApiError && err.code === "KNOWLEDGE_READ_TIMEOUT")) throw err;
        return { configured: false, connection: null, health: { ok: false, error: err instanceof Error ? err.message : "知识库状态读取失败" } };
      }
    }
    try {
      return await request<KnowledgeStatus>("GET", "status", undefined, signal);
    } catch (err) {
      if (!(err instanceof KnowledgeApiError && err.status === 404)) throw err;
      const data = await fetchNormalizedLibraries(signal);
      const list = data.libraries;
      const active = list.find(item => item.id === data.activeId) ?? list.find(item => item.enabled) ?? list[0] ?? null;
      return {
        configured: list.length > 0,
        connection: active,
        health: active ? { ok: true } : { ok: false, error: "当前尚未启用知识库，请点击下方连接或选择知识库。" }
      };
    }
  },
  register: async (connection: KnowledgeConnection) => { await beforeKnowledgeConnectionChange(); return request<KnowledgeStatus>("PUT", "register", connection); },
  remove: async () => { await beforeKnowledgeConnectionChange(); return request<KnowledgeStatus>("DELETE", "remove"); },
  listPage: async (directory: string, order: import('@core/knowledge-sort.js').KnowledgeSort, cursor?: string, activationNonce?: string, signal?: AbortSignal) => {
    if (useRustKnowledgeEndpoints()) {
      const lib = await resolveActiveRustLibrary(signal);
      const query = new URLSearchParams({ libraryId: lib.id!, scope: lib.scope!, path: directory || ".", order });
      if (cursor !== undefined) query.set('cursor', cursor);
      return request<Awaited<ReturnType<import('@core/knowledge-library.js').KnowledgeLibrary['listPage']>>>('GET', `directory?${query}`, undefined, signal);
    }
    const query = new URLSearchParams({ directory, order });
    if (cursor !== undefined) query.set('cursor', cursor);
    if (activationNonce !== undefined) query.set('activationNonce', activationNonce);
    return request<Awaited<ReturnType<import('@core/knowledge-library.js').KnowledgeLibrary['listPage']>>>('GET', `directory?${query}`, undefined, signal);
  },
  list: async (directory: string): Promise<KnowledgeList> => {
    if (useRustKnowledgeEndpoints()) {
      const page = await knowledgeApi.listPage(directory, 'name');
      return { entries: page.entries, truncated: Boolean(page.nextCursor), scanned: page.total };
    }
    return request<KnowledgeList>("GET", `list?directory=${encodeURIComponent(directory)}`);
  },
  search: async (queryText: string) => {
    if (useRustKnowledgeEndpoints()) {
      const lib = await resolveActiveRustLibrary();
      const params = new URLSearchParams({ libraryId: lib.id!, scope: lib.scope!, q: queryText });
      return request<KnowledgeSearch>("GET", `search?${params}`);
    }
    return request<KnowledgeSearch>("GET", `search?q=${encodeURIComponent(queryText)}`);
  },
  read: async (path: string) => {
    if (useRustKnowledgeEndpoints()) {
      const lib = await resolveActiveRustLibrary();
      const params = new URLSearchParams({ libraryId: lib.id!, scope: lib.scope!, path });
      return request<KnowledgeDocument>("GET", `read?${params}`);
    }
    return request<KnowledgeDocument>("GET", `read?path=${encodeURIComponent(path)}`);
  }
};
