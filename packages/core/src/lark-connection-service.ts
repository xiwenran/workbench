import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createShellExecutor, type ShellInvocation, type ProcessResult } from "./system-shell.js";

export type LarkUserAuthState = "ready" | "needsRefresh" | "needsAuthorization" | "unknown";
export interface LarkConnectionStatus { toolAvailable: boolean; version: string | null; userAuthState: LarkUserAuthState; scopes: string[]; error?: string }
export interface LarkCommonTarget { id: string; name: string; url: string; kind: "docx" | "docs" | "wiki" | "folder"; updatedAt: string }
export class LarkConnectionError extends Error {
  constructor(message: string, public code: string, public status: 400 | 500 | 502 | 503 = 400) { super(message); }
}
interface Options { executable?: string; execute?: (input: ShellInvocation) => Promise<ProcessResult> }
/** GUI / Electron 常只有系统 PATH；补上常见 node 目录，避免 lark-cli 的 env node 找不到。 */
export function larkCliProcessEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const delimiter = path.delimiter;
  const extras = ["/opt/homebrew/bin", "/usr/local/bin"];
  const current = (base.PATH ?? "").split(delimiter).filter(Boolean);
  const merged = [...extras.filter((item) => !current.includes(item)), ...current];
  return { ...base, PATH: merged.join(delimiter) || extras.join(delimiter) };
}
const invalidStatus = () => new LarkConnectionError("飞书工具返回了无法识别的连接状态", "LARK_INVALID_STATUS", 502);
export function parseLarkAuthStatus(raw: string): Pick<LarkConnectionStatus, "userAuthState" | "scopes" | "error"> {
  let input: unknown;
  try { input = JSON.parse(raw); } catch { throw invalidStatus(); }
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalidStatus();
  const value = input as Record<string, unknown>;
  if (value.scope !== undefined && typeof value.scope !== "string") throw invalidStatus();
  const scopes = typeof value.scope === "string" ? value.scope.trim().split(/\s+/).filter(Boolean) : [];
  if (!Array.isArray(scopes) || scopes.length > 500 || scopes.some((scope) => typeof scope !== "string" || !/^[a-zA-Z0-9_:.\/-]{1,150}$/.test(scope))) throw invalidStatus();
  const tokenStatus = value.tokenStatus;
  if (tokenStatus === "valid" && value.identity === "user") return { userAuthState: "ready", scopes };
  if (tokenStatus === "needs_refresh") return { userAuthState: "needsRefresh", scopes };
  if (tokenStatus !== undefined) return { userAuthState: "unknown", scopes, error: "飞书用户认证状态尚未确认" };
  if (value.identity !== "user" && typeof value.note === "string" && /auth login|authoriz|not.*log|no.*token/i.test(value.note)) return { userAuthState: "needsAuthorization", scopes };
  return { userAuthState: "unknown", scopes, error: "飞书用户认证状态尚未确认" };
}
function normalizeTarget(input: unknown): { id?: string; name: string; url: string; kind: LarkCommonTarget["kind"] } {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new LarkConnectionError("常用目标参数无效", "INVALID_TARGET");
  const body = input as Record<string, unknown>;
  if (Object.keys(body).some((key) => !["id", "name", "url"].includes(key)) || typeof body.name !== "string" || !body.name.trim() || body.name.length > 100 || /[\x00-\x1f\x7f]/.test(body.name) || typeof body.url !== "string" || body.url.length > 2048 || (body.id !== undefined && (typeof body.id !== "string" || !/^[a-f0-9-]{36}$/.test(body.id)))) throw new LarkConnectionError("常用目标参数无效", "INVALID_TARGET");
  let url: URL;
  try { url = new URL(body.url); } catch { throw new LarkConnectionError("请输入有效的飞书内容链接", "INVALID_TARGET_URL"); }
  const host = url.hostname;
  const match = url.pathname.match(/^\/(docx|docs|wiki|drive\/folder)\/([A-Za-z0-9_-]{1,200})\/?$/);
  if (url.protocol !== "https:" || url.username || url.password || url.port || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*(?:feishu\.cn|larksuite\.com)$/.test(host) || !match) throw new LarkConnectionError("仅支持飞书文档、知识库或文件夹的 HTTPS 链接", "INVALID_TARGET_URL");
  url.search = ""; url.hash = ""; url.pathname = `/${match[1]}/${match[2]}`;
  return { ...(body.id ? { id: body.id as string } : {}), name: body.name.trim(), url: url.href, kind: match[1] === "drive/folder" ? "folder" : match[1] as LarkCommonTarget["kind"] };
}

/** 状态读取只运行 CLI 本地检查；目标引用仅保存在本机，不验证云端访问。 */
export class LarkConnectionService {
  #file: string;
  #shell = createShellExecutor();
  #execute: (input: ShellInvocation) => Promise<ProcessResult>;
  #saving: Promise<unknown> = Promise.resolve();
  constructor(appDataDir: string, private options: Options = {}) { this.#file = path.join(appDataDir, "lark-targets.json"); this.#execute = options.execute ?? this.#shell.executeResult; }
  async dispose() { await this.#saving; await this.#shell.dispose(); }
  async #run(args: string[]) {
    try { return await this.#execute({ cmd: "", executable: this.options.executable ?? "/opt/homebrew/bin/lark-cli", args, env: larkCliProcessEnv(), timeoutMs: 5_000, maxBuffer: 64 * 1024 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new LarkConnectionError("未找到飞书命令行工具", "LARK_CLI_NOT_FOUND", 503);
      throw new LarkConnectionError("飞书本地检查失败、超时或输出超出限制", "LARK_CLI_FAILED", 502);
    }
  }
  /** Explicit user identity; caller owns document preview, authorization and readback. */
  async documentCommand(args: string[]): Promise<string> {
    const allowed = args[0] === "contact" && args[1] === "+get-user" || args[0] === "wiki" && args[1] === "spaces" && args[2] === "get_node" || args[0] === "docs" && ["+fetch", "+create", "+update"].includes(args[1] ?? "");
    if (args[0] === "docs" && args[1] === "+update" && args[args.indexOf("--mode") + 1] !== "append") throw new LarkConnectionError("飞书文档仅支持安全追加", "INVALID_DOCUMENT_COMMAND");
    if (!allowed || args.filter(arg=>arg === "--as").length !== 1 || !args.includes("--as") || args[args.indexOf("--as") + 1] !== "user") throw new LarkConnectionError("飞书文档命令无效", "INVALID_DOCUMENT_COMMAND");
    let result: ProcessResult;
    try { result = await this.#execute({ cmd: "", executable: this.options.executable ?? "/opt/homebrew/bin/lark-cli", args, env: larkCliProcessEnv(), timeoutMs: 60_000, maxBuffer: 2 * 1024 * 1024 }); }
    catch { throw new LarkConnectionError("飞书文档操作结果未确认，请先核对", "LARK_DOCUMENT_UNCONFIRMED", 502); }
    if (result.status !== 0) throw new LarkConnectionError("飞书文档请求未成功，请检查连接和权限", "LARK_DOCUMENT_FAILED", 502);
    return result.stdout;
  }
  get cliExecutable(): string { return this.options.executable ?? "/opt/homebrew/bin/lark-cli"; }
  async status(): Promise<LarkConnectionStatus> {
    let result: ProcessResult;
    try { result = await this.#run(["--version"]); }
    catch (error) { if (error instanceof LarkConnectionError && error.code === "LARK_CLI_NOT_FOUND") return { toolAvailable: false, version: null, userAuthState: "unknown", scopes: [], error: error.message }; throw error; }
    const version = result.stdout.trim().match(/^(?:lark-cli(?: version)?\s+)?v?(\d+\.\d+\.\d+)$/)?.[1];
    if (result.status !== 0 || !version) throw new LarkConnectionError("飞书工具版本无法识别", "LARK_CLI_FAILED", 502);
    const auth = await this.#run(["auth", "status"]);
    if (auth.status !== 0) throw new LarkConnectionError("飞书本地认证状态检查失败", "LARK_CLI_FAILED", 502);
    return { toolAvailable: true, version, ...parseLarkAuthStatus(auth.stdout) };
  }
  async #read(): Promise<LarkCommonTarget[]> {
    let raw: string;
    try { const stat = await fs.stat(this.#file); if (stat.size > 512 * 1024) throw new Error(); raw = await fs.readFile(this.#file, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw new LarkConnectionError("无法读取飞书常用目标", "LARK_STORAGE_ERROR", 500); }
    try {
      const entries: unknown = JSON.parse(raw);
      if (!Array.isArray(entries) || entries.length > 500) throw new Error();
      const seen = new Set<string>();
      return entries.map((entry) => {
        const clean = normalizeTarget({ id: entry?.id, name: entry?.name, url: entry?.url });
        if (!clean.id || seen.has(clean.id) || entry.kind !== clean.kind || typeof entry.updatedAt !== "string" || !Number.isFinite(Date.parse(entry.updatedAt))) throw new Error();
        seen.add(clean.id); return { ...clean, id: clean.id, updatedAt: entry.updatedAt };
      });
    } catch { throw new LarkConnectionError("飞书常用目标文件格式错误", "LARK_STORAGE_ERROR", 500); }
  }
  async getTargets() { await this.#saving; return { targets: await this.#read() }; }
  async putTarget(input: unknown) {
    const clean = normalizeTarget(input);
    const save = this.#saving.then(async () => {
      const targets = await this.#read();
      const index = clean.id ? targets.findIndex((target) => target.id === clean.id) : -1;
      if (clean.id && index < 0) throw new LarkConnectionError("常用目标不存在，请重新选择", "INVALID_TARGET");
      const target = { ...clean, id: clean.id ?? randomUUID(), updatedAt: new Date().toISOString() };
      if (index < 0) targets.push(target); else targets[index] = target;
      if (targets.length > 500) throw new LarkConnectionError("常用目标数量超过上限", "INVALID_TARGET");
      try { await fs.mkdir(path.dirname(this.#file), { recursive: true }); const temporary = `${this.#file}.${randomUUID()}.tmp`; await fs.writeFile(temporary, JSON.stringify(targets, null, 2), { mode: 0o600 }); await fs.rename(temporary, this.#file); }
      catch { throw new LarkConnectionError("无法保存飞书常用目标", "LARK_STORAGE_ERROR", 500); }
    });
    this.#saving = save.then(() => {}, () => {}); await save; return this.getTargets();
  }
}
