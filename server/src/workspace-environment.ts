import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

export class WorkspaceEnvironmentError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface EnvironmentFile { path: string; status: string }
export interface EnvironmentWorktree { path: string; branch: string; detached: boolean; current: boolean }
export interface EnvironmentSnapshot {
  cwd: string;
  git: boolean;
  changedFiles: number;
  insertions: number;
  deletions: number;
  files: EnvironmentFile[];
  branch: string;
  detached: boolean;
  upstream: string;
  ahead: number;
  behind: number;
  branches: string[];
  worktrees: EnvironmentWorktree[];
  primaryWorktree: string;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,80}$/;

export function parseShortstat(text: string): { insertions: number; deletions: number } {
  const insertions = Number(/(\d+) insertion/.exec(text)?.[1] ?? 0);
  const deletions = Number(/(\d+) deletion/.exec(text)?.[1] ?? 0);
  return { insertions, deletions };
}

export function parsePorcelain(text: string): EnvironmentFile[] {
  const files: EnvironmentFile[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const status = line.slice(0, 2);
    let file = line.slice(3);
    const renamed = file.split(" -> ");
    if (renamed.length === 2) file = renamed[1]!;
    if (file.startsWith('"') && file.endsWith('"')) file = file.slice(1, -1);
    files.push({ status: status.trim() || "?", path: file });
  }
  return files.slice(0, 200);
}

export function parseWorktrees(text: string, cwd: string): EnvironmentWorktree[] {
  const entries: EnvironmentWorktree[] = [];
  let current: Partial<EnvironmentWorktree> | null = null;
  const flush = () => {
    if (current?.path) entries.push({
      path: current.path,
      branch: current.branch || (current.detached ? "DETACHED" : ""),
      detached: !!current.detached,
      current: path.resolve(current.path) === path.resolve(cwd)
    });
    current = null;
  };
  for (const line of text.split("\n")) {
    if (line.startsWith("worktree ")) { flush(); current = { path: line.slice(9).trim() }; }
    else if (line.startsWith("branch ")) current && (current.branch = line.slice(7).trim().replace(/^refs\/heads\//, ""));
    else if (line === "detached") current && (current.detached = true);
  }
  flush();
  return entries;
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function git(cwd: string, args: string[], timeout = 15000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, timeout, maxBuffer: 2_000_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout: String(stdout), stderr: String(stderr) }));
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

async function gitText(cwd: string, args: string[], missing?: string): Promise<string> {
  try { return (await git(cwd, args)).stdout; }
  catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? "").trim();
    const stdout = String((error as { stdout?: string }).stdout ?? "").trim();
    if (missing !== undefined && /no upstream|unknown revision|ambiguous argument|not a git repository/i.test(`${stderr}\n${stdout}`)) return missing;
    throw new WorkspaceEnvironmentError(stderr || stdout || "Git 命令失败");
  }
}

async function realDirectory(cwd: string): Promise<string> {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd) || cwd.includes("\0")) throw new WorkspaceEnvironmentError("工作目录必须是绝对路径");
  try {
    const real = await fs.realpath(cwd);
    if (!(await fs.stat(real)).isDirectory()) throw new Error("not-directory");
    return real;
  } catch (error) {
    if (error instanceof WorkspaceEnvironmentError) throw error;
    throw new WorkspaceEnvironmentError("工作目录不存在", 404);
  }
}

async function allowedRoots(roots: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const root of roots) {
    if (typeof root !== "string" || !path.isAbsolute(root)) continue;
    try {
      const real = await fs.realpath(root);
      if ((await fs.stat(real)).isDirectory()) found.push(real);
    } catch { /* 未登记或已移动的目录不参与允许范围。 */ }
  }
  return found;
}

export async function resolveWorkspace(cwd: string, roots: string[]): Promise<string> {
  const real = await realDirectory(cwd);
  const allowed = await allowedRoots(roots);
  if (allowed.some((root) => inside(root, real))) return real;
  for (const root of allowed) {
    let listed = "";
    try { listed = (await git(root, ["worktree", "list", "--porcelain"])).stdout; } catch { continue; }
    if (parseWorktrees(listed, real).some((entry) => path.resolve(entry.path) === real)) return real;
  }
  throw new WorkspaceEnvironmentError("这个目录还没有登记到工作台", 403);
}

async function primaryWorktree(cwd: string): Promise<string> {
  const common = (await gitText(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
  return common.endsWith(`${path.sep}.git`) ? path.dirname(common) : cwd;
}

export async function readEnvironment(cwd: string, roots: string[]): Promise<EnvironmentSnapshot> {
  const real = await resolveWorkspace(cwd, roots);
  let top = "";
  try { top = (await git(real, ["rev-parse", "--show-toplevel"])).stdout.trim(); } catch { top = ""; }
  if (!top) return { cwd: real, git: false, changedFiles: 0, insertions: 0, deletions: 0, files: [], branch: "", detached: false, upstream: "", ahead: 0, behind: 0, branches: [], worktrees: [], primaryWorktree: "" };
  const [porcelain, unstaged, staged, branchText, upstreamText, counts, branchesText, worktreeText, primary] = await Promise.all([
    gitText(real, ["status", "--porcelain=v1", "-uall"]),
    gitText(real, ["diff", "--shortstat"]),
    gitText(real, ["diff", "--cached", "--shortstat"]),
    gitText(real, ["branch", "--show-current"]),
    gitText(real, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], ""),
    gitText(real, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], ""),
    gitText(real, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]),
    gitText(real, ["worktree", "list", "--porcelain"]),
    primaryWorktree(real)
  ]);
  const files = parsePorcelain(porcelain);
  const additions = parseShortstat(unstaged);
  const cached = parseShortstat(staged);
  const [ahead, behind] = counts.trim().split(/\s+/).map((value) => Number(value) || 0);
  const branch = branchText.trim();
  return {
    cwd: real, git: true, changedFiles: files.length,
    insertions: additions.insertions + cached.insertions, deletions: additions.deletions + cached.deletions,
    files, branch, detached: !branch, upstream: upstreamText.trim().replace(/^origin\//, ""),
    ahead: ahead || 0, behind: behind || 0,
    branches: branchesText.split("\n").map((item) => item.trim()).filter(Boolean),
    worktrees: parseWorktrees(worktreeText, real), primaryWorktree: primary
  };
}

function branchName(value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value) || value.includes("..") || value.endsWith("/") || value.endsWith(".")) {
    throw new WorkspaceEnvironmentError("名称无效");
  }
  return value;
}

export async function commitWorkspace(cwd: string, roots: string[], message: unknown): Promise<string> {
  const real = await resolveWorkspace(cwd, roots);
  if (typeof message !== "string" || message.trim().length < 1 || message.trim().length > 200 || /[\u0000-\u001F\u007F]/.test(message)) {
    throw new WorkspaceEnvironmentError("提交说明需为 1 至 200 个字符，且不能包含控制字符");
  }
  await gitText(real, ["add", "-A"]);
  try { return (await git(real, ["commit", "-m", message.trim()])).stdout.trim(); }
  catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? "").trim();
    throw new WorkspaceEnvironmentError(stderr || "提交失败");
  }
}

export async function pushWorkspace(cwd: string, roots: string[]): Promise<string> {
  const real = await resolveWorkspace(cwd, roots);
  try { return (await git(real, ["push"], 60000)).stdout.trim() || "推送已完成"; }
  catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? "").trim();
    throw new WorkspaceEnvironmentError(stderr || "推送失败");
  }
}

export async function switchBranch(cwd: string, roots: string[], branch: unknown): Promise<void> {
  const real = await resolveWorkspace(cwd, roots);
  const name = branchName(branch, BRANCH);
  const heads = (await gitText(real, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])).split("\n").map((item) => item.trim());
  if (!heads.includes(name)) throw new WorkspaceEnvironmentError("只能切换到当前仓库已有的本地分支");
  try { await git(real, ["switch", name]); }
  catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? "").trim();
    throw new WorkspaceEnvironmentError(stderr || "切换分支失败");
  }
}

export async function addWorktree(cwd: string, roots: string[], name: unknown): Promise<string> {
  const real = await resolveWorkspace(cwd, roots);
  const branch = branchName(name, NAME);
  const primary = await primaryWorktree(real);
  const destination = path.join(path.dirname(primary), branch);
  if (await fs.stat(destination).then(() => true, () => false)) throw new WorkspaceEnvironmentError("同名工作树目录已存在");
  try { await git(real, ["worktree", "add", "-b", branch, destination]); }
  catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? "").trim();
    throw new WorkspaceEnvironmentError(stderr || "创建工作树失败");
  }
  return destination;
}

export async function removeWorktree(cwd: string, roots: string[], target: unknown, force: unknown): Promise<void> {
  const real = await resolveWorkspace(cwd, roots);
  if (typeof target !== "string" || !path.isAbsolute(target)) throw new WorkspaceEnvironmentError("工作树路径无效");
  const listed = parseWorktrees(await gitText(real, ["worktree", "list", "--porcelain"]), real);
  const destination = await realDirectory(target);
  if (!listed.some((entry) => path.resolve(entry.path) === destination)) throw new WorkspaceEnvironmentError("只能移除当前仓库已登记的工作树", 403);
  const primary = await primaryWorktree(real);
  if (destination === primary) throw new WorkspaceEnvironmentError("不能删除仓库主工作树", 403);
  if (destination === real) throw new WorkspaceEnvironmentError("不能删除当前工作树", 403);
  const args = ["worktree", "remove", ...(force === true ? ["--force"] : []), destination];
  try { await git(real, args); }
  catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? "").trim();
    if (/contains modified or untracked|not empty/i.test(stderr) && force !== true) throw new WorkspaceEnvironmentError("该工作树包含未提交变更。强制移除会使这些变更丢失。", 409);
    throw new WorkspaceEnvironmentError(stderr || "移除工作树失败");
  }
}

export async function openWorkspace(cwd: string, roots: string[], target: unknown): Promise<void> {
  const real = await resolveWorkspace(cwd, roots);
  if (process.platform !== "darwin") throw new WorkspaceEnvironmentError("目前只支持在 macOS 上打开");
  const apps: Record<string, string[]> = {
    cursor: ["-a", "Cursor", real],
    vscode: ["-a", "Visual Studio Code", real],
    terminal: ["-a", "Terminal", real],
    finder: [real]
  };
  if (typeof target !== "string" || !apps[target]) throw new WorkspaceEnvironmentError("打开方式无效");
  await new Promise<void>((resolve, reject) => {
    execFile("open", apps[target]!, { timeout: 10000 }, (error, _stdout, stderr) => {
      if (error) reject(new WorkspaceEnvironmentError(String(stderr || "没有打开对应应用").trim()));
      else resolve();
    });
  });
}
