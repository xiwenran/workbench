export type ZhifaPlatform = "xiaohongshu" | "douyin";
export interface ZhifaRuntimeConfig {
  feishu: { appId: string; appSecret: string | null; appToken: string | null; tableId: string; wikiUrl?: string; tables: Record<ZhifaPlatform, { appToken: string | null; tableId: string }> };
  yixiaoer: { teamId: string; clientId: string; apiKey: string | null };
  schedule: { periods: { startTime: string; endTime: string; intervalMinutes: number }[]; isMasterPublisher: boolean };
  defaultMusic: { id: string; text: string } | null;
}
// absolutePath 为引用模式：直接读取外部原笔记目录，不复制进项目；relativePath 此时为空。
export interface ZhifaSource { sourceId: string; label: string; relativePath: string; absolutePath?: string }
export interface ZhifaMedia { name: string; size: number; imageIndex: number; url: string }
export interface ZhifaScanNote { sourceId: string; noteKey: string; folderName: string; topic: string; images: ZhifaMedia[]; videos: ZhifaMedia[]; imageCount: number; videoCount: number; hasVideo: boolean; warnings: string[] }
export interface ZhifaScanTopic { sourceId: string; topic: string; notes: ZhifaScanNote[] }
export interface ZhifaScanResult { sources: ZhifaSource[]; topics: ZhifaScanTopic[] }
export const XHS_PRODUCT_CARD_FIELD = "小红书挂车规格ID";
export type ZhifaProductCardSelection = { skuId?: string; keyword?: string };
export type ZhifaProductCard = { skuId: string; name: string; accountId: string };
export interface PublishingReview { rightsConfirmed: boolean; factsConfirmed: boolean; platformRulesConfirmed: boolean; aiGenerated?: boolean; commercial?: boolean }
export interface ZhifaImportInput { channel?: "yixiaoer" | "bitbrowser"; productCard?: ZhifaProductCardSelection; bitbrowser?: { bindingId: string; review: PublishingReview }; sourceId: string; noteKey: string; imageIndexes?: number[]; platform: ZhifaPlatform; accountName: string; scheduledAt: string; title: string; body: string; tags?: string[]; topic?: string }
export interface ZhifaImportResult { feishuTaskId?: string; noteKey: string; status: "preview" | "created" | "skipped" | "failed" | "unknown"; recordId?: string; error?: string; title?: string; description?: string; tags?: string[]; fingerprint?: string; productCard?: ZhifaProductCard; accountName?: string; scheduledAt?: string }
export interface ZhifaImportPreview { previewId: string; approvals?: ZhifaScheduleValidation["approvals"]; approvalFingerprint?: string; records: ZhifaImportResult[]; summary: { total: number; ready: number; skipped: number; failed: number } }
export interface ZhifaImportJob { id: string; state: "running" | "completed" | "failed"; progress: { done: number; total: number; imageDone: number; imageTotal: number }; results: ZhifaImportResult[]; materialSnapshot?: { previewId: string; root: string; state: "retained" | "released"; cleanupError?: string }; uploadCopyCleanup?: ZhifaUploadCopyCleanup }
// 建档全部成功后，只释放工作台上传会话（zhifa-imports）里的笔记副本；引用的原目录与项目内登记目录从不删除。
export interface ZhifaUploadCopyCleanup { state: "released" | "partial" | "kept" | "none"; removed: string[]; reason?: string; errors?: string[] }
export interface ZhifaAccount { id: string; platformName: string; platformAccountName: string; aliases: string[]; loginStatus?: string | number; frozen?: boolean; operable?: boolean; authenticated?: boolean }
export interface ZhifaAccounts { accounts: ZhifaAccount[]; authorization: Record<ZhifaPlatform, string[]> }
export interface ZhifaRecord { recordId: string; title: string; description: string; tags: string[]; contentType: string; attachments: unknown[]; xiaohongshuAccount: string; douyinAccount: string; xiaohongshuStatus: string; douyinStatus: string; publishTime: string | Date | null; published: boolean; note: string; topic: string; platform: string | null }
export interface ZhifaRecordPage { records: ZhifaRecord[]; nextCursor: string | null; hasMore: boolean }
export interface ZhifaRecoveryConfirmation { token: string; confirmUnpublished?: boolean; confirmExisting?: boolean; taskId?: string }
export interface ZhifaRecoveryRequired { token: string; recordId: string; title: string; account: string; reason: string; canConfirmUnpublished: boolean; candidates: { taskId: string; status: string; createdAt: string; canLink: boolean }[] }
export interface ZhifaScheduledTask { recordId: string; title: string; account?: string; platform?: string; publishTime: number; remainingMs: number; nextCheckAt?: number | null; triggerMode?: "auto" | "manual" }
export interface ZhifaActiveJob { id?: string; recordId: string; title: string; account?: string; platform?: string; phase: "running" | "following" | "review" | string; message?: string; publishTime?: number; nextCheckAt?: number | null; triggerMode?: "auto" | "manual" }
export interface ZhifaSchedulerStatus { channels?: { yixiaoer: { running: boolean; scheduledCount: number }; bitbrowser: { running: boolean; scheduledCount: number } }; running: boolean; activePlatforms: string[]; nextCheck: string | null; scheduledCount: number; scheduledTasks?: ZhifaScheduledTask[]; activeJobs?: ZhifaActiveJob[]; reviewCount?: number; recoveryRequired?: ZhifaRecoveryRequired[]; schedule: unknown; recentLogs: { level: string; message: string; time?: string; timestamp?: string }[]; currentProgress: { active?: boolean; stage?: string; title?: string; detail?: string; recordId?: string; platform?: string; account?: string; updatedAt?: string | null } | null }
export interface ZhifaIntegrationStatus {
  capabilities: { sourceScan: true; remoteAccounts: true; remoteRecords: true; import: true; publisherControl: boolean; musicValidation: true; schedulerPlatforms: ZhifaPlatform[] };
  remoteMaster?: { active: boolean; reachable?: boolean; hostLabel?: string | null };
  configured: { feishu: boolean; yixiaoer: boolean };
  scheduler: ZhifaSchedulerStatus;
  imports: ZhifaImportJob[];
}
export interface ZhifaWorkspaceState {
  schemaVersion: 1; sourceIds: string[]; activeTopic: string; selectedNoteKey: string;
  accounts: { id?: string; label: string; platform: ZhifaPlatform; storeGroup: string }[];
  windows: { start: string; end: string }[]; intervalMin: number; startDate: string;
  assignments: Record<string, { xhs: string; dy: string; time: string; manual: boolean }>;
  topicOverrides: Record<string, string>;
  noteDrafts: Record<string, { title: string; body: string; tags: string[]; imageIndexes: number[]; skipped: boolean }>;
}
export interface ZhifaWorkspaceSnapshot { revision: number; state: ZhifaWorkspaceState | null }
export interface ZhifaScheduleValidation { ok: true; schedule: unknown[]; approvals: { message?: string; [key: string]: unknown }[]; stats: { warnings: unknown[]; scheduledCount: number; [key: string]: unknown }; constraints: Record<string, unknown>; topicVolume?: unknown }
export interface ZhifaUploadSession { uploadId: string; sourceId: string }
export interface ZhifaMusicItem { yixiaoerId?: string; yixiaoerName?: string; id?: string; text?: string; [key: string]: unknown }
export interface ZhifaMusicLibrary { list: ZhifaMusicItem[]; nextPage: string | null }
export interface ZhifaMusicValidation { valid: boolean; reason?: string; music?: { id: string; text: string } }
