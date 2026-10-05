import fs from "node:fs/promises";
import path from "node:path";

export interface EchoHooksClient { request<T>(method: string, params: object): Promise<T> }
export interface EchoHookStatus {
  eventName: string;
  source: string;
  sourcePath: string;
  enabled: boolean;
  isManaged: boolean;
  trustStatus: "managed" | "untrusted" | "trusted" | "modified" | "unknown";
  currentHash: string;
}
export interface EchoRuntimeStatus {
  cwd: string;
  hooks: EchoHookStatus[];
  errors: { path: string; message: string }[];
  warnings: string[];
}
export class EchoRuntimeStatusError extends Error {
  constructor(message: string, public code: string, public status: 400 | 502 | 503 = 400) { super(message); }
}
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new EchoRuntimeStatusError("原生执行检查返回结构无效", "INVALID_HOOKS_RESPONSE", 502);
  return value as Record<string, unknown>;
};
const text = (value: unknown): string => {
  if (typeof value !== "string") throw new EchoRuntimeStatusError("原生执行检查返回字段无效", "INVALID_HOOKS_RESPONSE", 502);
  return value;
};
const flag = (value: unknown): boolean => {
  if (typeof value !== "boolean") throw new EchoRuntimeStatusError("原生执行检查返回字段无效", "INVALID_HOOKS_RESPONSE", 502);
  return value;
};
const array = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new EchoRuntimeStatusError("原生执行检查返回列表无效", "INVALID_HOOKS_RESPONSE", 502);
  return value;
};

/** 复用现有 managed 客户端，只查询发现/信任元信息，不执行或配置 Hook。 */
export class EchoRuntimeStatusService {
  constructor(private client?: EchoHooksClient) {}
  async inspect(input: unknown): Promise<EchoRuntimeStatus> {
    if (typeof input !== "string" || !input || input.includes("\0") || !path.isAbsolute(input) || path.normalize(input) !== input) throw new EchoRuntimeStatusError("请选择有效的绝对工程目录", "INVALID_CWD");
    if (!this.client) throw new EchoRuntimeStatusError("当前入口没有内置引擎，无法检查原生执行状态", "MANAGED_CODEX_REQUIRED", 503);
    try { if (!(await fs.stat(input)).isDirectory()) throw new Error("not directory"); }
    catch { throw new EchoRuntimeStatusError("工程目录不存在或不可访问", "CWD_UNAVAILABLE"); }
    let raw: unknown;
    try { raw = await this.client.request<unknown>("hooks/list", { cwds: [input] }); }
    catch { throw new EchoRuntimeStatusError("内置引擎执行检查失败，请检查连接后重试", "HOOKS_REQUEST_FAILED", 502); }
    const data = array(record(raw).data);
    if (data.length !== 1) throw new EchoRuntimeStatusError("原生执行检查未返回所选工程目录", "INVALID_HOOKS_RESPONSE", 502);
    const entry = record(data[0]);
    if (text(entry.cwd) !== input) throw new EchoRuntimeStatusError("原生执行检查目录与请求不符", "INVALID_HOOKS_RESPONSE", 502);
    const hooks = array(entry.hooks).map((value): EchoHookStatus => {
      const hook = record(value);
      const trust = text(hook.trustStatus);
      const sourcePath = text(hook.sourcePath);
      if (!path.isAbsolute(sourcePath) || sourcePath.includes("\0")) throw new EchoRuntimeStatusError("原生执行检查来源路径无效", "INVALID_HOOKS_RESPONSE", 502);
      return {
        eventName: text(hook.eventName), source: text(hook.source), sourcePath,
        enabled: flag(hook.enabled), isManaged: flag(hook.isManaged), currentHash: text(hook.currentHash),
        trustStatus: trust === "managed" || trust === "untrusted" || trust === "trusted" || trust === "modified" ? trust : "unknown"
      };
    });
    const errors = array(entry.errors).map((value) => { const error = record(value); return { path: text(error.path), message: text(error.message) }; });
    return { cwd: input, hooks, errors, warnings: array(entry.warnings).map(text) };
  }
}
