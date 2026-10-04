import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createShellExecutor, type ShellInvocation, type ProcessResult } from "./system-shell.js";

export interface GitHubRepository { id: number; name: string; fullName: string; description: string | null; url: string; visibility: "public" | "private" }
export interface GitHubLocalProject { id: string; name: string; path: string; kind: "content" | "directory" }
export interface GitHubMapping { localProjectId: string; repositoryId: number; fullName: string; url: string; updatedAt: string }
export class GitHubRepositoryError extends Error {
  constructor(message: string, public code: string, public status: 400 | 403 | 502 | 503 | 500 = 400) { super(message); }
}
interface Options {
  listLocalProjects: () => Promise<GitHubLocalProject[]>;
  execute?: (input: ShellInvocation) => Promise<ProcessResult>;
  executable?: string;
}
const FULL_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_.-]{1,100}$/;
const PROJECTION = "map({id, name, fullName: .full_name, description, visibility: (if .private then \"private\" else \"public\" end)})";
function repositoryName(value: unknown): value is string {
  return typeof value === "string" && FULL_NAME.test(value) && ![".", ".."].includes(value.split("/")[1]);
}
function positiveId(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value > 0; }

/** 仅请求仓库元数据；本地关联不会读取 Git、推送或改变远端。 */
export class GitHubRepositoryService {
  #file: string;
  #shell = createShellExecutor();
  #execute: (input: ShellInvocation) => Promise<ProcessResult>;
  #repositories = new Map<number, GitHubRepository>();
  #saving: Promise<unknown> = Promise.resolve();
  constructor(appDataDir: string, private options: Options) {
    this.#file = path.join(appDataDir, "github-mappings.json");
    this.#execute = options.execute ?? this.#shell.executeResult;
  }
  async dispose() { await this.#saving; await this.#shell.dispose(); }
  async #executable() {
    if (this.options.executable) return this.options.executable;
    for (const candidate of ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"]) {
      try { await fs.access(candidate, fs.constants.X_OK); return candidate; }
      catch (error) { if (!["ENOENT", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new GitHubRepositoryError("无法检查 GitHub 工具", "CLI_UNAVAILABLE", 503); }
    }
    return "gh";
  }
  async #run(args: string[]) {
    try {
      return await this.#execute({ cmd: "", executable: await this.#executable(), args,
        timeoutMs: 20_000, maxBuffer: 512 * 1024,
        env: { GH_HOST: "github.com", GH_DEBUG: "", GH_PROMPT_DISABLED: "1", GH_PAGER: "cat" } });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new GitHubRepositoryError("未找到 GitHub 命令行工具", "CLI_NOT_FOUND", 503);
      throw new GitHubRepositoryError("GitHub 工具请求失败或超时，请检查网络和本机工具", "GITHUB_NETWORK_ERROR", 502);
    }
  }
  async status() {
    try {
      const result = await this.#run(["--version"]);
      const version = result.stdout.match(/^gh version (\d+\.\d+\.\d+)/)?.[1] ?? null;
      if (result.status !== 0 || !version) throw new GitHubRepositoryError("GitHub 工具版本无法识别", "CLI_UNAVAILABLE", 503);
      return { available: true, version, authentication: "unknown" as const };
    } catch (error) {
      if (error instanceof GitHubRepositoryError && error.code === "CLI_NOT_FOUND") return { available: false, version: null, authentication: "unknown" as const };
      throw error;
    }
  }
  async repositories(pageInput: unknown = "1") {
    if (typeof pageInput !== "string" || !/^[1-9]\d{0,2}$/.test(pageInput) || Number(pageInput) > 100) throw new GitHubRepositoryError("仓库页码须为 1 到 100", "INVALID_PAGE");
    const page = Number(pageInput);
    const result = await this.#run(["api", "--hostname", "github.com", "--method", "GET", `user/repos?per_page=30&page=${page}&sort=updated`, "--jq", PROJECTION]);
    if (result.status !== 0) {
      // 只据内部错误信号分类，stdout/stderr 原文永不传给客户端或日志。
      const diagnostic = `${result.stderr}\n${result.stdout}`;
      if (/HTTP 401|authentication|gh auth login|not logged/i.test(diagnostic)) throw new GitHubRepositoryError("GitHub 尚未登录或登录已失效，请在本机完成登录后重试", "AUTH_REQUIRED", 403);
      if (/HTTP 403|HTTP 404|forbidden|permission/i.test(diagnostic)) throw new GitHubRepositoryError("GitHub 权限不足，无法读取仓库列表", "PERMISSION_DENIED", 403);
      throw new GitHubRepositoryError("GitHub 仓库请求失败，请检查网络后重试", "GITHUB_NETWORK_ERROR", 502);
    }
    let input: unknown;
    try { input = JSON.parse(result.stdout); } catch { throw new GitHubRepositoryError("GitHub 返回了无法识别的仓库数据", "GITHUB_INVALID_RESPONSE", 502); }
    if (!Array.isArray(input) || input.length > 30) throw new GitHubRepositoryError("GitHub 仓库数据格式异常", "GITHUB_INVALID_RESPONSE", 502);
    const repositories: GitHubRepository[] = input.map((raw: unknown) => {
      const value = raw as Partial<GitHubRepository> | null;
      if (!value || !positiveId(value.id) || !repositoryName(value.fullName) || value.name !== value.fullName.split("/")[1] ||
          (value.description !== null && (typeof value.description !== "string" || value.description.length > 4096)) || !["public", "private"].includes(value.visibility ?? "")) {
        throw new GitHubRepositoryError("GitHub 仓库数据格式异常", "GITHUB_INVALID_RESPONSE", 502);
      }
      return { id: value.id, name: value.name, fullName: value.fullName, description: value.description,
        visibility: value.visibility as "public" | "private", url: `https://github.com/${value.fullName}` };
    });
    for (const repo of repositories) this.#repositories.set(repo.id, repo);
    return { repositories, page, nextPage: repositories.length === 30 && page < 100 ? page + 1 : null };
  }
  async #readMappings(): Promise<GitHubMapping[]> {
    let raw: string;
    try { raw = await fs.readFile(this.#file, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw new GitHubRepositoryError("无法读取 GitHub 本地关联", "GITHUB_STORAGE_ERROR", 500); }
    try {
      const entries: unknown = JSON.parse(raw);
      if (!Array.isArray(entries) || entries.length > 10000) throw new Error();
      const seen = new Set<string>();
      return entries.map((entry) => {
        if (!entry || typeof entry.localProjectId !== "string" || seen.has(entry.localProjectId) || !positiveId(entry.repositoryId) || !repositoryName(entry.fullName) ||
            entry.url !== `https://github.com/${entry.fullName}` || typeof entry.updatedAt !== "string" || !Number.isFinite(Date.parse(entry.updatedAt))) throw new Error();
        seen.add(entry.localProjectId);
        return { localProjectId: entry.localProjectId, repositoryId: entry.repositoryId, fullName: entry.fullName, url: entry.url, updatedAt: entry.updatedAt };
      });
    } catch { throw new GitHubRepositoryError("GitHub 本地关联文件格式错误", "GITHUB_STORAGE_ERROR", 500); }
  }
  async getMappings() {
    await this.#saving;
    return { mappings: await this.#readMappings(), localProjects: await this.options.listLocalProjects() };
  }
  async putMapping(input: unknown) {
    const body = input as Record<string, unknown> | null;
    if (!body || Array.isArray(body) || Object.keys(body).sort().join(",") !== "fullName,localProjectId,repositoryId" || typeof body.localProjectId !== "string" || !positiveId(body.repositoryId) || !repositoryName(body.fullName)) throw new GitHubRepositoryError("关联参数无效", "INVALID_MAPPING");
    const repo = this.#repositories.get(body.repositoryId);
    if (!repo || repo.fullName !== body.fullName) throw new GitHubRepositoryError("请先读取仓库列表，再选择仓库进行关联", "INVALID_MAPPING");
    const localProjectId = body.localProjectId;
    const save = this.#saving.then(async () => {
      if (!(await this.options.listLocalProjects()).some((project) => project.id === localProjectId)) throw new GitHubRepositoryError("本地项目尚未登记或已移除", "UNREGISTERED_PROJECT");
      const mappings = await this.#readMappings();
      const mapping: GitHubMapping = { localProjectId, repositoryId: repo.id, fullName: repo.fullName, url: repo.url, updatedAt: new Date().toISOString() };
      const index = mappings.findIndex((entry) => entry.localProjectId === localProjectId);
      if (index === -1) mappings.push(mapping); else mappings[index] = mapping;
      if (mappings.length > 10000) throw new GitHubRepositoryError("本地关联数量超过上限", "INVALID_MAPPING");
      try {
        await fs.mkdir(path.dirname(this.#file), { recursive: true });
        const temporary = `${this.#file}.${randomUUID()}.tmp`;
        await fs.writeFile(temporary, JSON.stringify(mappings, null, 2), { mode: 0o600 });
        await fs.rename(temporary, this.#file);
      } catch { throw new GitHubRepositoryError("无法保存 GitHub 本地关联", "GITHUB_STORAGE_ERROR", 500); }
    });
    this.#saving = save.then(() => {}, () => {});
    await save;
    return this.getMappings();
  }
}
