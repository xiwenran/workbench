import type { CodexModelOption } from "./codex-account-types.js";

export type AiProviderId = "openai" | "deepseek" | "workbuddy";
export interface AiExecution { provider: AiProviderId; model: string; effort: string }
export interface AiProviderStatus {
  id: AiProviderId;
  label: "ChatGPT" | "DeepSeek" | "WorkBuddy";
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
