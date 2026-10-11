import type { WechatStatus } from "@core/wechat-types.js";

async function request(action: string, body?: unknown, signal?: AbortSignal): Promise<WechatStatus> {
  const response = await fetch(`/api/wechat/${action}`, { method: body === undefined ? "GET" : "POST", credentials: "same-origin", cache: "no-store", signal,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
  if (!response.ok) {
    const result = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(result?.error ?? "微信操作失败，请重试");
  }
  return response.json() as Promise<WechatStatus>;
}
export const wechatApi = {
  status: () => request("status"),
  refresh: () => request("refresh", {}),
  login: () => request("login", {}),
  loginPoll: (signal?: AbortSignal) => request("login-poll", {}, signal),
  connect: (threadId: string) => request("connect", { threadId }),
  cancelPending: () => request("cancel-pending", {}),
  disconnect: () => request("disconnect", {})
};
