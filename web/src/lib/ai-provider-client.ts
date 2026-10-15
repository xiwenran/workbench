import type { AiProviderId, AiProvidersSnapshot, AiProviderStatus } from "@core/ai-provider-types.js";

async function request(method: string, action = "", body?: unknown): Promise<AiProvidersSnapshot> {
  const response = await fetch(`/api/ai/providers${action}`, {
    method, credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  // A server error must never echo a submitted credential into the interface.
  if (!response.ok) throw new Error(response.status === 409 ? "请先结束此服务正在执行的任务。" : "AI 服务操作失败，请检查连接后重试。");
  return response.json() as Promise<AiProvidersSnapshot>;
}
export const aiProviderApi = {
  status: () => request("GET"),
  setDefault: (provider: AiProviderId) => request("PUT", "/default", { provider }),
  saveKey: (apiKey: string) => request("PUT", "/deepseek/key", { apiKey }),
  disconnect: () => request("POST", "/deepseek/disconnect"),
  test: () => request("POST", "/deepseek/test"),
  preference: (provider: AiProviderId, model: string, effort: string) => request("PUT", `/${provider}/preference`, { model, effort }),
  subscribe(onStatus: (snapshot: AiProvidersSnapshot) => void, onError: () => void) {
    const source = new EventSource("/api/ai/providers/events");
    source.addEventListener("status", (event) => {
      try { onStatus(JSON.parse((event as MessageEvent<string>).data) as AiProvidersSnapshot); }
      catch { onError(); }
    });
    source.onerror = onError;
    return () => source.close();
  }
};
export function providerPreference(status?: AiProviderStatus | null) {
  if (status?.preference) return status.preference;
  const model = status?.models.find(entry => entry.isDefault) ?? status?.models[0];
  return model ? { provider: status!.id, model: model.model, effort: model.defaultReasoningEffort ?? model.supportedReasoningEfforts[0] ?? "" } : null;
}
export function providerStateLabel(status?: AiProviderStatus) {
  if (!status) return "正在读取服务状态…";
  if (status.state === "error") return status.error || "连接失败，请检查密钥或稍后重试。";
  if (status.state === "ready") return "连接可用";
  if (status.state === "unavailable") return "服务暂不可用";
  return status.configured ? "已保存，尚未验证连接" : "尚未配置";
}
