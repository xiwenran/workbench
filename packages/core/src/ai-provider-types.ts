import type { CodexModelOption } from "./codex-account-types.js";

export type AiProviderId = "openai" | "deepseek" | "gemini";
export interface AiExecution { provider: AiProviderId; model: string; effort: string }
export interface AiProviderStatus {
  id: AiProviderId;
  label: "ChatGPT" | "DeepSeek" | "Google Gemini";
  state: "unavailable" | "unconfigured" | "ready" | "error" | "logging-in";
  configured: boolean;
  models: CodexModelOption[];
  preference: AiExecution | null;
  quota: { state: "available" | "unsupported" | "unavailable" };
  capabilities: { imageGeneration: boolean; realtime: boolean; webSearch: boolean };
  region?: "domestic" | "international";
  errorCode?: import('./provider-storage-error.js').ProviderStorageCode;
  error?: string;
}
export interface AiProvidersSnapshot { defaultProvider: AiProviderId; providers: AiProviderStatus[] }
export const aiProviderActionErrors = {
  PROVIDER_SETTINGS_DISK_FULL: '磁盘空间不足，无法保存 AI 服务设置。请释放空间后重试。',
  PROVIDER_SETTINGS_WRITE_FAILED: 'AI 服务设置保存失败，请检查工作台数据目录的写入权限。',
  DEEPSEEK_KEY_REJECTED: 'DeepSeek 拒绝了已保存的 API 密钥，请在 DeepSeek 平台核对密钥。',
  DEEPSEEK_BALANCE_REQUIRED: 'DeepSeek 返回余额不足，请检查账户余额。',
  DEEPSEEK_RATE_LIMITED: 'DeepSeek 请求过于频繁，请稍后重试。',
  DEEPSEEK_NETWORK_ERROR: '无法连接 DeepSeek，请检查网络后重试。',
  DEEPSEEK_SERVICE_ERROR: 'DeepSeek 暂时无法完成连接验证，请稍后重试。',
  DEEPSEEK_MODEL_UNAVAILABLE: '连接验证失败：DeepSeek 返回的模型列表没有工作台支持的模型。',
} as const;
