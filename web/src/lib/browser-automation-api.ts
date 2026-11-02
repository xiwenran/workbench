import type { BrowserAutomationConfig, BrowserAutomationControl, BrowserAutomationStatus } from "@core/browser-automation-types.js";

async function request(method: string, path: string, body?: unknown): Promise<BrowserAutomationStatus> {
  const response = await fetch(`/api/browser-automation/${path}`, {
    method, credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`浏览器操作请求失败（${response.status}），请刷新状态后重试。`);
  return response.json() as Promise<BrowserAutomationStatus>;
}

export const browserAutomationApi = {
  status: () => request("GET", "status"),
  configure: (config: BrowserAutomationConfig) => request("PUT", "config", config),
  control: (action: BrowserAutomationControl) => request("POST", "control", { action }),
};
