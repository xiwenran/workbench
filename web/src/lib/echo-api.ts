import type { EchoRulePackage, EchoRuleStatus, EchoRuleSourceCheck } from "@core/echo-rule-package.js";
export type { EchoRuleSourceCheck } from "@core/echo-rule-package.js";

async function request<T>(method: string, action: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api/echo/${action}`, {
    method, credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(result?.error || "Echo 规则操作失败，请重试。");
  }
  return response.json() as Promise<T>;
}

export const echoApi = {
  status: () => request<EchoRuleStatus>("GET", "status"),
  readSource: () => request<EchoRuleStatus>("POST", "read-source", {}),
  checkSource: () => request<EchoRuleSourceCheck>("POST", "check-source", {}),
  setEnabled: (enabled: boolean) => request<EchoRuleStatus>("PUT", "enabled", { enabled }),
  package: (sha256: string) => request<EchoRulePackage>("GET", `package/${encodeURIComponent(sha256)}`)
};
