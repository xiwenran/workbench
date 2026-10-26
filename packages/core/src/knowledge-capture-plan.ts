import { storageLstat, storageIdentity, sameStorageIdentity, safeIOEnvironment, type StorageIdentity } from './windows-safe-io.js';
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { CURRENT_CAPTURE_SOURCES } from "./knowledge-current-capture.js";
import type { KnowledgeConnection, KnowledgeLibrary } from "./knowledge-library.js";

export const CAPTURE_PLAN_TYPES = ["idea", "topic", "product-research", "project", "method", "insight", "decision", "standard-doc", "plan", "review", "operation", "article"] as const;
export interface CapturePlan {
  record_type: string; title: string; target_dir: string;
  concepts: { name: string; reason: string; source: string }[];
  related_pages: { path: string; title: string; score: number; reason: string }[]; next_step: string;
}
export interface CapturePlanPreview { planId: string; plan: CapturePlan; candidatePaths: string[]; source: "词频降级" | "确认概念"; suggestedDirectory?: string; suggestedName?: string }
export function captureConfirmedConcepts(value: unknown): { name: string; reason: string }[] {
  if (!Array.isArray(value) || value.length > 8) throw new Error("概念需为最多 8 项的名称与理由");
  const names = new Set<string>();
  return value.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).sort().join(",") !== "name,reason" || typeof item.name !== "string" || !item.name.trim() || item.name.length > 80 || typeof item.reason !== "string" || !item.reason.trim() || item.reason.length > 240 || /[\x00-\x1f\x7f]/.test(item.name + item.reason) || names.has(item.name.trim())) throw new Error("每项概念需为唯一名称与简短理由，不接受来源或其他字段");
    names.add(item.name.trim()); return { name: item.name.trim(), reason: item.reason.trim() };
  });
}
interface PlanCase { root: string; python: string; text: string; plan: CapturePlan; connection: KnowledgeConnection; candidates: { path: string; content: string }[]; createdAt: number; files: Map<string, string>; preview: CapturePlanPreview }
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
export function captureSuggestedName(title: string): string | undefined {
  if (!title || title.length > 120 || title === "." || title === ".." || /[\x00-\x1f\x7f/\\<>:"|?*]/.test(title) || /^\s|[.\s]$/.test(title) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(title)) return undefined;
  return title.endsWith(".md") ? title : `${title}.md`;
}
/** 原 plan/draft 只面对已授权、逐页选定的镜像；建议不构成写入授权。 */
export class KnowledgeCapturePlan {
  private cases = new Map<string, PlanCase>();
  private roots = new Map<string, StorageIdentity>();
  private pending = 0;
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private cleanupError: Error | undefined;
  constructor(private appDataDir: string, private library: KnowledgeLibrary, private sourceRoot = path.join(os.homedir(), "Echo"), private pythonCandidates = ["/opt/homebrew/bin/python3", "/usr/local/bin/python3.13", "/usr/local/bin/python3", "/usr/bin/python3"]) {}
  private execute(python: string, args: string[], cwd: string): Promise<string> {
    const bridge = "import sys,types,runpy; sys.modules['fcntl']=types.ModuleType('fcntl'); script=sys.argv.pop(1); sys.argv[0]=script; runpy.run_path(script,run_name='__main__')";
    const command = process.platform === 'win32' && args[0] !== '-c' ? ['-c', bridge, ...args] : args;
    return new Promise((resolve, reject) => execFile(python, ["-I", "-B", "-X", "utf8", ...command], { cwd, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, env: safeIOEnvironment() }, (error, stdout) => error ? reject(new Error("原捕获流程不可用，请检查 Python 3.10+、PyYAML 与来源版本")) : resolve(stdout)));
  }
  private async sources() {
    const result = new Map<string, Buffer>();
    for (const [name, hash] of Object.entries(CURRENT_CAPTURE_SOURCES)) {
      const file = path.join(this.sourceRoot, name);
      const stat = await storageLstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || await fs.realpath(file) !== file || stat.size > 1024 * 1024) throw new Error("捕获来源路径不安全");
      const bytes = await fs.readFile(file);
      if (sha(bytes) !== hash) throw new Error("捕获来源版本已变化，请重新核对原流程");
      result.set(name, bytes);
    }
    return result;
  }
  has(planId: string) { return this.cases.has(planId); }
  private async removeRoot(root: string) {
    const expected = this.roots.get(root);
    if (!expected || path.dirname(root) !== this.appDataDir || !path.basename(root).startsWith("capture-plan-") || await fs.realpath(root) !== root) throw new Error("捕获临时目录归属无法核验，未清理");
    const current = await storageLstat(root);
    if (!current.isDirectory() || current.isSymbolicLink() || !sameStorageIdentity(current, expected)) throw new Error("捕获临时目录已变化，未清理");
    await fs.rm(root, { recursive: true }); this.roots.delete(root);
  }
  async release(planId: string) {
    const value = this.cases.get(planId);
    if (value) { await this.removeRoot(value.root); this.cases.delete(planId); clearTimeout(this.timers.get(planId)); this.timers.delete(planId); }
  }
  async close() { for (const id of this.cases.keys()) await this.release(id); }
  async prepare(text: string, connection: KnowledgeConnection, input: { recordType: string; title: string; candidatePaths: string[]; planCategory?: string; concepts?: { name: string; reason: string }[] }): Promise<CapturePlanPreview> {
    if (this.cleanupError) throw this.cleanupError;
    for (const [id, value] of this.cases) if (Date.now() - value.createdAt > 10 * 60 * 1000) await this.release(id);
    if (this.cases.size + this.pending >= 32) throw new Error("捕获预览数量已满，请完成或取消已有预览");
    this.pending++;
    try { return await this.create(text, connection, input); }
    finally { this.pending--; }
  }
  private async create(text: string, connection: KnowledgeConnection, input: { recordType: string; title: string; candidatePaths: string[]; planCategory?: string; concepts?: { name: string; reason: string }[] }): Promise<CapturePlanPreview> {
    const concepts = input.concepts === undefined ? [] : captureConfirmedConcepts(input.concepts);
    if (!CAPTURE_PLAN_TYPES.includes(input.recordType as typeof CAPTURE_PLAN_TYPES[number]) || typeof input.title !== "string" || !input.title.trim() || input.title.length > 120 || !Array.isArray(input.candidatePaths) || input.candidatePaths.length > 8 || input.candidatePaths.some(value => typeof value !== "string") || new Set(input.candidatePaths).size !== input.candidatePaths.length || Buffer.byteLength(text) > 1024 * 1024) throw new Error("请选择原计划支持的记录类型、标题与最多 8 个候选页");
    if (input.recordType === "plan" && !["engineering_project", "content_product", "content_archive", "idea_or_decision", "historical_archive"].includes(input.planCategory ?? "")) throw new Error("请选择方案分类");
    await this.library.assertConnection(connection);
    const candidates: { path: string; content: string }[] = [];
    let size = 0;
    for (const candidate of input.candidatePaths) {
      const page = await this.library.read(candidate, connection);
      size += Buffer.byteLength(page.content);
      if (size > 2 * 1024 * 1024) throw new Error("所选候选页合计超过 2 MiB，请减少候选页");
      candidates.push({ path: page.path, content: page.content });
    }
    const originals = await this.sources();
    await fs.mkdir(this.appDataDir, { recursive: true });
    let python = "";
    for (const candidate of this.pythonCandidates) {
      try { if ((await this.execute(candidate, ["-c", "import sys,yaml; assert sys.version_info >= (3,10); print('ready')"], this.appDataDir)).trim() === "ready") { python = candidate; break; } } catch { /* 只尝试已知解释器，不降级流程。 */ }
    }
    if (!python) throw new Error("原捕获流程需要 Python 3.10+ 与 PyYAML，当前依赖不可用");
    const root = await fs.mkdtemp(path.join(this.appDataDir, "capture-plan-"));
    const identity = await storageLstat(root); this.roots.set(root, storageIdentity(identity));
    try {
    const files = new Map<string, string>();
    const write = async (name: string, content: string | Buffer) => { const file = path.join(root, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content, { flag: "wx", mode: 0o600 }); files.set(name, sha(content)); };
    for (const [name, bytes] of originals) await write(name, bytes);
    await fs.mkdir(path.join(root, "mirror"));
    for (const page of candidates) await write(`mirror/${page.path}`, page.content);
    await write("content.md", text);
    if (concepts.length) await write("concepts.json", JSON.stringify(concepts));
    const raw = await this.execute(python, [path.join(root, "scripts/obsidian_capture/capture.py"), "plan", "--vault", path.join(root, "mirror"), "--input", path.join(root, "content.md"), "--format", "json", "--type", input.recordType, "--title", input.title, ...(concepts.length ? ["--concepts-json", path.join(root, "concepts.json")] : []), ...(input.recordType === "plan" ? ["--plan-category", input.planCategory!] : [])], root);
    const plan = JSON.parse(raw) as CapturePlan;
    if (plan.record_type !== input.recordType || plan.title !== input.title || typeof plan.target_dir !== "string" || !Array.isArray(plan.concepts) || !Array.isArray(plan.related_pages) || plan.related_pages.some(page => !candidates.some(candidate => candidate.path === page.path)) || plan.concepts.some(concept => typeof concept.name !== "string" || typeof concept.reason !== "string" || concept.source !== (concepts.length ? "model" : "fallback") ) || concepts.length && JSON.stringify(plan.concepts.map(({ name, reason }) => ({ name, reason }))) !== JSON.stringify(concepts)) throw new Error("原捕获计划输出不符合契约");
    await write("plan.json", raw);
    const allowed = connection.allowedDirectories.some(dir => dir === "." || plan.target_dir === dir || plan.target_dir.startsWith(`${dir}/`));
    let suggestedDirectory: string | undefined;
    if (allowed) { try { await this.library.list(plan.target_dir, connection); suggestedDirectory = plan.target_dir; } catch (error) { if (!(error instanceof Error) || !("code" in error) || error.code !== "PATH_MISSING") throw error; } }
    const planId = randomUUID();
    const preview: CapturePlanPreview = { planId, plan, candidatePaths: candidates.map(page => page.path), source: concepts.length ? "确认概念" : "词频降级", suggestedDirectory, suggestedName: captureSuggestedName(plan.title) };
    const value: PlanCase = { root, python, text, plan, connection, candidates, createdAt: Date.now(), files, preview };
    await this.assert(value);
    this.cases.set(planId, value);
    const timer = setTimeout(() => { void this.release(planId).catch(error => { this.cleanupError = error instanceof Error ? error : new Error(String(error)); }); }, 10 * 60 * 1000);
    timer.unref(); this.timers.set(planId, timer);
    return preview;
    } catch (error) { await this.removeRoot(root); throw error; }
  }
  private async assert(value: PlanCase) {
    if (Date.now() - value.createdAt > 10 * 60 * 1000) throw new Error("捕获计划已过期，请重新生成");
    await this.library.assertConnection(value.connection);
    await this.sources();
    for (const [name, hash] of value.files) {
      const file = path.join(value.root, name);
      if (await fs.realpath(file) !== file || sha(await fs.readFile(file)) !== hash) throw new Error("捕获预览来源或正文已变化，请重新生成");
    }
    for (const candidate of value.candidates) if ((await this.library.read(candidate.path, value.connection)).content !== candidate.content) throw new Error("所选关联页已变化，请重新生成计划");
  }
  async draft(planId: string, text: string): Promise<{ text: string; preview: CapturePlanPreview }> {
    const value = this.cases.get(planId);
    if (!value || value.text !== text) throw new Error("捕获计划与完成稿不匹配，请重新生成计划");
    await this.assert(value);
    const draft = await this.execute(value.python, [path.join(value.root, "scripts/obsidian_capture/capture.py"), "draft", "--plan-json", path.join(value.root, "plan.json"), "--input", path.join(value.root, "content.md")], value.root);
    await this.assert(value);
    if (!draft.includes(text.trim())) throw new Error("原草稿未保留完整正文，停止交接");
    return { text: draft, preview: value.preview };
  }
}
