import type { CodexModelOption } from "./codex-account-types.js";

export type AiProviderId = "openai" | "deepseek";
export interface AiExecution { provider: AiProviderId; model: string; effort: string }
export interface AiProviderStatus {
  id: AiProviderId;
  label: "ChatGPT" | "DeepSeek";
  state: "unavailable" | "unconfigured" | "ready" | "error";
  configured: boolean;
  models: CodexModelOption[];
  preference: AiExecution | null;
  quota: { state: "available" | "unsupported" | "unavailable" };
  capabilities: { imageGeneration: boolean; realtime: boolean; webSearch: boolean };
  error?: string;
}
export interface AiProvidersSnapshot { defaultProvider: AiProviderId; providers: AiProviderStatus[] }
