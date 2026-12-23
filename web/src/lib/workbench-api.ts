/**
 * workbench-api.ts — 网页版 API 桥接层
 *
 * 把原来 window.contentWorkbench.xxx() 的 Electron IPC 调用
 * 全部改为 fetch('/api/xxx')，对接 P0 已完成的 Hono 后端路由。
 *
 * 方法签名与 contracts.ts 的 WorkbenchApi 保持一致，
 * 使得 App.tsx 和各模块组件无需修改。
 *
 * 事件类方法处理（HTTP 无状态）：
 *   onSkillProgress / offSkillProgress — 改为轮询机制：
 *   runSkill 调用完成后，前端通过定时 poll /api/skills/progress/:jobId
 *   获取进度（后端目前无推送，skill 执行同步，进度为完成态）。
 *   此版本简化为：runSkill 返回后直接触发一次 progress 回调（completed）。
 *   SSE 留作 P2 可选升级路径，个人自用轮询足够。
 */

import type { ProjectInitializationPreview, ProjectInitializationReceipt } from "@core/project-initializer.js";
import type { AppSettings, ProjectRecord } from "@core/types.js";
import type { SidebarModule } from "@core/sidebar-navigation.js";
import type { IntegrationConnectionResult, IntegrationSecretName, RongjingSettings, RongjingSettingsPatch, ZhifaSettings, ZhifaSettingsPatch } from "@core/integration-settings-types.js";
import type { ZhifaBackup, ZhifaBackupPreview } from "@core/zhifa-backup.js";
import type { RongjingWorkspace, RongjingTemplateInput, RongjingBatchInput, RongjingJob, RongjingOperationInput, RongjingAsset, RongjingCollageTemplate, RongjingPreviewInput, RongjingPreviewJob } from "@core/rongjing-workspace.js";
import type { RongjingBackupResult, RongjingRestorePlan, RongjingRestoreResult, RongjingRestoreCommitInput, RongjingCacheStats, RongjingCachePlan, RongjingCacheResult } from "@core/rongjing-backup.js";
import type { ZhifaPlatform, ZhifaSource, ZhifaScanResult, ZhifaAccounts, ZhifaRecordPage, ZhifaImportInput, ZhifaImportPreview, ZhifaImportJob, ZhifaIntegrationStatus, ZhifaWorkspaceState, ZhifaWorkspaceSnapshot, ZhifaUploadSession, ZhifaMusicItem, ZhifaMusicLibrary, ZhifaMusicValidation, ZhifaScheduleValidation, ZhifaSchedulerStatus } from "@core/zhifa-integration-types.js";
import type { DraftInput, LocalDraft, DraftImage } from "@core/zhifa-preparation.js";
import type { LocalPlan, PlanInput, PlanPreview } from "@core/zhifa-planning.js";
import type { TextToolArtifactItem } from "@core/artifact-store.js";
import type { SkillCatalog } from "@core/skill-catalog-types.js";
import type { WorkbenchSkill, SkillRunProgress } from "@core/skill-types.js";
import { getNativeBridge, installNativeExternalLinks, type RongjingOutputScope } from "./native-bridge.js";
import { isTauriRuntime, tauriInvoke } from "./tauri-bridge.js";

installNativeExternalLinks();
import type {
  PickedSourceFile,
  PickedDirectory,
  WorkspaceDirectory,
  BootstrapState,
  ProjectGroup,
  ProjectArtifactEntry
} from "../shared/contracts.js";

// Re-export types from contracts so App.tsx can import from one place
export type {
  BootstrapState,
  ProjectGroup,
  PickedSourceFile,
  PickedDirectory,
  ProjectArtifactEntry
} from "../shared/contracts.js";

// ── 内部 fetch helper ────────────────────────────────────────────────

async function api<T>(
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  rawBody: boolean | "application/zip" = false
): Promise<T> {
  const init: RequestInit = {
    method,
    signal,
    headers: { "Content-Type": rawBody === "application/zip" ? rawBody : rawBody ? "application/octet-stream" : "application/json" }
  };
  if (body !== undefined) {
    init.body = rawBody ? body as BodyInit : JSON.stringify(body);
  }
  const res = await fetch(path, init);
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const json = await res.json() as { error?: string };
      if (json.error) msg = json.error;
    } catch { /* ignore */ }
    throw new Error(msg);
  }
  // 204 No Content or empty body
  const text = await res.text();
  return text ? (JSON.parse(text) as T) : ({} as T);
}

// ── skill progress 订阅（简化轮询版本） ──────────────────────────────

const progressCallbacks: Set<(p: SkillRunProgress) => void> = new Set();

function emitProgress(progress: SkillRunProgress) {
  progressCallbacks.forEach((cb) => cb(progress));
}

// ── 导出的 API 对象（匹配 WorkbenchApi 接口） ─────────────────────────

let cachedPublishingProjectId = "";

type ZhifaSettingsView = ZhifaSettings & { scheduleRevision?: string; scheduleReadError?: string };
export type WorkbenchZhifaScheduler = ZhifaSchedulerStatus & { scheduleRevision?: string };
type NativeZhifaSchedule = { schedule: ZhifaSettings["schedule"]; revision: string };
type NativeScheduleChange = { type: "setPublishingHost"; enabled: boolean } | { type: "saveSchedulePeriods"; periods: ZhifaSettings["schedule"]["periods"] };

function requireNativeZhifaSchedule(value: NativeZhifaSchedule): NativeZhifaSchedule {
  if (!value?.revision || typeof value.revision !== "string" || typeof value.schedule?.isMasterPublisher !== "boolean" || !Array.isArray(value.schedule.periods)) {
    throw new Error("无法核对发布排期设置，请重新读取。");
  }
  return value;
}

async function resolvePublishingProjectId(explicitId?: string): Promise<string> {
  if (explicitId) {
    cachedPublishingProjectId = explicitId;
    return explicitId;
  }
  if (cachedPublishingProjectId) return cachedPublishingProjectId;
  const boot = await api<BootstrapState>("GET", "/api/bootstrap");
  const id = boot?.businessWorkspaces?.publishing?.id || "";
  if (id) cachedPublishingProjectId = id;
  return cachedPublishingProjectId;
}

function defaultZhifaSettings(): ZhifaSettings {
  return {
    yixiaoer: { teamId: "", clientId: "", apiKeyConfigured: false },
    feishu: {
      appId: "",
      tableId: "",
      wikiUrl: "",
      appSecretConfigured: false,
      appTokenConfigured: false,
      tables: {
        xiaohongshu: { tableId: "", appTokenConfigured: false },
        douyin: { tableId: "", appTokenConfigured: false }
      }
    },
    schedule: { periods: [{ startTime: "09:00", endTime: "21:00", intervalMinutes: 30 }], isMasterPublisher: false },
    defaultMusic: null,
    aiWriting: { enabled: false, provider: "openai", apiBaseUrl: "", model: "", apiKeyConfigured: false },
    capabilities: {
      secretStorage: isTauriRuntime(),
      publisherControl: true,
      remoteAccounts: true,
      musicValidation: false,
      backup: false,
      agentInstall: false
    }
  };
}

async function readTauriZhifaSettings(projectId?: string): Promise<ZhifaSettingsView> {
  const project = await resolvePublishingProjectId(projectId);
  if (!project) throw new Error("发布工作区尚未准备好，请重新打开设置。");
  const [yixiaoerRes, scheduleRes, feishuRes] = await Promise.all([
    tauriInvoke<{ teamId?: string; clientId?: string; entry?: string }>("workbench_yixiaoer_settings", { project, action: { type: "read" } }).catch(() => null),
    tauriInvoke<NativeZhifaSchedule>("workbench_yixiaoer_settings", { project, action: { type: "readSchedule" } })
      .then(requireNativeZhifaSchedule).catch(cause => ({ error: cause instanceof Error ? cause.message : String(cause) })),
    tauriInvoke<{ appId?: string; tableId?: string; xiaohongshuTableId?: string; douyinTableId?: string; wikiUrl?: string; entries?: Record<string, string> }>("workbench_feishu_settings", { project, action: { type: "read" } }).catch(() => null)
  ]);
  const isSet = (state?: string) => state === "saved" || state === "session";
  const base = defaultZhifaSettings();
  return {
    ...base,
    yixiaoer: {
      teamId: yixiaoerRes?.teamId ?? "",
      clientId: yixiaoerRes?.clientId ?? "",
      apiKeyConfigured: isSet(yixiaoerRes?.entry)
    },
    feishu: {
      appId: feishuRes?.appId ?? "",
      tableId: feishuRes?.tableId ?? "",
      wikiUrl: feishuRes?.wikiUrl ?? "",
      appSecretConfigured: isSet(feishuRes?.entries?.feishuAppSecret),
      appTokenConfigured: isSet(feishuRes?.entries?.feishuAppToken),
      tables: {
        xiaohongshu: {
          tableId: feishuRes?.xiaohongshuTableId ?? "",
          appTokenConfigured: isSet(feishuRes?.entries?.xiaohongshuAppToken)
        },
        douyin: {
          tableId: feishuRes?.douyinTableId ?? "",
          appTokenConfigured: isSet(feishuRes?.entries?.douyinAppToken)
        }
      }
    },
    ...("error" in scheduleRes ? { scheduleReadError: scheduleRes.error } : { schedule: scheduleRes.schedule, scheduleRevision: scheduleRes.revision })
  };
}

async function updateTauriZhifaSettings(patch: ZhifaSettingsPatch): Promise<ZhifaSettings> {
  const project = await resolvePublishingProjectId();
  if (!project) throw new Error("发布工作区尚未准备好，请重新打开设置。");
  if (patch.yixiaoer) {
    const current = await readTauriZhifaSettings(project);
    await tauriInvoke("workbench_yixiaoer_settings", {
      project,
      action: {
        type: "saveFields",
        teamId: patch.yixiaoer.teamId ?? current.yixiaoer.teamId,
        clientId: patch.yixiaoer.clientId ?? current.yixiaoer.clientId
      }
    });
  }
  if (patch.feishu) {
    const current = await readTauriZhifaSettings(project);
    await tauriInvoke("workbench_feishu_settings", {
      project,
      action: {
        type: "saveFields",
        fields: {
          appId: patch.feishu.appId ?? current.feishu.appId,
          tableId: patch.feishu.tableId ?? current.feishu.tableId,
          wikiUrl: patch.feishu.wikiUrl ?? current.feishu.wikiUrl,
          xiaohongshuTableId: patch.feishu.tables?.xiaohongshu?.tableId ?? current.feishu.tables.xiaohongshu.tableId,
          douyinTableId: patch.feishu.tables?.douyin?.tableId ?? current.feishu.tables.douyin.tableId
        }
      }
    });
  }
  return readTauriZhifaSettings(project);
}

async function setTauriZhifaSecret(name: IntegrationSecretName, value: string | null, remember = true): Promise<ZhifaSettings> {
  const project = await resolvePublishingProjectId();
  if (!project) throw new Error("发布工作区尚未准备好，请重新打开设置。");
  if (name === "yixiaoerApiKey") {
    await tauriInvoke("workbench_yixiaoer_settings", {
      project,
      action: value && value.trim() ? { type: "setKey", input: value, remember } : { type: "restoreSaved" }
    });
  } else if (name === "feishuAppSecret" || name === "feishuAppToken" || name === "xiaohongshuAppToken" || name === "douyinAppToken") {
    await tauriInvoke("workbench_feishu_settings", {
      project,
      action: value && value.trim() ? { type: "setEntry", slot: name, input: value, remember } : { type: "restoreSaved", slot: name }
    });
  } else {
    throw new Error("当前版本暂不支持修改该密钥字段。");
  }
  return readTauriZhifaSettings(project);
}

export const workbenchApi = {
  runtimeComponents: () => api<import("@core/runtime-component-types.js").RuntimeComponentsSnapshot>("GET", "/api/runtime-components"),
  prepareRuntimeComponent: (id: import("@core/runtime-component-types.js").RuntimeComponentId) => api<import("@core/runtime-component-types.js").RuntimeComponentSnapshot>("POST", `/api/runtime-components/${encodeURIComponent(id)}/prepare`),
  previewProjectInitialization: (projectId: string) => api<ProjectInitializationPreview>("POST", `/api/projects/${encodeURIComponent(projectId)}/initialization/preview`),
  confirmProjectInitialization: (projectId: string, previewId: string) => api<ProjectInitializationReceipt>("POST", `/api/projects/${encodeURIComponent(projectId)}/initialization/confirm`, { previewId, confirm: true }),
  getProjectInitializationReceipt: (projectId: string) => api<ProjectInitializationReceipt | null>("GET", `/api/projects/${encodeURIComponent(projectId)}/initialization/receipt`),

  exportZhifaBackup: (projectId: string) => api<ZhifaBackup | (Pick<ZhifaBackup, "format" | "version" | "projectId" | "projectFiles"> & { scope:"project"; fileCount:number; exportedAt:string })>("POST", "/api/zhifa/backups/export", { projectId }),
  previewZhifaBackup: (projectId: string, backup: unknown) => api<ZhifaBackupPreview>("POST", "/api/zhifa/backups/preview", { projectId, backup }),
  restoreZhifaBackup: (projectId: string, previewId: string) => api<{ restored: boolean; recoveryPath: string; requiresAuthorization: boolean }>("POST", "/api/zhifa/backups/restore", { projectId, previewId, confirm: true, otherInstancesClosed: true }),
  createZhifaUploadSession: (projectId: string, label: string) => api<ZhifaUploadSession>("POST", "/api/zhifa/sources/upload-session", { projectId, label }),
  uploadZhifaSourceFile: (projectId: string, uploadId: string, relativePath: string, file: File) => api<unknown>("PUT", `/api/zhifa/sources/upload?${new URLSearchParams({ projectId, uploadId, relativePath })}`, file, undefined, true),
  completeZhifaUploadSession: (projectId: string, uploadId: string) => api<ZhifaSource>("POST", "/api/zhifa/sources/upload/complete", { projectId, uploadId }),
  getZhifaWorkspaceState: (projectId: string) => api<ZhifaWorkspaceSnapshot>("GET", `/api/zhifa/workspace-state?projectId=${encodeURIComponent(projectId)}`),
  saveZhifaWorkspaceState: (projectId: string, expectedRevision: number, state: ZhifaWorkspaceState) => api<ZhifaWorkspaceSnapshot>("PUT", `/api/zhifa/workspace-state?projectId=${encodeURIComponent(projectId)}`, { expectedRevision, state }),
  getZhifaMusicCategories: (projectId: string, accountId: string, signal?: AbortSignal) => api<ZhifaMusicItem[]>("GET", `/api/zhifa/music/categories?${new URLSearchParams({ projectId, accountId })}`, undefined, signal),
  getZhifaMusicLibrary: (projectId: string, accountId: string, input: { keyword?: string; nextPage?: string; categoryId?: string; categoryName?: string } = {}, signal?: AbortSignal) => api<ZhifaMusicLibrary>("POST", "/api/zhifa/music/library", { ...input, projectId, accountId }, signal),
  validateZhifaMusic: (projectId: string, accountId: string, music: { id: string; text: string }, signal?: AbortSignal) => api<ZhifaMusicValidation>("POST", "/api/zhifa/music/validate", { projectId, accountId, music }, signal),
  getZhifaStatus: (projectId: string) => api<ZhifaIntegrationStatus & { scheduler: WorkbenchZhifaScheduler }>("GET", `/api/zhifa/status?projectId=${encodeURIComponent(projectId)}`),
  registerZhifaSource: (projectId: string, relativePath: string) => api<ZhifaSource>("POST", "/api/zhifa/sources", { projectId, relativePath }),
  scanZhifaSources: (projectId: string, sourceIds: string[]) => api<ZhifaScanResult>("POST", "/api/zhifa/scan", { projectId, sourceIds }),
  listZhifaAccounts: (projectId: string) => api<ZhifaAccounts>("GET", `/api/zhifa/accounts?projectId=${encodeURIComponent(projectId)}`),
  authorizeZhifaAccounts: (projectId: string, platform: ZhifaPlatform, accountNames: string[]) => api<ZhifaAccounts["authorization"]>("POST", "/api/zhifa/accounts/authorize", { projectId, platform, accountNames }),
  listZhifaRecords: (projectId: string, query: { platform?: ZhifaPlatform; cursor?: string; limit?: number; status?: string } = {}) => {
    const params = new URLSearchParams({ projectId }); for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
    return api<ZhifaRecordPage>("GET", `/api/zhifa/records?${params}`);
  },
  testZhifaConnection: async (projectId: string, target: "feishu" | "yixiaoer"): Promise<{ connected: true }> => {
    if (isTauriRuntime()) {
      const project = await resolvePublishingProjectId(projectId);
      if (target === "yixiaoer") {
        return tauriInvoke<{ connected: true }>("workbench_yixiaoer_settings", { project, action: { type: "check" } });
      }
      try {
        return await tauriInvoke<{ connected: true }>("workbench_feishu_settings", { project, action: { type: "check", platform: "xiaohongshu" } });
      } catch (firstErr) {
        try {
          return await tauriInvoke<{ connected: true }>("workbench_feishu_settings", { project, action: { type: "check", platform: "douyin" } });
        } catch {
          throw firstErr;
        }
      }
    }
    return api<{ connected: true }>("POST", "/api/zhifa/connection/test", { projectId, target });
  },
  validateZhifaSchedule: (projectId: string, input: Record<string, unknown>) => api<ZhifaScheduleValidation>("POST", "/api/zhifa/schedule/validate", { ...input, projectId }),
  previewZhifaImport: (projectId: string, records: ZhifaImportInput[]) => api<ZhifaImportPreview>("POST", "/api/zhifa/import/preview", { projectId, records }),
  confirmZhifaImport: (projectId: string, previewId: string) => api<{ jobId: string }>("POST", "/api/zhifa/import/confirm", { projectId, previewId }),
  getZhifaImportJob: (projectId: string, jobId: string) => api<ZhifaImportJob>("GET", `/api/zhifa/import/jobs/${encodeURIComponent(jobId)}?projectId=${encodeURIComponent(projectId)}`),
  startZhifaScheduler: (projectId: string, platforms: ZhifaPlatform[], expectedRevision?: string) => api<ZhifaSchedulerStatus>("POST", "/api/zhifa/scheduler/start", { projectId, platforms, expectedRevision }),
  stopZhifaScheduler: (projectId: string, expectedRevision?: string) => api<ZhifaSchedulerStatus>("POST", "/api/zhifa/scheduler/stop", { projectId, expectedRevision }),
  publishZhifaRecord: (projectId: string, recordId?: string, recovery?: import("@core/zhifa-integration-types.js").ZhifaRecoveryConfirmation, platform?: ZhifaPlatform) => api<ZhifaSchedulerStatus>("POST", "/api/zhifa/publish", { projectId, recordId, recovery, platform }),
  cancelZhifaScheduledJob: (projectId: string, id: string) => api<unknown>("POST", "/api/publishing/schedule/cancel", { projectId, id }),
  createRongjingBackup: () => api<RongjingBackupResult>("POST", "/api/rongjing/backups"),
  getRongjingCachePreferences: (signal?: AbortSignal) => api<RongjingSettings["cache"]>("GET", "/api/rongjing/cache/preferences", undefined, signal),
  saveRongjingCachePreferences: (cache: RongjingSettings["cache"]) => api<RongjingSettings["cache"]>("POST", "/api/rongjing/cache/preferences", cache),
  uploadRongjingRestoreArchive: (file: Blob, signal?: AbortSignal) => api<{ archiveId: string; bytes: number; sha256: string }>("POST", "/api/rongjing/restore-uploads", file, signal, "application/zip"),
  previewRongjingRestore: (input: { archiveId: string; mode: "merge" | "replace" }, signal?: AbortSignal) => api<RongjingRestorePlan>("POST", "/api/rongjing/restores/preview", input, signal),
  commitRongjingRestore: (input: RongjingRestoreCommitInput & { confirm: true; otherInstancesClosed: true }) => api<RongjingRestoreResult>("POST", "/api/rongjing/restores/commit", input),
  getRongjingCacheStats: (days: number, signal?: AbortSignal) => api<RongjingCacheStats>("GET", `/api/rongjing/cache?days=${encodeURIComponent(String(days))}`, undefined, signal),
  previewRongjingCacheCleanup: (input: { days: number }, signal?: AbortSignal) => api<RongjingCachePlan>("POST", "/api/rongjing/cache/preview", input, signal),
  commitRongjingCacheCleanup: (input: { planId: string; confirm: true }) => api<RongjingCacheResult>("POST", "/api/rongjing/cache/commit", input),
  createRongjingPreview: (projectId: string, input: RongjingPreviewInput, signal?: AbortSignal) => api<RongjingPreviewJob>("POST", `/api/projects/${encodeURIComponent(projectId)}/rongjing/preview-jobs`, input, signal),
  getRongjingPreview: (projectId: string, previewId: string, signal?: AbortSignal) => api<RongjingPreviewJob>("GET", `/api/projects/${encodeURIComponent(projectId)}/rongjing/preview-jobs/${encodeURIComponent(previewId)}`, undefined, signal),
  cancelRongjingPreview: (projectId: string, previewId: string) => api<RongjingPreviewJob>("POST", `/api/projects/${encodeURIComponent(projectId)}/rongjing/preview-jobs/${encodeURIComponent(previewId)}/cancel`),
  setRongjingPreviewPlaying: (projectId: string, previewId: string, playing: boolean) => api<{ expiresAt: number }>("POST", `/api/projects/${encodeURIComponent(projectId)}/rongjing/preview-jobs/${encodeURIComponent(previewId)}/lease`, { playing }),
  detectRongjingTemplate: (input: Parameters<RongjingWorkspace["detectTemplate"]>[0]) => api<Awaited<ReturnType<RongjingWorkspace["detectTemplate"]>>>("POST", "/api/rongjing/detect", input),
  previewRongjingTemplate: (input: Parameters<RongjingWorkspace["previewTemplate"]>[0]) => api<Awaited<ReturnType<RongjingWorkspace["previewTemplate"]>>>("POST", "/api/rongjing/previews", input),
  trashRongjingTemplate: (key: string, input: { confirm: true; expectedKey: string }) => api<{ ok: true }>("POST", `/api/rongjing/templates/${encodeURIComponent(key)}/trash`, input),
  async runRongjingOperation(projectId: string, input: RongjingOperationInput, desktopSlot?: RongjingOutputScope) {
    if (isTauriRuntime() && desktopSlot) {
      const { outputDirectory, ...cleanInput } = input;
      return tauriInvoke<RongjingJob>("workbench_start_rongjing_operation", {
        project: projectId,
        input: cleanInput,
        slot: desktopSlot,
        directory: outputDirectory || null,
      });
    }
    return api<RongjingJob>("POST", `/api/projects/${encodeURIComponent(projectId)}/rongjing/operations`, input);
  },
  uploadRongjingAsset: (projectId: string, file: File, kind: RongjingAsset["kind"]) => api<RongjingAsset>("POST", `/api/projects/${encodeURIComponent(projectId)}/rongjing/assets?name=${encodeURIComponent(file.name)}&kind=${encodeURIComponent(kind)}`, file, undefined, true),
  listRongjingMusic: () => api<Awaited<ReturnType<RongjingWorkspace["music"]>>>("GET", "/api/rongjing/music"),
  async importRongjingMusic(projectId: string, fileOrAssetId: File | string) {
    const path = `/api/projects/${encodeURIComponent(projectId)}/rongjing/music`;
    if (typeof fileOrAssetId === "string") {
      return api<Awaited<ReturnType<RongjingWorkspace["importMusic"]>>>("POST", path, { assetId: fileOrAssetId });
    }
    const res = await fetch(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Rongjing-Filename": encodeURIComponent(fileOrAssetId.name),
      },
      body: fileOrAssetId,
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const json = await res.json() as { error?: string };
        if (json.error) msg = json.error;
      } catch { /* ignore */ }
      throw new Error(msg);
    }
    return await res.json() as Awaited<ReturnType<RongjingWorkspace["importMusic"]>>;
  },
  getRongjingCollageTemplates: () => api<{ templates: RongjingCollageTemplate[] }>("GET", "/api/rongjing/collage-templates"),
  saveRongjingCollageTemplate: (name: string, template: RongjingCollageTemplate) => api<Awaited<ReturnType<RongjingWorkspace["saveCollageTemplate"]>>>("PUT", `/api/rongjing/collage-templates/${encodeURIComponent(name)}`, { template }),
  trashRongjingCollageTemplate: (name: string, input: { confirm: true; expectedKey: string }) => api<{ ok: true }>("POST", `/api/rongjing/collage-templates/${encodeURIComponent(name)}/trash`, input),
  copyRongjingResults: (projectId: string, jobId: string, directory: string) => api<{ directory: string; files: string[] }>("POST", `/api/projects/${encodeURIComponent(projectId)}/rongjing/jobs/${encodeURIComponent(jobId)}/copy`, { directory }),
  getRongjingAIHistory: (projectId: string) => api<{ jobs: RongjingJob[] }>("GET", `/api/projects/${encodeURIComponent(projectId)}/rongjing/ai-history`),
  getRongjingHistory: (projectId: string) => api<{ jobs: RongjingJob[]; unreadableIds?: string[] }>("GET", `/api/projects/${encodeURIComponent(projectId)}/rongjing/jobs`),
  useRongjingResultAsBackground: (projectId: string, jobId: string, index: number) => api<Awaited<ReturnType<RongjingWorkspace["uploadBackground"]>>>("POST", `/api/projects/${encodeURIComponent(projectId)}/rongjing/jobs/${encodeURIComponent(jobId)}/results/${index}/background`),
  getRongjingOfficeBackends: () => api<{ backends: string[] }>("GET", "/api/rongjing/office-backends"),
  checkRongjingConnection: () => api<IntegrationConnectionResult>("POST", "/api/settings/integrations/rongjing/check"),
  getRongjingWorkspace: () => api<Awaited<ReturnType<RongjingWorkspace["listTemplates"]>>>("GET", "/api/rongjing/templates"),
  uploadRongjingWorkspaceBackground: (data: string) => api<Awaited<ReturnType<RongjingWorkspace["uploadBackground"]>>>("POST", "/api/rongjing/backgrounds", { data }),
  saveRongjingWorkspaceTemplate: (input: RongjingTemplateInput, key?: string) => api<Awaited<ReturnType<RongjingWorkspace["saveTemplate"]>>>(key ? "PUT" : "POST", `/api/rongjing/templates${key ? `/${encodeURIComponent(key)}` : ""}`, input),
  uploadRongjingSource: (projectId: string, data: string | Blob, name?: string) => api<Awaited<ReturnType<RongjingWorkspace["uploadSource"]>>>("POST", `/api/projects/${encodeURIComponent(projectId)}/rongjing/sources${name && typeof data !== "string" ? `?name=${encodeURIComponent(name)}` : ""}`, typeof data === "string" ? { data, name } : data, undefined, typeof data !== "string"),
  getRongjingCommonTexts: () => api<{texts:string[]}>("GET", "/api/rongjing/common-texts"),
  saveRongjingCommonTexts: (texts:string[]) => api<{texts:string[]}>("PUT", "/api/rongjing/common-texts", {texts}),
  async startRongjingJob(projectId: string, input: RongjingBatchInput) {
    if (!isTauriRuntime()) return api<RongjingJob>("POST", `/api/projects/${encodeURIComponent(projectId)}/rongjing/jobs`, input);
    const { outputDirectory, ...batch } = input;
    if (!outputDirectory) throw new Error("请选择导出文件夹。");
    return tauriInvoke<RongjingJob>("workbench_start_rongjing_batch", { project: projectId, input: batch, directory: outputDirectory });
  },
  getRongjingJob: (projectId: string, jobId: string) => api<RongjingJob>("GET", `/api/projects/${encodeURIComponent(projectId)}/rongjing/jobs/${encodeURIComponent(jobId)}`),
  cancelRongjingJob: (projectId: string, jobId: string) => api<RongjingJob>("POST", `/api/projects/${encodeURIComponent(projectId)}/rongjing/jobs/${encodeURIComponent(jobId)}/cancel`),
  setIntegrationSecret: async <K extends "rongjing" | "zhifa">(kind: K, name: IntegrationSecretName, value: string | null, remember?: boolean): Promise<K extends "rongjing" ? RongjingSettings : ZhifaSettings> => {
    if (kind === "zhifa" && isTauriRuntime()) {
      return await setTauriZhifaSecret(name, value, remember ?? true) as K extends "rongjing" ? RongjingSettings : ZhifaSettings;
    }
    return api<K extends "rongjing" ? RongjingSettings : ZhifaSettings>("POST", `/api/settings/integrations/${kind}/secret`, { name, value, ...(remember === undefined ? {} : { remember }) });
  },
  getRongjingSettings: (signal?: AbortSignal) => api<RongjingSettings>("GET", "/api/settings/integrations/rongjing", undefined, signal),
  updateRongjingSettings: (patch: RongjingSettingsPatch) => api<RongjingSettings>("PATCH", "/api/settings/integrations/rongjing", patch),
  getZhifaSettings: async (projectId?: string): Promise<ZhifaSettingsView> => {
    if (isTauriRuntime()) return readTauriZhifaSettings(projectId);
    return api<ZhifaSettings>("GET", "/api/settings/integrations/zhifa");
  },
  async saveNativeZhifaSchedule(projectId: string, change: NativeScheduleChange, expectedRevision: string) {
    if (!expectedRevision) throw new Error("无法核对发布排期设置，请重新读取。");
    return requireNativeZhifaSchedule(await tauriInvoke<NativeZhifaSchedule>("workbench_yixiaoer_settings", {
      project: projectId, action: { ...change, expectedRevision }
    }));
  },
  updateZhifaSettings: async (patch: ZhifaSettingsPatch): Promise<ZhifaSettings> => {
    if (isTauriRuntime()) {
      if (patch.schedule) throw new Error("请在发布设置中重新读取后保存排期。");
      return updateTauriZhifaSettings(patch);
    }
    return api<ZhifaSettings>("PATCH", "/api/settings/integrations/zhifa", patch);
  },
  previewLocalPlan(projectId: string, input: PlanInput) {
    return api<PlanPreview>("POST", `/api/projects/${encodeURIComponent(projectId)}/local-plans/preview`, input);
  },
  saveLocalPlan(projectId: string, input: PlanInput) {
    return api<LocalPlan>("POST", `/api/projects/${encodeURIComponent(projectId)}/local-plans`, input);
  },
  listLocalPlans(projectId: string) {
    return api<LocalPlan[]>("GET", `/api/projects/${encodeURIComponent(projectId)}/local-plans`);
  },
  readLocalPlan(projectId: string, planId: string) {
    return api<LocalPlan>("GET", `/api/projects/${encodeURIComponent(projectId)}/local-plans/${encodeURIComponent(planId)}`);
  },
  previewLocalDraft(projectId: string, input: DraftInput) {
    return api<{ images: DraftImage[]; title: string; body: string; coverIndex: number }>("POST", `/api/projects/${encodeURIComponent(projectId)}/local-drafts/preview`, input);
  },
  saveLocalDraft(projectId: string, input: DraftInput) {
    return api<LocalDraft>("POST", `/api/projects/${encodeURIComponent(projectId)}/local-drafts`, input);
  },
  listLocalDrafts(projectId: string, artifactId?: string) {
    return api<LocalDraft[]>("GET", `/api/projects/${encodeURIComponent(projectId)}/local-drafts${artifactId ? `?artifactId=${encodeURIComponent(artifactId)}` : ''}`);
  },
  readLocalDraft(projectId: string, draftId: string) {
    return api<LocalDraft>("GET", `/api/projects/${encodeURIComponent(projectId)}/local-drafts/${encodeURIComponent(draftId)}`);
  },
  listRongjingTemplates(projectId: string) {
    return api<{ available: boolean; templates: { key: string; name: string }[]; message?: string }>("GET", `/api/projects/${encodeURIComponent(projectId)}/rongjing/templates`);
  },
  uploadRongjingBackground(projectId: string, data: string) {
    return api<{ backgroundId: string; width: number; height: number }>("POST", `/api/projects/${encodeURIComponent(projectId)}/rongjing/backgrounds`, { data });
  },
  createRongjingTemplate(projectId: string, input: { backgroundId: string; name: string; points: number[][]; templateType: string }, signal?: AbortSignal) {
    return api<{ template: { key: string; name: string } }>("POST", `/api/projects/${encodeURIComponent(projectId)}/rongjing/templates`, input, signal);
  },
  composeRongjingImage(projectId: string, input: { artifactId: string; imageIndex: number; templateKey: string }, signal?: AbortSignal) {
    return api<{ imagePath: string; artifactId: string }>("POST", `/api/projects/${encodeURIComponent(projectId)}/rongjing/compose`, input, signal);
  },
  async listWorkspaceDirectories(): Promise<WorkspaceDirectory[]> {
    const res = await api<{ directories?: WorkspaceDirectory[] } | WorkspaceDirectory[]>("GET", "/api/conversations/directories");
    return Array.isArray(res) ? res : (Array.isArray(res?.directories) ? res.directories : []);
  },
  async addWorkspaceDirectory(input: { cwd: string; name?: string }): Promise<WorkspaceDirectory[]> {
    const res = await api<{ directories?: WorkspaceDirectory[] } | WorkspaceDirectory[]>("POST", "/api/conversations/directories", input);
    return Array.isArray(res) ? res : (Array.isArray(res?.directories) ? res.directories : []);
  },
  async removeWorkspaceDirectory(input: { cwd: string }): Promise<WorkspaceDirectory[]> {
    return (await api<{ directories: WorkspaceDirectory[] }>("DELETE", "/api/conversations/directories", input)).directories;
  },
  // ── Bootstrap ──────────────────────────────────────────────────────

  async bootstrap(): Promise<BootstrapState> {
    return api<BootstrapState>("GET", "/api/bootstrap");
  },

  async saveSettings(input: AppSettings): Promise<AppSettings> {
    return api<AppSettings>(isTauriRuntime() ? "PUT" : "POST", "/api/settings", input);
  },
  setSidebarVisibility(module: SidebarModule, visible: boolean) {
    return api<{ hiddenSidebarModules: SidebarModule[] }>("PATCH", "/api/settings/sidebar-navigation", { module, visible });
  },

  // ── Projects ───────────────────────────────────────────────────────

  async createProject(input: { name: string; primaryLanguage: string }): Promise<ProjectRecord> {
    const raw = await api<ProjectRecord | { project: ProjectRecord }>(
      "POST",
      "/api/projects",
      input
    );
    if (typeof raw === "object" && raw !== null && "project" in raw) {
      return raw.project;
    }
    return raw;
  },

  async removeProject(input: { projectId: string }) {
    return api<{ ok: true; removedProject: ProjectRecord }>(
      "DELETE",
      `/api/projects/${input.projectId}`
    );
  },

  async deleteProject(input: { projectId: string }) {
    return api<{ ok: true; deletedProject: ProjectRecord }>(
      "POST",
      `/api/projects/${input.projectId}/trash`
    );
  },

  async listProjectTextToolArtifacts(projectId: string): Promise<TextToolArtifactItem[]> {
    const result = await api<{ artifacts: TextToolArtifactItem[] }>(
      "GET",
      `/api/projects/${projectId}/text-tool-artifacts`
    );
    return result.artifacts;
  },

  // ── Groups ─────────────────────────────────────────────────────────

  async listProjectGroups(): Promise<ProjectGroup[]> {
    return api<ProjectGroup[]>("GET", "/api/groups");
  },

  async createProjectGroup(input: { name: string }): Promise<ProjectGroup> {
    return api<ProjectGroup>("POST", "/api/groups", input);
  },

  async renameProjectGroup(input: { id: string; name: string }): Promise<void> {
    await api<{ ok: boolean }>("PATCH", `/api/groups/${input.id}/rename`, { name: input.name });
  },

  async deleteProjectGroup(input: { id: string }): Promise<void> {
    await api<{ ok: boolean }>("DELETE", `/api/groups/${input.id}`);
  },

  async moveProjectToGroup(input: { projectId: string; groupId: string | null }): Promise<void> {
    await api<{ ok: boolean }>("POST", `/api/projects/${input.projectId}/move-group`, { groupId: input.groupId });
  },

  // ── Demo ───────────────────────────────────────────────────────────

  async runDemoFlow(input?: { imageProviderId?: string }) {
    return api<{
      project: ProjectRecord;
      normalizedPath: string;
      promptPath: string;
      previewPath: string;
      imagePath: string;
      htmlPath: string;
    }>("POST", "/api/demo/run", input ?? {});
  },

  async seedDemoProject(projectId: string) {
    return api<{
      sourcePath: string;
      normalizedPath: string;
      sourceMarkdown: string;
    }>("POST", `/api/projects/${projectId}/seed-demo`);
  },

  // ── Ingest ─────────────────────────────────────────────────────────

  async ingestSource(
    input:
      | { projectId: string; type: "text" | "markdown"; content: string }
      | { projectId: string; type: "url" | "youtube" | "x"; url: string }
  ) {
    const { projectId, ...rest } = input;
    return api<{
      sourcePath: string;
      normalizedPath: string;
      sourceMarkdown: string;
    }>("POST", `/api/projects/${projectId}/ingest`, rest);
  },

  // ── Content operations ─────────────────────────────────────────────

  async enhanceContent(input: {
    projectId: string;
    quotes?: boolean;
    spacing?: boolean;
    emphasis?: boolean;
    providerId?: string;
    mode?: "polish" | "summarize" | "expand";
  }) {
    const { projectId, ...rest } = input;
    return api<{ outputPath: string; text: string }>(
      "POST", `/api/projects/${projectId}/enhance`, rest
    );
  },

  async translateProject(input: {
    projectId: string;
    providerId: string;
    targetLanguage: string;
    mode: "quick" | "standard" | "refined";
    extraRequirements?: string;
  }) {
    const { projectId, ...rest } = input;
    return api<{
      outputPath: string;
      chunks: string[];
      task: unknown;
    }>("POST", `/api/projects/${projectId}/translate`, rest);
  },

  // ── Visual ─────────────────────────────────────────────────────────

  async generateVisual(input: {
    projectId: string;
    kind: "cover" | "infographic" | "xhs" | "illustrator" | "comic";
    providerId?: string;
    options?: { mood?: string; style?: string; cardCount?: number };
  }) {
    const { projectId, ...rest } = input;
    return api<{
      promptPath: string;
      previewPath: string;
      imagePath: string;
      imagePaths: string[];
      task: unknown;
    }>("POST", `/api/projects/${projectId}/visual`, rest);
  },

  async listVisualCatalogs(): Promise<SkillCatalog[]> {
    return api<SkillCatalog[]>("GET", "/api/skills/catalogs");
  },

  // ── 历史记录（内容做图产物） ──────────────────────────────────────

  async listProjectArtifacts(projectId: string): Promise<ProjectArtifactEntry[]> {
    const result = await api<{ artifacts: ProjectArtifactEntry[] }>(
      "GET", `/api/projects/${projectId}/artifacts`
    );
    return result.artifacts;
  },

  async trashProjectArtifact(input: { projectId: string; paths: string[] }) {
    const { projectId, ...rest } = input;
    return api<{ trashed: string[]; failed: { path: string; message: string }[] }>(
      "POST", `/api/projects/${projectId}/artifacts/trash`, rest
    );
  },

  async runCatalogVisualSkill(input: {
    skillName: string;
    dimensions: Record<string, string>;
    projectId: string;
    providerId?: string;
    aspectRatio?: string;
    articleContext?: string;
    extraRequirements?: string;
    sourceMode?: "project" | "paste";
  }) {
    const { projectId, ...rest } = input;
    return api<{
      imagePaths: string[];
      promptFilePaths: string[];
      pptxPath?: string;
      task: unknown;
    }>("POST", `/api/projects/${projectId}/visual-catalog`, rest);
  },

  async generateAiImages(input: {
    projectId: string;
    prompt: string;
    providerId?: string;
    count: number;
    aspectRatio: "1:1" | "3:2" | "2:3";
  }) {
    const { projectId, ...rest } = input;
    return api<{ imagePaths: string[]; promptPaths: string[]; providerId: string }>(
      "POST", `/api/projects/${projectId}/ai-images`, rest
    );
  },

  // ── Export ─────────────────────────────────────────────────────────

  async exportHtml(input: { projectId: string; language?: string }) {
    const { projectId, ...rest } = input;
    return api<{ outputPath: string; task: unknown }>(
      "POST", `/api/projects/${projectId}/export-html`, rest
    );
  },

  async exportPptx(input: { projectId: string; language?: string }) {
    const { projectId, ...rest } = input;
    return api<{ outputPath: string; task: unknown }>(
      "POST", `/api/projects/${projectId}/export-pptx`, rest
    );
  },

  // ── Publish ────────────────────────────────────────────────────────

  async publishToPlatform(input: {
    projectId: string;
    platform: "x" | "wechat" | "weibo";
    content: string;
    imagePath?: string;
  }) {
    const { projectId, ...rest } = input;
    return api<{ mode: "cli" | "fallback" }>(
      "POST", `/api/projects/${projectId}/publish`, rest
    );
  },

  // ── 文字工具（P4-3）────────────────────────────────────────────────

  async translateStandaloneText(input: {
    projectId: string;
    text: string;
    targetLanguage: string;
    providerId: string;
    mode?: "quick" | "standard" | "refined";
    extraRequirements?: string;
  }) {
    const { projectId, ...rest } = input;
    return api<{ outputPath: string; text: string }>(
      "POST", `/api/projects/${projectId}/text-tools/translate`, rest
    );
  },

  async formatStandaloneText(input: { projectId: string; text: string; providerId: string }) {
    const { projectId, ...rest } = input;
    return api<{ outputPath: string; text: string }>(
      "POST", `/api/projects/${projectId}/text-tools/format`, rest
    );
  },

  async convertMarkdownToHtml(input: { projectId: string; markdown: string }) {
    const { projectId, ...rest } = input;
    return api<{ outputPath: string; html: string }>(
      "POST", `/api/projects/${projectId}/text-tools/markdown-to-html`, rest
    );
  },

  async convertUrlToMarkdown(input: { projectId: string; url: string }) {
    const { projectId, ...rest } = input;
    return api<{ outputPath: string; markdown: string }>(
      "POST", `/api/projects/${projectId}/text-tools/url-to-markdown`, rest
    );
  },

  async extractYoutubeSubtitle(input: { projectId: string; url: string }) {
    const { projectId, ...rest } = input;
    return api<{ outputPath: string; text: string; title: string }>(
      "POST", `/api/projects/${projectId}/text-tools/youtube-transcript`, rest
    );
  },

  async compressUploadedImage(input: { projectId: string; file: File }) {
    const form = new FormData();
    form.append("file", input.file);
    const res = await fetch(`/api/projects/${input.projectId}/text-tools/compress-image`, {
      method: "POST",
      body: form
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const json = (await res.json()) as { error?: string };
        if (json.error) msg = json.error;
      } catch { /* ignore */ }
      throw new Error(msg);
    }
    return res.json() as Promise<{ outputPath: string; originalSize: number; compressedSize: number }>;
  },

  // ── System ─────────────────────────────────────────────────────────

  async generateTestImage(input: { providerId: string; prompt: string }) {
    return api<{ outputPath: string; providerId: string; prompt: string }>(
      "POST", "/api/system/test-image", input
    );
  },


  async compressImage(input: { imagePath: string; maxDimension?: number }) {
    return api<{ outputPath: string; originalSize: number; compressedSize: number }>(
      "POST", "/api/system/compress-image", input
    );
  },

  /**
   * 读取本地文本文件内容
   * 网页版通过后端 /api/system/file?path=... 读取
   */
  async readTextFile(filePath: string): Promise<string> {
    const res = await fetch(`/api/system/file?path=${encodeURIComponent(filePath)}`);
    if (!res.ok) throw new Error(`File not found: ${filePath}`);
    return res.text();
  },

  async readProjectTextToolArtifact(projectId: string, filePath: string): Promise<string> {
    const res = await fetch(
      `/api/projects/${projectId}/text-tool-artifacts/read?path=${encodeURIComponent(filePath)}`
    );
    if (!res.ok) throw new Error(`File not found: ${filePath}`);
    return res.text();
  },

  /**
   * 在 Finder 中显示文件
   * 网页版通过后端 /api/system/reveal-path 实现
   */
  async revealPath(filePath: string): Promise<void> {
    const native = getNativeBridge();
    if (native) return native.revealPath(filePath);
    await api<{ ok: boolean }>("POST", "/api/system/reveal-path", { filePath });
  },

  /**
   * 打开外部链接
   * 网页版直接用 window.open（浏览器原生支持）
   */
  async openExternal(url: string): Promise<void> {
    const trimmed = String(url ?? "").trim();
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error("仅允许打开 http:// 或 https:// 外部链接");
      }
    } catch {
      throw new Error("外部链接格式无效，仅允许打开 http:// 或 https:// 地址");
    }
    const native = getNativeBridge();
    if (native) return native.openExternal(trimmed);
    window.open(trimmed, "_blank", "noopener,noreferrer");
  },

  /**
   * 选择 Markdown 文件
   * 网页版：通过隐藏 <input type="file"> 实现
   */
  async pickMarkdownFile(): Promise<PickedSourceFile | null> {
    return new Promise((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".md,.markdown,.txt";
      input.onchange = async () => {
        const file = input.files?.[0];
        if (!file) { resolve(null); return; }
        const content = await file.text();
        resolve({ path: file.name, content });
      };
      input.oncancel = () => resolve(null);
      input.click();
    });
  },

  /**
   * 选择项目目录
   * 网页版：浏览器 File System Access API（showDirectoryPicker），
   * 不支持时 fallback 到让用户手动输入路径（prompt）。
   * 个人自用场景下路径是本机固定路径，直接输入即可。
   */
  async pickProjectDirectory(): Promise<PickedDirectory | null> {
    const native = getNativeBridge();
    if (native) {
      const path = await native.selectDirectory();
      return path === null ? null : { path };
    }
    // 尝试使用 File System Access API
    if ("showDirectoryPicker" in window) {
      try {
        const dir = await (window as { showDirectoryPicker: () => Promise<{ name: string }> }).showDirectoryPicker();
        // 注意：浏览器安全限制只能拿到目录句柄名称，不能拿到完整绝对路径
        // 让用户在后端配置好后，这里只返回名称作为提示
        const path = prompt(
          `已选择目录：${dir.name}\n请输入完整绝对路径（如 ~/Documents/内容工作台）：`,
          `~/Documents/${dir.name}`
        );
        if (!path) return null;
        return { path };
      } catch {
        // 用户取消
        return null;
      }
    }
    // Fallback：直接 prompt 输入绝对路径
    const path = prompt("请输入项目根目录的完整路径（如 ~/Documents/内容工作台）：");
    if (!path) return null;
    return { path };
  },

  // ── Extension ──────────────────────────────────────────────────────

  async registerExtension(url: string): Promise<void> {
    await api<{ ok: boolean }>("POST", "/api/system/extensions/register", { url });
  },

  // ── Skills ─────────────────────────────────────────────────────────

  async syncSkills(): Promise<{ skills: WorkbenchSkill[]; count: number }> {
    return api<{ skills: WorkbenchSkill[]; count: number }>("POST", "/api/skills/sync");
  },

  async runContentTool(input: { skillName: string; projectId: string; params: Record<string, string | number | boolean>; providerId?: string }) {
    const {projectId,...body}=input;
    return api<{outputPath?:string;outputPaths?:string[];task:import("@core/types.js").TaskRecord}>("POST",`/api/projects/${projectId}/run-skill`,body);
  },

  async listSkills(): Promise<WorkbenchSkill[]> {
    return api<WorkbenchSkill[]>("GET", "/api/skills");
  },

  async runSkill(input: { skillId: string; projectId: string }): Promise<{ steps: number; completed: number }> {
    const { projectId, ...rest } = input;
    const result = await api<{ steps: number; completed: number }>(
      "POST", `/api/projects/${projectId}/run-skill`, rest
    );
    // 技能完成后触发一次进度回调（同步执行，直接标记完成）
    emitProgress({
      skillId: input.skillId,
      stepIndex: result.steps - 1,
      stepTotal: result.steps,
      stepName: "完成",
      status: "done"
    });
    return result;
  },

  onSkillProgress(callback: (progress: SkillRunProgress) => void): void {
    progressCallbacks.add(callback);
  },

  offSkillProgress(callback: (progress: SkillRunProgress) => void): void {
    progressCallbacks.delete(callback);
  }
};

// 兼容旧调用方式：getWorkbenchApi() / waitForWorkbenchApi()
export function getWorkbenchApi() { return workbenchApi; }
export async function waitForWorkbenchApi() { return workbenchApi; }
