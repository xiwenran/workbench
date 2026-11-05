import type { CodexAccountStatus, CodexModelPreference, CodexRateLimitWindow } from "@core/codex-account-types.js";

const listeners = new Set<{ status: (value: CodexAccountStatus) => void; error: () => void }>();
let statusSource: EventSource | undefined;

async function request<T>(method: string, action: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api/codex/account/${action}`, {
    method, credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  if (!response.ok) throw new Error(response.status === 409 ? "登录请求已失效，请刷新状态后重试。" : "账户操作失败，请刷新状态后重试。");
  return response.json() as Promise<T>;
}

export const codexAccountApi = {
  status: () => request<CodexAccountStatus>("GET", "status"),
  login: () => request<{ loginId: string; authUrl: string }>("POST", "login"),
  loginApiKey: (apiKey: string) => request<CodexAccountStatus>("POST", "api-key", { apiKey }),
  activate: (type: "chatgpt" | "apiKey") => request<CodexAccountStatus>("POST", "activate", { type }),
  cancel: (loginId: string) => request("POST", "cancel", { loginId }),
  logout: () => request("POST", "logout"),
  preferences: (value: CodexModelPreference) => request<CodexModelPreference>("PUT", "preferences", value),
  subscribe(onStatus: (status: CodexAccountStatus) => void, onDisconnect: () => void) {
    const listener={status:onStatus,error:onDisconnect}; listeners.add(listener);
    if(!statusSource){
      statusSource=new EventSource('/api/codex/account/events');
      statusSource.addEventListener('status',event=>{
        let value:CodexAccountStatus;
        try{value=JSON.parse((event as MessageEvent<string>).data);}
        catch{for(const item of listeners)item.error();return;}
        for(const item of listeners)item.status(value);
      });
      statusSource.onerror=()=>{for(const item of listeners)item.error();};
    }
    return ()=>{listeners.delete(listener);if(!listeners.size){statusSource?.close();statusSource=undefined;}};
  }
};

export function accountPreference(status: CodexAccountStatus | null): CodexModelPreference | null {
  if (status?.preference) return status.preference;
  const actualDefault = status?.models.find((model) => model.isDefault && model.defaultReasoningEffort && model.supportedReasoningEfforts.includes(model.defaultReasoningEffort));
  return actualDefault ? { model: actualDefault.model, effort: actualDefault.defaultReasoningEffort! } : null;
}

export function validPreference(status: CodexAccountStatus | null, preference = accountPreference(status)): boolean {
  return Boolean(preference && status?.models.some((model) => model.model === preference.model && model.supportedReasoningEfforts.includes(preference.effort)));
}

export function remainingPercent(window: CodexRateLimitWindow): string {
  return window.usedPercent === null ? "暂不可用" : `${Math.round(Math.max(0, Math.min(100, 100 - window.usedPercent)))}%`;
}

export function resetTime(window: CodexRateLimitWindow): string {
  return window.resetsAt === null ? "重置时间暂不可用" : new Date(window.resetsAt * 1000).toLocaleString("zh-CN");
}
