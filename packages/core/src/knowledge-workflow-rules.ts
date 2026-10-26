import { storageLstat, storageFstat, sameStorageIdentity } from './windows-safe-io.js';
import fs from "node:fs/promises";
import { EchoWorkflowResources, EchoWorkflowResourceError } from "./echo-workflow-resources.js";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { INTAKE_INTENTS, INTAKE_DESTINATIONS, INTAKE_LAYERS, INTAKE_RAW_LEVELS, INTAKE_FEISHU_ACTIONS, INTAKE_SOURCE_TYPES, INTAKE_TARGET_CONTRACT, type KnowledgeIntakeRules } from "./knowledge-intake-types.js";

export const KNOWLEDGE_WORKFLOW_RULES = [
  { id: "obsidian-capture", name: "目录、模板与记录", purpose: "了解知识库结构、记录模板与确认写入流程。" },
  { id: "obsidian-intake", name: "资料分流与草稿", purpose: "判断资料去向，准备草稿、去重与关联建议。" },
  { id: "obsidian-wiki", name: "收件箱沉淀", purpose: "按新建、追加、链接或舍弃整理已选资料。" },
  { id: "obsidian-lint", name: "知识库巡检", purpose: "检查链接、孤立页与基础内容质量。" },
  { id: "obsidian-radar", name: "主动发现", purpose: "按信源与画像发现资料，了解分层能力与依赖。" }
] as const;
export type KnowledgeWorkflowId = typeof KNOWLEDGE_WORKFLOW_RULES[number]["id"];
export interface KnowledgeWorkflowRule {
  id: KnowledgeWorkflowId;
  name: string;
  purpose: string;
  sourcePath: string;
  readable: boolean;
  execution: "pending";
  sha256?: string;
  bytes?: number;
  error?: string;
}
export interface KnowledgeWorkflowDocument extends KnowledgeWorkflowRule { content: string }
export interface KnowledgeRuleCompanion {
  id: "writing-methodology";
  name: string;
  sourcePath: string;
  readable: boolean;
  sha256?: string;
  bytes?: number;
  error?: string;
}
export interface KnowledgeRuleCompanionDocument extends KnowledgeRuleCompanion { content: string }
export const KNOWLEDGE_RULE_MAX_BYTES = 256 * 1024;
export class KnowledgeWorkflowRuleError extends Error {
  constructor(message: string, readonly code: string, readonly status: 400 | 403 | 404 | 413 | 500) { super(message); }
}
const forbidden = (part: string) => /^(?:\.?hooks?(?:[._-].*)?|\.ssh|\.git|\.env(?:\..*)?)$/i.test(part) ||
  /credentials|secrets/i.test(part) || /^(?:token|auth)(?:[.-]|$)/i.test(part) || /\.(?:key|pem)$/i.test(part);

/** 固定五个流程来源，仅读取原规则；不执行脚本或连接私人知识库。 */
export class KnowledgeWorkflowRules {
  constructor(private readonly skillRoot = path.join(os.homedir(), ".codex", "skills"), private readonly home = os.homedir(), private readonly resources?: EchoWorkflowResources) {
    if (resources) this.skillRoot = path.join(resources.root, "skills");
  }
  /** 固定现役辅助规则，只读契约，不运行私人脚本或其网络/扫描分支。 */
  async readIntakeRules(): Promise<KnowledgeIntakeRules> {
    const base = this.resources ? path.join(this.resources.root, "router") : path.join(await fs.realpath(this.home), "Echo", "scripts", "obsidian_router");
    const texts: Record<string, string> = {}; const sources: KnowledgeIntakeRules["sources"] = [];
    for (const name of ["intake_judge.py", "normalize.py", "schema.py", "validate.py"]) {
      const target = path.join(base, name);
      if (this.resources) {
        const bytes = await this.resources.read(`router/${name}`);
        texts[name] = bytes.toString("utf8"); sources.push({ path: target, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length });
        continue;
      }
      if (await fs.realpath(target) !== target) throw new KnowledgeWorkflowRuleError("资料分流辅助来源包含符号链接", "INTAKE_RULE_PATH", 403);
      const file = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const before = await storageFstat(file);
        if (!before.isFile() || before.nlink !== 1 || before.size > KNOWLEDGE_RULE_MAX_BYTES) throw new KnowledgeWorkflowRuleError("资料分流辅助来源类型或大小不支持", "INTAKE_RULE_INVALID", 400);
        const bytes = await file.readFile(); const after = await storageFstat(file); const current = await storageLstat(target);
        if (bytes.length > KNOWLEDGE_RULE_MAX_BYTES || !sameStorageIdentity(before, current) || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || await fs.realpath(target) !== target) throw new KnowledgeWorkflowRuleError("资料分流辅助来源读取期间变化", "INTAKE_RULE_CHANGED", 400);
        texts[name] = bytes.toString("utf8"); sources.push({ path: target, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length });
      } finally { await file.close(); }
    }
    const literals = (value: string) => [...value.matchAll(/"([^"\r\n]+)"/g)].map(m => m[1]!).sort();
    for (const [key, values] of Object.entries({ JUDGE_INTENT_TYPE_VALUES: INTAKE_INTENTS, JUDGE_PRIMARY_DESTINATION_VALUES: INTAKE_DESTINATIONS, JUDGE_OBSIDIAN_LAYER_VALUES: INTAKE_LAYERS, JUDGE_RAW_LEVEL_VALUES: INTAKE_RAW_LEVELS, JUDGE_FEISHU_ACTION_VALUES: INTAKE_FEISHU_ACTIONS })) {
      const block = new RegExp(`${key}[^=]*=\\s*frozenset\\(\\[([\\s\\S]*?)\\]\\)`).exec(texts["normalize.py"]!);
      if (!block || JSON.stringify(literals(block[1]!)) !== JSON.stringify([...values].sort())) throw new KnowledgeWorkflowRuleError("资料分流辅助枚举与受控接口不一致", "INTAKE_RULE_CONTRACT", 400);
    }
    const types = /SourceType\s*=\s*Literal\[([\s\S]*?)\]/.exec(texts["schema.py"]!);
    if (!types || JSON.stringify(literals(types[1]!)) !== JSON.stringify([...INTAKE_SOURCE_TYPES].sort())) throw new KnowledgeWorkflowRuleError("资料类型契约已变化", "INTAKE_RULE_CONTRACT", 400);
    const prompt = /JUDGE_PROMPT\s*=\s*"""\\?\s*([\s\S]*?)"""/.exec(texts["intake_judge.py"]!)?.[1];
    const matrix = /_LAYER_FEISHU_MATRIX[^=]*=\s*\{([\s\S]*?)\n\}/.exec(texts["intake_judge.py"]!)?.[1];
    for (const [layer, actions] of Object.entries({ raw: ["none", "suggest_intake", "intake_ready"], note: ["none", "suggest_intake", "intake_ready"], compiled: ["none"], topic: ["none", "suggest_intake"], published: ["none"] })) {
      const block = new RegExp(`"${layer}"\\s*:\\s*frozenset\\(\\[([^\\]]*)\\]\\)`).exec(matrix ?? "");
      if (!block || JSON.stringify(literals(block[1]!)) !== JSON.stringify(actions.sort())) throw new KnowledgeWorkflowRuleError("资料分流层级矩阵已变化", "INTAKE_RULE_CONTRACT", 400);
    }
    const targetBlock = /CANDIDATE_TARGET_MAP[^=]*=\s*\{([\s\S]*?)\n\}/.exec(texts["validate.py"]!)?.[1];
    const targets = [...(targetBlock ?? "").matchAll(/\("([^"\n]+)"\s*,\s*"([^"\n]+)"\)\s*:\s*"([^"\n]+)"/g)].map(m => [m[1], m[2], m[3]]);
    const layerBlock = /LAYER_SHAPE_MATRIX[^=]*=\s*\{([\s\S]*?)\n\}/.exec(texts["validate.py"]!)?.[1];
    for (const layer of ["raw", "note", "compiled", "topic", "published"]) {
      const block = new RegExp(`"${layer}"\\s*:\\s*frozenset\\(\\[([^\\]]*)\\]\\)`).exec(layerBlock ?? "");
      if (!block || JSON.stringify(literals(block[1]!)) !== JSON.stringify(INTAKE_TARGET_CONTRACT.filter(row => row[0] === layer).map(row => row[1]).sort())) throw new KnowledgeWorkflowRuleError("资料分流层级形态矩阵已变化", "INTAKE_RULE_CONTRACT", 400);
    }
    if (!prompt || JSON.stringify(targets) !== JSON.stringify(INTAKE_TARGET_CONTRACT)) throw new KnowledgeWorkflowRuleError("资料分流辅助目录契约不完整或变化", "INTAKE_RULE_CONTRACT", 400);
    return { sources, judgmentPrompt: prompt.trim() };
  }
  private companionMetadata(): KnowledgeRuleCompanion {
    return { id: "writing-methodology", name: "写作规范", sourcePath: this.resources ? this.resources.sourcePath("writing-guidance.md") : path.join(this.home, "Obsidian", "PersonalWiki", "规范", "写作方法论.md"), readable: false };
  }
  async readCompanion(): Promise<KnowledgeRuleCompanionDocument> {
    const metadata = this.companionMetadata();
    if (this.resources) {
      const bytes = await this.resources.read("writing-guidance.md");
      return { ...metadata, name: "通用写作规范", readable: true, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), content: bytes.toString("utf8") };
    }
    try {
      const home = await fs.realpath(this.home);
      const resolved = await fs.realpath(metadata.sourcePath);
      if (resolved !== path.join(home, "Obsidian", "PersonalWiki", "规范", "写作方法论.md")) {
        throw new KnowledgeWorkflowRuleError("写作规范来源越过固定路径边界", "RULE_PATH_FORBIDDEN", 403);
      }
      const file = await fs.open(metadata.sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const before = await storageFstat(file);
        if (!before.isFile()) throw new KnowledgeWorkflowRuleError("写作规范必须是普通文件", "RULE_FILE_INVALID", 400);
        if (before.size > KNOWLEDGE_RULE_MAX_BYTES) throw new KnowledgeWorkflowRuleError("写作规范超过 256 KiB 读取上限", "RULE_TOO_LARGE", 413);
        const buffer = Buffer.alloc(KNOWLEDGE_RULE_MAX_BYTES + 1);
        let bytes = 0;
        while (bytes < buffer.length) {
          const read = await file.read(buffer, bytes, buffer.length - bytes, null);
          if (!read.bytesRead) break;
          bytes += read.bytesRead;
        }
        if (bytes > KNOWLEDGE_RULE_MAX_BYTES) throw new KnowledgeWorkflowRuleError("写作规范超过 256 KiB 读取上限", "RULE_TOO_LARGE", 413);
        const after = await storageFstat(file);
        const current = await storageLstat(metadata.sourcePath);
        if (!sameStorageIdentity(before, after) || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || !sameStorageIdentity(current, after) || !current.isFile() || await fs.realpath(metadata.sourcePath) !== resolved) {
          throw new KnowledgeWorkflowRuleError("写作规范读取期间发生变化，请重新读取", "RULE_CHANGED", 400);
        }
        const raw = buffer.subarray(0, bytes);
        let content: string;
        try { content = new TextDecoder("utf-8", { fatal: true }).decode(raw); }
        catch { throw new KnowledgeWorkflowRuleError("写作规范不是有效 UTF-8 文本", "RULE_CONTENT_INVALID", 400); }
        if (!content.trim()) throw new KnowledgeWorkflowRuleError("写作规范内容为空", "RULE_CONTENT_INVALID", 400);
        return { ...metadata, readable: true, bytes, sha256: createHash("sha256").update(raw).digest("hex"), content };
      } finally { await file.close(); }
    } catch (error) {
      if (error instanceof KnowledgeWorkflowRuleError) throw error;
      if (error instanceof EchoWorkflowResourceError) throw new KnowledgeWorkflowRuleError(error.message, "RULE_RESOURCE_UNAVAILABLE", 500);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new KnowledgeWorkflowRuleError("写作规范文件不存在", "RULE_MISSING", 404);
      throw new KnowledgeWorkflowRuleError("写作规范无法读取，请检查固定来源与本机权限", "RULE_UNREADABLE", 500);
    }
  }
  private definition(id: unknown) {
    const rule = KNOWLEDGE_WORKFLOW_RULES.find((rule) => rule.id === id);
    if (!rule) throw new KnowledgeWorkflowRuleError("未知知识流程，只支持已登记的五个规则来源", "UNKNOWN_WORKFLOW", 400);
    return rule;
  }
  private async source(id: unknown): Promise<KnowledgeWorkflowDocument> {
    const rule = this.definition(id);
    const sourcePath = path.join(this.skillRoot, rule.id, "SKILL.md");
    try {
      if (this.resources) {
        const bytes = await this.resources.read(`skills/${rule.id}/SKILL.md`);
        const content = bytes.toString("utf8");
        if (!/^---\r?\n[\s\S]+?\r?\n---(?:\r?\n|$)/.test(content)) throw new KnowledgeWorkflowRuleError("发行规则缺少说明头", "RULE_CONTENT_INVALID", 400);
        return { ...rule, sourcePath, readable: true, execution: "pending", bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), content };
      }
      const resolved = await fs.realpath(sourcePath);
      if (path.basename(resolved) !== "SKILL.md" || resolved.split(path.sep).some(forbidden)) {
        throw new KnowledgeWorkflowRuleError("规则来源指向敏感或操作钩子目录，已拒绝读取", "RULE_PATH_FORBIDDEN", 403);
      }
      const file = await fs.open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await storageFstat(file);
        if (!stat.isFile()) throw new KnowledgeWorkflowRuleError("规则来源必须是普通文件", "RULE_FILE_INVALID", 400);
        if (stat.size > KNOWLEDGE_RULE_MAX_BYTES) throw new KnowledgeWorkflowRuleError("规则文件超过 256 KiB 读取上限", "RULE_TOO_LARGE", 413);
        const buffer = Buffer.alloc(KNOWLEDGE_RULE_MAX_BYTES + 1);
        let bytes = 0;
        while (bytes < buffer.length) {
          const read = await file.read(buffer, bytes, buffer.length - bytes, null);
          if (!read.bytesRead) break;
          bytes += read.bytesRead;
        }
        if (bytes > KNOWLEDGE_RULE_MAX_BYTES) throw new KnowledgeWorkflowRuleError("规则文件超过 256 KiB 读取上限", "RULE_TOO_LARGE", 413);
        const raw = buffer.subarray(0, bytes);
        let content: string;
        try { content = new TextDecoder("utf-8", { fatal: true }).decode(raw); }
        catch { throw new KnowledgeWorkflowRuleError("规则文件不是有效 UTF-8 文本", "RULE_CONTENT_INVALID", 400); }
        if (!/^---\r?\n[\s\S]+?\r?\n---(?:\r?\n|$)/.test(content)) throw new KnowledgeWorkflowRuleError("规则文件缺少有效的技能说明头", "RULE_CONTENT_INVALID", 400);
        return { ...rule, sourcePath, readable: true, execution: "pending", bytes, sha256: createHash("sha256").update(raw).digest("hex"), content };
      } finally { await file.close(); }
    } catch (error) {
      if (error instanceof KnowledgeWorkflowRuleError) throw error;
      if (error instanceof EchoWorkflowResourceError) throw new KnowledgeWorkflowRuleError(error.message, "RULE_RESOURCE_UNAVAILABLE", 500);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new KnowledgeWorkflowRuleError("原规则文件不存在", "RULE_MISSING", 404);
      throw new KnowledgeWorkflowRuleError("原规则文件无法读取，请检查来源与本机权限", "RULE_UNREADABLE", 500);
    }
  }
  async list(): Promise<{ rules: KnowledgeWorkflowRule[]; companion: KnowledgeRuleCompanion }> {
    const rules = await Promise.all(KNOWLEDGE_WORKFLOW_RULES.map(async (rule) => {
      try { const { content: _, ...metadata } = await this.source(rule.id); return metadata; }
      catch (error) { return { ...rule, sourcePath: path.join(this.skillRoot, rule.id, "SKILL.md"), readable: false, execution: "pending" as const, error: error instanceof Error ? error.message : "规则读取失败" }; }
    }));
    let companion: KnowledgeRuleCompanion;
    try { const { content: _, ...metadata } = await this.readCompanion(); companion = metadata; }
    catch (error) { companion = { ...this.companionMetadata(), error: error instanceof Error ? error.message : "写作规范读取失败" }; }
    return { rules, companion };
  }
  read(id: unknown): Promise<KnowledgeWorkflowDocument> { return this.source(id); }
}
