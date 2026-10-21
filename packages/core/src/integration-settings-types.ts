/** Browser-safe contracts. Secrets are write-only and absent from saved settings. */
export interface RongjingConfig {
  ai: { baseUrl: string; model: string };
  cache: { autoCleanup: boolean; retentionDays: number };
}
export interface ZhifaConfig {
  yixiaoer: { teamId: string; clientId: string };
  feishu: { appId: string; tableId: string; wikiUrl: string; tables: { xiaohongshu: { tableId: string }; douyin: { tableId: string } } };
  schedule: { periods: { startTime: string; endTime: string; intervalMinutes: number }[]; isMasterPublisher: boolean };
  defaultMusic: { id: string; text: string } | null;
  aiWriting: { enabled: boolean; provider: "openai" | "anthropic" | "gemini"; apiBaseUrl: string; model: string };
}
export interface ProductConfig {
  mcp: { url: string };
  upload: { clientId: string };
  qianfan: { bitBrowserUrl: string; windowId: string; shopName: string };
  feishu: { appId: string; appToken: string; productTableId: string; skuTableId: string };
}
export interface ProductSettings extends ProductConfig {
  mcp: ProductConfig["mcp"] & { tokenConfigured: boolean };
  upload: ProductConfig["upload"] & { accessTokenConfigured: boolean };
  capabilities: { secretStorage: boolean };
}
export interface IntegrationSettings { rongjing: RongjingConfig; zhifa: ZhifaConfig; products?: ProductConfig }
export interface RongjingSettings extends RongjingConfig {
  ai: RongjingConfig["ai"] & { apiKeyConfigured: boolean };
  capabilities: { secretStorage: boolean; cacheCleanup: boolean; backup: boolean; restore: boolean;cacheStats?:boolean;manualCacheCleanup?:boolean; clearData: boolean; skillInstall: boolean };
}
export interface ZhifaSettings extends ZhifaConfig {
  yixiaoer: ZhifaConfig["yixiaoer"] & { apiKeyConfigured: boolean };
  feishu: Omit<ZhifaConfig["feishu"], "tables"> & { appSecretConfigured: boolean; appTokenConfigured: boolean; tables: { xiaohongshu: { tableId: string; appTokenConfigured: boolean }; douyin: { tableId: string; appTokenConfigured: boolean } } };
  aiWriting: ZhifaConfig["aiWriting"] & { apiKeyConfigured: boolean };
  capabilities: { secretStorage: boolean; publisherControl: boolean; remoteAccounts: boolean; musicValidation: boolean; backup: boolean; agentInstall: boolean };
}
type PartialFields<T> = { [K in keyof T]?: T[K] extends unknown[] ? T[K] : T[K] extends object ? PartialFields<T[K]> : T[K] };
export type RongjingSettingsPatch = PartialFields<RongjingConfig>;
export type ZhifaSettingsPatch = PartialFields<ZhifaConfig>;
export type IntegrationSecretName = "aiApiKey" | "feishuAppSecret" | "feishuAppToken" | "xiaohongshuAppToken" | "douyinAppToken" | "aiWritingApiKey" | "yixiaoerApiKey" | "productMcpToken" | "productBaiduAccessToken" | "productFeishuAppSecret";
export interface IntegrationConnectionResult {
  status: "connected" | "unconfigured" | "unsupported" | "error";
  message: string;
  modelVisible?: boolean;
}
