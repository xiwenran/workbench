import type { EchoRulePackage, EchoRuleStatus, EchoRuleSourceCheck } from "@core/echo-rule-package.js";
import type { EchoKnowledgeTargetCheck } from "@core/echo-knowledge-target-check.js";
export function describeEchoTargetCheck(check: EchoKnowledgeTargetCheck): string {
  if (check.reason === "no_authorized_targets") return "同步映射与当前允许目录没有交集，未读取目标区块。";
  if (check.state === "passed" || check.state === "partial") return `已核验 ${check.checked} 个目标区块结构，${check.unauthorized} 个区块未授权。结构核验不代表正文语义一致或已同步。`;
  const reasons: Record<string, string> = { invalid_map: "映射配置未通过", connection_disabled: "知识库未连接或未启用", connection_unavailable: "知识库连接不可用", root_mismatch: "映射库根与连接库根不一致", mapping_source_changed: "映射来源变化，核验已失效", target_changed: "目标页面变化，核验已失效", connection_or_target_changed: "连接或页面变化，核验已失效", target_structure_failed: "目标区块缺失、重复或不可读取" };
  return `${reasons[check.reason] ?? "目标区块未核实"}。已读取 ${check.checked} 个区块，${check.unauthorized} 个区块未授权。`;
}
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
