import { ProviderStorageError, storageCode } from '@core/provider-storage-error.js';
import { aiProviderActionErrors, type AiProviderId, type AiProvidersSnapshot, type AiProviderStatus } from "@core/ai-provider-types.js";
import { isTauriRuntime } from "./tauri-bridge.js";

const subscribers = new Set<{ onStatus: (snapshot: AiProvidersSnapshot) => void; onError: () => void }>();
let statusSource: EventSource | undefined;
let pollTimer: number | undefined;

function normalizeSnapshot(raw: unknown): AiProvidersSnapshot {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const defaultProvider: AiProviderId =
    obj.defaultProvider === "deepseek"
      ? "deepseek"
      : obj.defaultProvider === "gemini"
        ? "gemini"
        : "openai";
  const rawProviders = obj.providers;
  if (Array.isArray(rawProviders)) {
    return { defaultProvider, providers: rawProviders as AiProviderStatus[] };
  }
  const map = (rawProviders && typeof rawProviders === "object" ? rawProviders : {}) as Record<string, Record<string, unknown>>;
  const openai = map.openai ?? {};
  const normalizeCustom = (
    id: "deepseek" | "gemini",
    label: "DeepSeek" | "Google Gemini",
    region: "domestic" | "international",
    entry: Record<string, unknown>,
  ): AiProviderStatus => {
    const hasKey = Boolean(entry.hasKey ?? entry.configured);
    const stateRaw = typeof entry.state === "string" ? entry.state : "unconfigured";
    const state: AiProviderStatus["state"] =
      stateRaw === "ready" || stateRaw === "error" || stateRaw === "logging-in" || stateRaw === "unavailable"
        ? stateRaw
        : hasKey ? "ready" : "unconfigured";
    const pref = entry.preference && typeof entry.preference === "object"
      ? entry.preference as { model?: string; effort?: string }
      : null;
    return {
      id,
      label,
      state,
      configured: hasKey,
      models: Array.isArray(entry.models) ? (entry.models as AiProviderStatus["models"]) : [],
      preference: pref?.model ? { provider: id, model: String(pref.model), effort: String(pref.effort ?? "high") } : null,
      quota: { state: "unsupported" },
      capabilities: { imageGeneration: false, realtime: false, webSearch: false },
      region,
      ...(typeof entry.error === "string" && entry.error ? { error: entry.error } : {})
    };
  };
  const providers: AiProviderStatus[] = [
    {
      id: "openai",
      label: "ChatGPT",
      state: typeof openai.state === "string" ? (openai.state as AiProviderStatus["state"]) : "ready",
      configured: openai.configured !== false,
      models: Array.isArray(openai.models) ? (openai.models as AiProviderStatus["models"]) : [],
      preference: openai.preference && typeof openai.preference === "object"
        ? { provider: "openai", model: String((openai.preference as Record<string, unknown>).model ?? ""), effort: String((openai.preference as Record<string, unknown>).effort ?? "") }
        : null,
      quota: { state: "available" },
      capabilities: { imageGeneration: true, realtime: true, webSearch: true },
      region: "international"
    },
    normalizeCustom("deepseek", "DeepSeek", "domestic", map.deepseek ?? {}),
    normalizeCustom("gemini", "Google Gemini", "international", map.gemini ?? {}),
  ];
  return { defaultProvider, providers };
}

async function request<T = AiProvidersSnapshot>(method: string, action = "", body?: unknown): Promise<T> {
  const response = await fetch(`/api/ai/providers${action}`, {
    method, credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  // A server error must never echo a submitted credential into the interface.
  if (!response.ok) {
    const body = await response.json().catch(() => null) as {code?:unknown}|null;
    const code = body?.code;
    if (code && storageCode(code) === code) throw new ProviderStorageError(code);
    if (typeof code === "string" && Object.prototype.hasOwnProperty.call(aiProviderActionErrors, code)) {
      throw new Error(aiProviderActionErrors[code as keyof typeof aiProviderActionErrors]);
    }
    throw new Error(response.status === 409 ? "请先结束此服务正在执行的任务。" : "AI 服务操作失败，请检查连接后重试。");
  }
  const data = await response.json();
  return normalizeSnapshot(data) as T;
}
export const aiProviderApi = {
  status: () => request("GET"),
  setDefault: (provider: AiProviderId) => request("PUT", "/default", { provider }),
  saveKey: (apiKey: string, remember = true) => request("PUT", "/deepseek/key", { apiKey, remember }),
  disconnect: () => request("POST", "/deepseek/disconnect"),
  test: () => request("POST", "/deepseek/test"),
  saveProviderKey: (provider: "deepseek" | "gemini", apiKey: string, remember = true) =>
    request("PUT", `/${provider}/key`, { apiKey, remember }),
  disconnectProvider: (provider: "deepseek" | "gemini") =>
    request("POST", `/${provider}/disconnect`),
  testProvider: (provider: "deepseek" | "gemini") =>
    request("POST", `/${provider}/test`),
  preference: (provider: AiProviderId, model: string, effort: string) => request("PUT", `/${provider}/preference`, { model, effort }),
  subscribe(onStatus: (snapshot: AiProvidersSnapshot) => void, onError: () => void) {
    const subscriber = { onStatus, onError }; subscribers.add(subscriber);
    if (isTauriRuntime()) {
      if (pollTimer === undefined) {
        pollTimer = window.setInterval(() => {
          void aiProviderApi.status().then(snapshot => {
            for (const listener of subscribers) listener.onStatus(snapshot);
          }).catch(() => {});
        }, 8000);
      }
      return () => {
        subscribers.delete(subscriber);
        if (!subscribers.size && pollTimer !== undefined) {
          window.clearInterval(pollTimer);
          pollTimer = undefined;
        }
      };
    }
    if (!statusSource) {
      statusSource = new EventSource("/api/ai/providers/events");
      statusSource.addEventListener("status", event => {
        let snapshot: AiProvidersSnapshot;
        try { snapshot = JSON.parse((event as MessageEvent<string>).data); }
        catch { for (const listener of subscribers) listener.onError(); return; }
        for (const listener of subscribers) listener.onStatus(snapshot);
      });
      statusSource.onerror = () => { for (const listener of subscribers) listener.onError(); };
    }
    return () => {
      subscribers.delete(subscriber);
      if (!subscribers.size) { statusSource?.close(); statusSource = undefined; }
    };
  }
};
export function providerPreference(status?: AiProviderStatus | null) {
  if (status?.preference) return status.preference;
  const model = status?.models.find(entry => entry.isDefault) ?? status?.models[0];
  return model ? { provider: status!.id, model: model.model, effort: model.defaultReasoningEffort ?? model.supportedReasoningEfforts[0] ?? "" } : null;
}
export function providerStateLabel(status?: AiProviderStatus) {
  if (!status) return "正在读取服务状态…";
  if (status.state === "logging-in") return "等待系统浏览器完成登录";
  if (status.state === "error") return status.error || "连接失败，请检查密钥或稍后重试。";
  if (status.state === "ready") return "连接可用";
  if (status.state === "unavailable") return status.error || "服务暂不可用";
  return status.configured ? "已保存，尚未验证连接" : "尚未配置";
}

const REASONING_EFFORT_LABELS: Record<string, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
  ultra: "Ultra",
};

export function reasoningEffortLabel(effort?: string | null): string {
  if (!effort) return "";
  return REASONING_EFFORT_LABELS[effort] ?? effort;
}
