import { storageLstat, storageFstat, storageIdentity, sameStorageIdentity } from './windows-safe-io.js';
import fs from "node:fs/promises";
import { EchoWorkflowResources } from "./echo-workflow-resources.js";
import type { FileHandle } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

export interface KnowledgeInitializerInput { parentDirectory: string; name: string }
export interface KnowledgeInitializerCreateInput extends KnowledgeInitializerInput { expectedPreviewHash: string }
export interface KnowledgeInitializationPlan {
  target: string;
  directories: string[];
  files: { path: string; content: string }[];
  previewHash: string;
  sourcePath: string;
  sourceHash: string;
  sourceVersion: string;
}
export interface KnowledgeInitializationResult {
  target: string;
  createdDirectories: string[];
  createdFiles: string[];
  sourceHash: string;
}
export class KnowledgeInitializerError extends Error {
  constructor(message: string, public code: string, public partialCreatedPaths: string[] = [], public target?: string) { super(message); }
}
const fail = (message: string, code: string): never => { throw new KnowledgeInitializerError(message, code); };
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
function segment(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 100 || value === "." || value === ".." || /[\x00-\x1f\x7f-\x9f/\\<>:"|?*]/.test(value) || /^[.]/.test(value) || /[.\s]$/.test(value) || /^\s/.test(value) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) return fail("知识库名称必须是单段合法目录名", "INVALID_NAME");
  return value;
}
function block(section: string, language: string): string {
  const expression = new RegExp("(?:^|\\n)```" + language + "\\n([\\s\\S]*?)\\n```(?:\\n|$)");
  const match = section.match(expression);
  if (!match || match[1]!.length > 16_384) return fail("知识库规则章节结构无法识别", "SOURCE_STRUCTURE_INVALID");
  return match[1]!;
}
function between(source: string, start: string, end: string): string {
  const offset = source.indexOf(start);
  const last = offset < 0 ? -1 : source.indexOf(end, offset + start.length);
  if (offset < 0 || last < 0 || source.indexOf(start, offset + start.length) >= 0) return fail("知识库规则章节缺失或重复", "SOURCE_STRUCTURE_INVALID");
  return source.slice(offset + start.length, last);
}
function derive(source: string) {
  const code = block(between(source, "## 目录结构\n", "## Step 1：识别记录类型\n"), "");
  const directories = new Set<string>();
  let parent = "";
  for (const line of code.split("\n")) {
    const match = line.match(/^( {0}| {2})(\S+\/)\s+→\s+(.+)$/);
    if (!match) return fail("知识库目录清单结构无法识别", "SOURCE_STRUCTURE_INVALID");
    const raw = match[2]!.slice(0, -1);
    const parts = raw.split("/");
    const placeholder = parts.indexOf("{项目名}");
    if (placeholder >= 0 && (raw !== "项目/{项目名}" || match[1] !== "")) return fail("目录占位符无法安全解析", "SOURCE_STRUCTURE_INVALID");
    const relative = (placeholder >= 0 ? parts.slice(0, placeholder) : parts).map(segment).join("/");
    if (!relative) return fail("知识库目录不能为空", "SOURCE_STRUCTURE_INVALID");
    let directory: string;
    if (match[1] === "") { directory = relative; parent = relative; }
    else { if (!parent || relative.includes("/")) return fail("知识库目录层级无法识别", "SOURCE_STRUCTURE_INVALID"); directory = `${parent}/${relative}`; }
    if (directories.has(directory)) return fail("知识库目录清单重复", "SOURCE_STRUCTURE_INVALID");
    directories.add(directory);
    // 仅解析源目录说明中明确列出的「子目录/ + 子目录/」。
    const inline = match[3]!.match(/（([^（）]+)）/);
    if (inline && inline[1]!.includes("/ + ")) {
      for (const child of inline[1]!.split(" + ")) {
        if (!child.endsWith("/") || child.slice(0, -1).includes("/")) return fail("目录说明中的子目录无法识别", "SOURCE_STRUCTURE_INVALID");
        directories.add(`${directory}/${segment(child.slice(0, -1))}`);
      }
    }
  }
  for (const required of ["想法库", "选题库", "来源资料", "关于我", "项目", "方案", "复盘", "分享", "认知", "决策", "操作", "_templates"]) {
    if (!directories.has(required)) return fail("知识库基础目录规则缺失", "SOURCE_STRUCTURE_INVALID");
  }
  if (!/^\| standard-doc \|[^\n]*\| `规范`/m.test(source)) return fail("规范目录来源规则缺失", "SOURCE_STRUCTURE_INVALID");
  directories.add("规范");
  const frontmatter = block(between(source, "### 2a — Frontmatter\n", "### 2b — 正文（按类型）\n"), "yaml");
  if (!frontmatter.startsWith("---\n") || !frontmatter.endsWith("\n---") || !["title:", "date:", "type:", "project:", "tags:", "status:"].every((field) => frontmatter.split("\n").some((line) => line.startsWith(field)))) return fail("空白记录模板结构无法识别", "SOURCE_STRUCTURE_INVALID");
  const update = block(between(source, "**project-update**：\n", "**project-pitfall**"), "markdown");
  if (!["## 本次更新内容", "## 技术决策", "## 下一步计划"].every((title) => update.includes(title))) return fail("项目更新模板结构无法识别", "SOURCE_STRUCTURE_INVALID");
  return { directories: [...directories].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b)), frontmatter, update };
}

/** 基础结构与空白模板初始化；只创建不存在的单个新库目录。 */
export class KnowledgeInitializer {
  constructor(private sourcePath = path.join(os.homedir(), ".codex", "skills", "obsidian-capture", "SKILL.md"), private readonly resources?: EchoWorkflowResources) {
    if (resources) this.sourcePath = resources.sourcePath("skills/obsidian-capture/SKILL.md");
  }
  private async readSource() {
    if (this.resources) {
      try { const bytes = await this.resources.read("skills/obsidian-capture/SKILL.md"); return { content: bytes.toString("utf8"), sourceHash: hash(bytes) }; }
      catch (cause) { return fail(cause instanceof Error ? cause.message : "发行规则来源不可用", "SOURCE_UNAVAILABLE"); }
    }
    if (!path.isAbsolute(this.sourcePath) || path.basename(this.sourcePath) !== "SKILL.md") return fail("规则来源必须是绝对路径的 SKILL.md", "SOURCE_INVALID");
    try {
      const before = await storageLstat(this.sourcePath);
      if (!before.isFile() || before.size > 256 * 1024) return fail("规则来源必须是 256 KiB 以内的普通文件", "SOURCE_INVALID");
      const handle = await fs.open(this.sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await storageFstat(handle);
        if (!stat.isFile() || stat.size > 256 * 1024 || !sameStorageIdentity(stat, before)) return fail("规则来源在读取前发生变化", "SOURCE_INVALID");
        const buffer = Buffer.alloc(256 * 1024 + 1);
        let total = 0;
        while (total < buffer.length) { const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null); if (!bytesRead) break; total += bytesRead; }
        if (total > 256 * 1024) return fail("规则来源超过读取上限", "SOURCE_INVALID");
        const content = buffer.subarray(0, total);
        return { content: content.toString("utf8"), sourceHash: hash(content) };
      } finally { await handle.close(); }
    } catch (error) { if (error instanceof KnowledgeInitializerError) throw error; return fail("知识库规则来源无法读取", "SOURCE_UNAVAILABLE"); }
  }
  private async parent(input: unknown) {
    if (typeof input !== "string" || !path.isAbsolute(input) || input.includes("\0") || path.normalize(input) !== input) return fail("请选择规范化的绝对父目录", "INVALID_PARENT");
    try {
      const stat = await storageLstat(input);
      if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(input) !== input) return fail("父目录必须是现存普通目录，不能包含符号链接", "PARENT_FORBIDDEN");
      return { path: input, ...storageIdentity(stat) };
    } catch (error) { if (error instanceof KnowledgeInitializerError) throw error; return fail("父目录不存在或不可访问", "PARENT_UNAVAILABLE"); }
  }
  async plan(input: KnowledgeInitializerInput): Promise<KnowledgeInitializationPlan> {
    if (!input || typeof input !== "object") return fail("初始化参数无效", "INVALID_INPUT");
    const name = segment(input.name);
    const parent = await this.parent(input.parentDirectory);
    const target = path.join(parent.path, name);
    try { await storageLstat(target); return fail("目标目录已存在，不能覆盖或合并", "TARGET_EXISTS"); }
    catch (error) { if (error instanceof KnowledgeInitializerError) throw error; if ((error as NodeJS.ErrnoException).code !== "ENOENT") return fail("无法检查目标目录", "TARGET_UNAVAILABLE"); }
    const source = await this.readSource();
    const templates = derive(source.content);
    const sourceVersion = `obsidian-capture@sha256:${source.sourceHash}`;
    const files = [
      { path: "README.md", content: `# 基础知识库\n\n本库只建立基础目录与空白模板。\n\n使用流程：资料进入 → 选择分类与关联页面 → 预览草稿 → 确认保存 → 搜索引用与巡检。\n\n规则来源版本：${sourceVersion}\n\n下一步：连接本库并选择允许读取的目录，按业务流程创建第一条记录。自动摄入、沉淀、巡检与备份需另行接入和授权。\n` },
      { path: "_templates/通用记录.md", content: `${templates.frontmatter}\n\n# <标题>\n\n<正文>\n` },
      { path: "_templates/项目更新.md", content: `${templates.frontmatter}\n\n${templates.update}\n` }
    ];
    const details = { target, directories: templates.directories, files, sourcePath: this.sourcePath, sourceHash: source.sourceHash, sourceVersion };
    return { ...details, previewHash: hash(JSON.stringify({ ...details, parentIdentity: storageIdentity(parent) })) };
  }
  protected async writeTemplate(handle: FileHandle, content: string) { await handle.writeFile(content); }
  async create(input: KnowledgeInitializerCreateInput): Promise<KnowledgeInitializationResult> {
    if (!input || typeof input.expectedPreviewHash !== "string" || !/^[a-f0-9]{64}$/.test(input.expectedPreviewHash)) return fail("创建前必须确认有效的预览版本", "PREVIEW_REQUIRED");
    const plan = await this.plan(input);
    const createdDirectories: string[] = [];
    const createdFiles: string[] = [];
    const partialCreatedPaths: string[] = [];
    try {
      if (plan.previewHash !== input.expectedPreviewHash) return fail("预览或规则来源已变化，请重新预览并确认", "PREVIEW_CHANGED");
      const initialParent = await this.parent(input.parentDirectory);
      if ((await this.readSource()).sourceHash !== plan.sourceHash) return fail("规则来源在创建前发生变化", "SOURCE_CHANGED");
      const currentParent = await this.parent(input.parentDirectory);
      if (!sameStorageIdentity(currentParent, initialParent)) return fail("父目录在创建前发生变化", "PARENT_CHANGED");
      await fs.mkdir(plan.target);
      partialCreatedPaths.push(plan.target);
      const targetStat = await storageLstat(plan.target);
      const checkTarget = async (relative = "") => {
        const checkedParent = await this.parent(input.parentDirectory);
        const current = await storageLstat(plan.target);
        if (!sameStorageIdentity(checkedParent, initialParent) || !sameStorageIdentity(current, targetStat) || !current.isDirectory() || current.isSymbolicLink() || await fs.realpath(path.join(plan.target, relative)) !== path.join(plan.target, relative)) return fail("创建期间目录边界发生变化", "TARGET_CHANGED");
      };
      for (const directory of plan.directories) {
        await checkTarget(path.dirname(directory) === "." ? "" : path.dirname(directory));
        const destination = path.join(plan.target, directory);
        await fs.mkdir(destination);
        createdDirectories.push(directory); partialCreatedPaths.push(destination);
      }
      for (const file of plan.files) {
        await checkTarget(path.dirname(file.path) === "." ? "" : path.dirname(file.path));
        const destination = path.join(plan.target, file.path);
        const handle = await fs.open(destination, "wx");
        createdFiles.push(file.path); partialCreatedPaths.push(destination);
        try { await this.writeTemplate(handle, file.content); }
        finally { await handle.close(); }
      }
      return { target: plan.target, createdDirectories, createdFiles, sourceHash: plan.sourceHash };
    } catch (error) {
      throw new KnowledgeInitializerError(error instanceof KnowledgeInitializerError ? error.message : "基础知识库创建未完成，请核对已创建路径；不会自动覆盖或回滚", error instanceof KnowledgeInitializerError ? error.code : (error as NodeJS.ErrnoException).code === "EEXIST" ? "TARGET_EXISTS" : "CREATE_FAILED", partialCreatedPaths, plan.target);
    }
  }
}
