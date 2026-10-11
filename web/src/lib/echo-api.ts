import type { EchoRulePackage, EchoRuleStatus, EchoRuleSourceCheck } from "@core/echo-rule-package.js";
export type { EchoRuleSourceCheck } from "@core/echo-rule-package.js";
import type { EchoRuntimeStatus } from "@core/echo-runtime-status.js";
export type { EchoRuntimeStatus } from "@core/echo-runtime-status.js";
import type { EchoHookPackageStatus } from "@core/echo-hook-package.js";
import type { EchoHookSourceCheck } from "@core/echo-hook-package.js";
export type { EchoHookPackageStatus } from "@core/echo-hook-package.js";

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
  hookStatus: () => request<EchoHookPackageStatus>("GET", "hooks/status"),
  checkHookSource: () => request<EchoHookSourceCheck>("POST", "hooks/check-source", {}),
  checkSynchronization: () => request<import("@core/echo-rule-package.js").EchoRuleSynchronization>("POST", "check-synchronization", {}),
  checkMatrix: () => request<import("@core/echo-matrix-audit.js").EchoMatrixAudit>("POST", "check-matrix", {}),
  importHooks: () => request<EchoHookPackageStatus>("POST", "hooks/import-workflows", {}),
  setHooksEnabled: (enabled: boolean) => request<EchoHookPackageStatus>("PUT", "hooks/enabled", { enabled }),
  runtimeStatus: (cwd: string) => request<EchoRuntimeStatus>("POST", "runtime-status", { cwd }),
  status: () => request<EchoRuleStatus>("GET", "status"),
  readSource: () => request<EchoRuleStatus>("POST", "read-source", {}),
  checkSource: () => request<EchoRuleSourceCheck>("POST", "check-source", {}),
  setEnabled: (enabled: boolean) => request<EchoRuleStatus>("PUT", "enabled", { enabled }),
  package: (sha256: string) => request<EchoRulePackage>("GET", `package/${encodeURIComponent(sha256)}`)
};
