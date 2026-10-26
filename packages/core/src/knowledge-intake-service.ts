import { storageLstat, storageIdentity, sameStorageIdentity, currentStorageIdentity } from './windows-safe-io.js';
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { KnowledgeLibrary, type KnowledgeAppendTarget, type KnowledgeConnection } from "./knowledge-library.js";
import { KnowledgeWorkflowRules } from "./knowledge-workflow-rules.js";
import { saveProjectTextContent, readProjectKnowledgeIntake, writeProjectKnowledgeIntake, listProjectKnowledgeIntake, saveProjectIntakeDraft } from "./project-content-store.js";
import { KNOWLEDGE_INTAKE_LIMITS, INTAKE_SOURCE_TYPES, INTAKE_INTENTS, INTAKE_DESTINATIONS, INTAKE_LAYERS, INTAKE_RAW_LEVELS, INTAKE_FEISHU_ACTIONS, type KnowledgeIntakeBinding, type KnowledgeIntakeContext, type KnowledgeIntakeFileIdentity, type KnowledgeIntakeProvider, type KnowledgeIntakeResult, type KnowledgeIntakeRules, type KnowledgeIntakeRun, type KnowledgeIntakeSaveResult, type KnowledgeIntakeStoredRun } from "./knowledge-intake-types.js";

import { publicUrl } from "./social-research/http.js";
import type { KnowledgeUrlSource } from "./knowledge-intake-types.js";
import { readKnowledgeUrlSource } from "./knowledge-url-source.js";

export class KnowledgeIntakeError extends Error {
  constructor(message: string, readonly code: string, readonly status: 400 | 403 | 409 | 413 | 500 = 400) { super(message); }
}
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const fail = (message: string, code: string, status: KnowledgeIntakeError["status"] = 400): never => { throw new KnowledgeIntakeError(message, code, status); };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function fields(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== [...keys].sort().join(",")) return fail("资料收件字段无效", "INVALID_INTAKE_REQUEST");
  return value as Record<string, unknown>;
}
function binding(value: Record<string, unknown>): KnowledgeIntakeBinding {
  if (typeof value.projectId !== "string" || !value.projectId || value.projectId.length > 200 || typeof value.runId !== "string" || !uuid.test(value.runId)) return fail("请选择项目与资料记录", "INVALID_INTAKE_REQUEST");
  return { projectId: value.projectId, runId: value.runId };
}
const same = sameStorageIdentity;
const identity = (file: KnowledgeAppendTarget): KnowledgeIntakeFileIdentity => ({ ...file.identity, parent: file.parentIdentity, root: file.rootIdentity });
const sameFile = (a: KnowledgeIntakeFileIdentity, b: KnowledgeIntakeFileIdentity) => same(a,b) && same(a.parent,b.parent) && same(a.root,b.root);
/** Hash the fixed-order host snapshot, never a client-supplied hash or model result. */
export function knowledgeIntakeInputHash(context: Omit<KnowledgeIntakeContext, "inputSha256">): string {
  return hash(JSON.stringify({ projectId: context.binding.projectId, runId: context.binding.runId, sourceText: context.sourceText, sourceUrl: context.sourceUrl, ...(context.source ? { source: context.source } : {}), intent: context.intent, requestFeishuSuggestion: context.requestFeishuSuggestion, connection: context.connection, references: context.references, rules: context.rules }));
}

/** 单资料只读分流；只有独立明确确认才能保存项目草稿，永不写知识库。 */
export class KnowledgeIntakeService {
  private locks = new Set<string>();
  constructor(private library: KnowledgeLibrary, private rules: KnowledgeWorkflowRules, private project: (id: string) => Promise<{ path: string; status?: string }>, private provider: KnowledgeIntakeProvider, private now = Date.now, private readUrlSource = readKnowledgeUrlSource, private readFeishuSource?: (url:string)=>Promise<import("./lark-document-types.js").LarkCloudSource>) {}
  private async projectPath(projectId: string) {
    const project = await this.project(projectId);
    if (project.status === "missing" || !path.isAbsolute(project.path) || await fs.realpath(project.path) !== project.path) return fail("资料项目不存在或包含符号链接", "PROJECT_UNAVAILABLE", 403);
    return project.path;
  }
  private async locked<T>(key: string, action: () => Promise<T>): Promise<T> {
    if (this.locks.has(key)) return fail("资料记录正在处理，请等待", "INTAKE_BUSY", 409);
    this.locks.add(key); try { return await action(); } finally { this.locks.delete(key); }
  }
  private async allRules(): Promise<KnowledgeIntakeRules> {
    const auxiliary = await this.rules.readIntakeRules(); const main = await this.rules.read("obsidian-intake"); const companion = await this.rules.readCompanion();
    if (!main.readable || !main.sha256 || !main.bytes || !companion.readable || !companion.sha256 || !companion.bytes) return fail("资料分流规则或写作规范不可确认", "INTAKE_RULE_UNAVAILABLE", 403);
    return { judgmentPrompt: auxiliary.judgmentPrompt, sources: [...auxiliary.sources, { path: main.sourcePath, sha256: main.sha256, bytes: main.bytes }, { path: companion.sourcePath, sha256: companion.sha256, bytes: companion.bytes }] };
  }
  private validateRecord(record: KnowledgeIntakeStoredRun, input: KnowledgeIntakeBinding) {
    if (!record || record.run?.version !== 1 || record.run.id !== input.runId || record.run.projectId !== input.projectId || record.context?.binding?.runId !== input.runId || record.context.binding.projectId !== input.projectId || !record.projectIdentity || !record.referenceIdentities || !Array.isArray(record.context.references) || !record.context.rules || record.run.inputSha256 !== record.context.inputSha256 || knowledgeIntakeInputHash(record.context) !== record.context.inputSha256 || record.run.sourceText !== record.context.sourceText || record.run.sourceUrl !== record.context.sourceUrl || JSON.stringify(record.run.source) !== JSON.stringify(record.context.source) || record.context.source && (record.context.source.body !== record.context.sourceText || record.context.source.sha256 !== hash(record.context.sourceText) || record.context.source.originalUrl !== record.context.sourceUrl) || record.run.intent !== record.context.intent || record.run.requestFeishuSuggestion !== record.context.requestFeishuSuggestion || JSON.stringify(record.run.referencePaths) !== JSON.stringify(record.context.references.map(r => r.path))) return fail("分流记录损坏或归属不匹配", "INTAKE_RECORD_INVALID", 500);
    if (record.run.result && (record.run.reviewHash !== hash(JSON.stringify(record.run.result)) || !record.run.message)) return fail("分流结果摘要或来源不匹配", "INTAKE_RECORD_INVALID", 500);
    if (record.run.savedDraft && (!uuid.test(record.run.savedDraft.id) || !record.run.result || record.run.savedDraft.expectedSha256 !== hash(record.run.result.draftMarkdown) || !["saving", "saved", "unverified"].includes(record.run.savedDraft.status) || record.run.savedDraft.item && record.run.savedDraft.item.id !== record.run.savedDraft.id)) return fail("分流草稿预留身份或摘要无效", "INTAKE_RECORD_INVALID", 500);
    if (process.platform === 'win32' && (!currentStorageIdentity(record.projectIdentity) || Object.values(record.referenceIdentities).some(v => !currentStorageIdentity(v) || !currentStorageIdentity(v.parent) || !currentStorageIdentity(v.root)))) return fail('Windows 分流身份来自旧数字记录，请重新生成分流预览；原草稿保留', 'WINDOWS_IDENTITY_REFRESH_REQUIRED', 409);
  }
  private async load(input: KnowledgeIntakeBinding) {
    const projectPath = await this.projectPath(input.projectId); const record = await readProjectKnowledgeIntake(projectPath, input.runId); this.validateRecord(record, input);
    if (!same(await storageLstat(projectPath), record.projectIdentity)) return fail("资料项目身份已变化", "PROJECT_CHANGED", 409);
    return record;
  }
  private async persist(record: KnowledgeIntakeStoredRun) { await writeProjectKnowledgeIntake(await this.projectPath(record.run.projectId), record.run.id, record, this.library.storagePython); }
  private async frozen(record: KnowledgeIntakeStoredRun) {
    if (record.run.state === "stale") return fail("资料记录已失效，请重新开始", "INTAKE_STALE", 409);
    await this.library.assertConnection(record.context.connection);
    if (!same(await storageLstat(await this.projectPath(record.run.projectId)), record.projectIdentity)) return fail("资料项目身份已变化", "PROJECT_CHANGED", 409);
    if (JSON.stringify(await this.allRules()) !== JSON.stringify(record.context.rules)) return fail("资料分流规则来源已变化，请重新开始", "INTAKE_RULE_CHANGED", 409);
    for (const reference of record.context.references) {
      const current = await this.library.snapshotAppendTarget(reference.path, record.context.connection);
      if (!sameFile(identity(current), record.referenceIdentities[reference.path]!) || hash(current.bytes) !== reference.sha256) return fail("所选参考页已变化，请重新生成建议", "REFERENCE_CHANGED", 409);
    }
    const current = await this.load(record.context.binding);
    if (current.run.threadId !== record.run.threadId || current.run.message?.sha256 !== record.run.message?.sha256) return fail("资料运行记录已变化", "INTAKE_RECORD_CHANGED", 409);
  }
  async context(input: KnowledgeIntakeBinding): Promise<KnowledgeIntakeContext> { const record = await this.load(input); await this.frozen(record); return structuredClone(record.context); }
  /** 仅供宿主雷达传入已取得的冻结正文；HTTP 普通收件不暴露来源对象参数。 */
  async snapshotSource(projectId: string, source: KnowledgeUrlSource, intent: string, expectedConnection: KnowledgeConnection): Promise<KnowledgeIntakeRun> {
    if (source.kind !== "public_url" || hash(source.body) !== source.sha256 || !/^[a-f0-9]{64}$/.test(source.responseSha256) || !Number.isFinite(Date.parse(source.retrievedAt))) return fail("雷达来源校验失败", "INVALID_RADAR_SOURCE");
    publicUrl(source.originalUrl); publicUrl(source.finalUrl);
    return this.snapshotValue({ projectId, sourceText: source.body, sourceUrl: source.originalUrl, intent, requestFeishuSuggestion: false, referencePaths: [] }, structuredClone(source), expectedConnection);
  }
  async snapshot(value: unknown): Promise<KnowledgeIntakeRun> { return this.snapshotValue(value); }
  private async snapshotValue(value: unknown, frozenSource?: KnowledgeUrlSource, expectedConnection?: KnowledgeConnection): Promise<KnowledgeIntakeRun> {
    const body = fields(value, ["projectId", "sourceText", "sourceUrl", "intent", "requestFeishuSuggestion", "referencePaths"]);
    if (typeof body.sourceText !== "string") return fail("资料正文格式无效", "INVALID_INTAKE_REQUEST");
    if (!body.sourceText.trim() && !body.sourceUrl) return fail("请提供资料正文或公开来源链接", "SOURCE_BODY_REQUIRED");
    if (typeof body.projectId !== "string" || !body.projectId || body.projectId.length > 200 || typeof body.intent !== "string" || body.intent.length > 4000 || typeof body.requestFeishuSuggestion !== "boolean" || !Array.isArray(body.referencePaths) || body.referencePaths.length > KNOWLEDGE_INTAKE_LIMITS.references || body.referencePaths.some(p => typeof p !== "string") || new Set(body.referencePaths).size !== body.referencePaths.length) return fail("资料收件参数无效", "INVALID_INTAKE_REQUEST");
    if (body.sourceUrl !== null) {
      if (typeof body.sourceUrl !== "string" || !body.sourceUrl || body.sourceUrl.length > 4000 || /\s|[\x00-\x1f\x7f]/.test(body.sourceUrl)) return fail("来源链接需要 HTTP(S) 地址", "INVALID_SOURCE_URL");
      let url: URL; try { url = new URL(body.sourceUrl); } catch { return fail("来源链接格式无效", "INVALID_SOURCE_URL"); }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return fail("来源链接仅允许不含认证信息的 HTTP(S) 地址", "INVALID_SOURCE_URL");
    }
    if (Buffer.byteLength(body.sourceText) > KNOWLEDGE_INTAKE_LIMITS.contextBytes) return fail("资料正文超过 128 KiB", "INTAKE_TOO_LARGE", 413);
    const projectPath = await this.projectPath(body.projectId); const status = await this.library.status();
    if (!status.connection?.enabled || !status.health.ok || status.connection.readonly !== true) return fail("需要有效的只读知识连接", "KNOWLEDGE_UNAVAILABLE", 403);
    if (expectedConnection) {
      await this.library.assertConnection(expectedConnection);
      if (JSON.stringify(status.connection) !== JSON.stringify(expectedConnection)) return fail("雷达资料的知识库授权已变化", "RADAR_CONNECTION_CHANGED", 409);
    }
    let source: KnowledgeIntakeContext["source"] = frozenSource;
    if (!body.sourceText.trim()) {
      try {
        const url = new URL(body.sourceUrl as string);
        const feishu = /(?:^|\.)(?:feishu\.cn|larksuite\.com)$/.test(url.hostname);
        if (feishu) {
          if (!this.readFeishuSource) throw new Error("飞书文档连接不可用，请先配置已有飞书连接");
          source = await this.readFeishuSource(body.sourceUrl as string);
          if (source.body === undefined || source.sha256 !== hash(source.body) || Buffer.byteLength(source.body) > KNOWLEDGE_INTAKE_LIMITS.contextBytes) throw new Error("飞书资料正文不完整或超过收件限制");
          // 保留本人原 URL；规范 URL 和解析后的文档身份保存在来源对象。
          source = {...source,originalUrl:body.sourceUrl as string};
        } else source = await this.readUrlSource(body.sourceUrl as string, undefined, this.now);
      }
      catch (error) { return fail(`资料读取失败：${error instanceof Error ? error.message : String(error)}`, "SOURCE_FETCH_FAILED"); }
    }
    const sourceText = source?.body ?? body.sourceText;
    const references: KnowledgeIntakeContext["references"] = []; const referenceIdentities: KnowledgeIntakeStoredRun["referenceIdentities"] = {}; const files: KnowledgeIntakeFileIdentity[] = [];
    for (const referencePath of body.referencePaths as string[]) {
      const ref = await this.library.snapshotAppendTarget(referencePath, status.connection); const file = identity(ref);
      if (files.some(other => same(file, other))) return fail("参考页不能指向同一文件", "REFERENCE_DUPLICATE");
      files.push(file); references.push({ path: ref.path, content: ref.content, sha256: hash(ref.bytes) }); referenceIdentities[ref.path] = file;
    }
    if (Buffer.byteLength(JSON.stringify({ sourceText, sourceUrl: body.sourceUrl, source, intent: body.intent, references })) > KNOWLEDGE_INTAKE_LIMITS.contextBytes) return fail("资料与参考合计超过 128 KiB，请缩小范围", "INTAKE_TOO_LARGE", 413);
    const rules = await this.allRules();
    const item = await saveProjectTextContent(projectPath, { title: "资料收件记录", text: "# 资料收件记录\n\n本记录仅保存分流建议；知识库未写入。\n" });
    const context: KnowledgeIntakeContext = { binding: { projectId: body.projectId, runId: item.id }, inputSha256: "", ...(source ? { source } : {}), sourceText, sourceUrl: body.sourceUrl as string | null, intent: body.intent, requestFeishuSuggestion: body.requestFeishuSuggestion, connection: status.connection, references, rules };
    context.inputSha256 = knowledgeIntakeInputHash(context);
    const run: KnowledgeIntakeRun = { ...(source ? { source } : {}), version: 1, id: item.id, projectId: body.projectId, createdAt: new Date(this.now()).toISOString(), state: "prepared", inputSha256: context.inputSha256, sourceText: context.sourceText, sourceUrl: context.sourceUrl, intent: context.intent, requestFeishuSuggestion: context.requestFeishuSuggestion, referencePaths: references.map(r => r.path) };
    const stat = await storageLstat(projectPath); const record: KnowledgeIntakeStoredRun = { run, context, projectIdentity: storageIdentity(stat), referenceIdentities };
    await this.persist(record); await this.frozen(record); return structuredClone(run);
  }
  async start(value: unknown) {
    const body = fields(value, ["projectId", "runId", "cwd"]); const input = binding(body);
    if (typeof body.cwd !== "string" || !path.isAbsolute(body.cwd) || body.cwd !== await this.projectPath(input.projectId)) return fail("资料会话必须使用所属项目工作目录", "INTAKE_CWD_MISMATCH", 403);
    return this.locked(input.runId, async () => {
      const record = await this.load(input); if (!["prepared", "suggesting"].includes(record.run.state)) return fail("此资料已有结果，请重开报告", "INTAKE_INACTIVE", 409); await this.frozen(record);
      const result = await this.provider.startPreparation({ ...input, cwd: body.cwd as string });
      if (result.thread.cwd !== body.cwd || result.link.threadId !== result.thread.id || record.run.threadId && record.run.threadId !== result.thread.id) return fail("资料会话归属不匹配", "INTAKE_THREAD_CHANGED", 409);
      record.run.threadId = result.thread.id; record.run.state = "suggesting"; await this.persist(record);
      return { ...result, requestId: input.runId, intent: "请依据已冻结资料正文、整理要求和显式参考，输出完整资料分流 JSON；本轮仅建议。" };
    });
  }
  parseResult(text: string, record: KnowledgeIntakeStoredRun): KnowledgeIntakeResult {
    if (Buffer.byteLength(text) > KNOWLEDGE_INTAKE_LIMITS.resultBytes) return fail("AI 报告超过 256 KiB，未截断或保存", "RESULT_TOO_LARGE", 413);
    let raw: unknown; try { raw = JSON.parse(text); } catch { return fail("AI 最终回复不是完整 JSON，请在原会话重新生成", "RESULT_INVALID_JSON"); }
    const top = fields(raw, ["runId", "inputSha256", "sourceType", "title", "summary", "judgment", "targetDirectory", "draftMarkdown", "dedupe", "associations", "feishuSuggestion", "nextSteps"]);
    if (top.runId !== record.run.id || top.inputSha256 !== record.context.inputSha256) return fail("AI 报告与冻结资料不匹配", "RESULT_SOURCE_MISMATCH");
    const judgment = fields(top.judgment, ["intent_type", "primary_destination", "obsidian_layer", "raw_level", "feishu_action", "needs_user_confirmation", "should_reject_or_ask", "decision_basis"]);
    for (const [key, values] of Object.entries({ intent_type: INTAKE_INTENTS, primary_destination: INTAKE_DESTINATIONS, obsidian_layer: INTAKE_LAYERS, raw_level: INTAKE_RAW_LEVELS, feishu_action: INTAKE_FEISHU_ACTIONS })) if (!(values as readonly unknown[]).includes(judgment[key])) return fail("AI 判定枚举无效", "RESULT_INVALID_JUDGMENT");
    if (typeof judgment.needs_user_confirmation !== "boolean" || typeof judgment.should_reject_or_ask !== "boolean" || typeof judgment.decision_basis !== "string" || !judgment.decision_basis.trim() || judgment.decision_basis.length > 1000) return fail("AI 判定说明或确认字段无效", "RESULT_INVALID_JUDGMENT");
    const allowed: Record<string, readonly unknown[]> = { raw: INTAKE_FEISHU_ACTIONS, note: INTAKE_FEISHU_ACTIONS, compiled: ["none"], topic: ["none", "suggest_intake"], published: ["none"], none: INTAKE_FEISHU_ACTIONS };
    if (!allowed[String(judgment.obsidian_layer)]!.includes(judgment.feishu_action)) return fail("AI 判定层级与飞书建议不一致", "RESULT_INVALID_JUDGMENT");
    if (!(INTAKE_SOURCE_TYPES as readonly unknown[]).includes(top.sourceType) || ["title", "summary", "targetDirectory", "draftMarkdown", "feishuSuggestion"].some(key => typeof top[key] !== "string") || !(top.title as string).trim() || !(top.summary as string).trim() || (top.title as string).length > 200 || (top.summary as string).length > 4000) return fail("AI 报告正文无效", "RESULT_INVALID_REPORT");
    if (!record.context.requestFeishuSuggestion && (judgment.feishu_action !== "none" || top.feishuSuggestion !== "" || ["feishu", "both"].includes(String(judgment.primary_destination)))) return fail("未选飞书建议，AI 报告越过显式意图", "RESULT_FEISHU_UNREQUESTED");
    if (judgment.feishu_action === "none" && top.feishuSuggestion !== "") return fail("无飞书动作时建议应为空", "RESULT_INVALID_JUDGMENT");
    const dedupe = fields(top.dedupe, ["status", "referencePaths", "reason"]); const selected = new Set(record.run.referencePaths);
    const refPaths = (value: unknown): value is string[] => Array.isArray(value) && value.every(p => typeof p === "string" && selected.has(p)) && new Set(value).size === value.length;
    if (!["not_checked", "none_in_selected", "possible", "duplicate"].includes(String(dedupe.status)) || !refPaths(dedupe.referencePaths) || typeof dedupe.reason !== "string" || !dedupe.reason.trim() || dedupe.reason.length > 1000 || selected.size === 0 && dedupe.status !== "not_checked" || ["possible", "duplicate"].includes(String(dedupe.status)) && dedupe.referencePaths.length === 0) return fail("去重结论须依据本次所选参考", "RESULT_INVALID_REFERENCES");
    if (!Array.isArray(top.associations) || top.associations.length > selected.size) return fail("关联建议无效", "RESULT_INVALID_REFERENCES");
    const seen = new Set<string>();
    for (const rawAssociation of top.associations) { const a = fields(rawAssociation, ["referencePath", "reason"]); if (typeof a.referencePath !== "string" || !selected.has(a.referencePath) || seen.has(a.referencePath) || typeof a.reason !== "string" || !a.reason.trim() || a.reason.length > 1000) return fail("关联只能使用真实所选参考", "RESULT_INVALID_REFERENCES"); seen.add(a.referencePath); }
    if (!Array.isArray(top.nextSteps) || top.nextSteps.length > 10 || top.nextSteps.some(step => typeof step !== "string" || !step.trim() || step.length > 1000)) return fail("下一步说明无效", "RESULT_INVALID_REPORT");
    const noDraft = judgment.should_reject_or_ask || judgment.primary_destination === "none" || judgment.primary_destination === "manual_review" || judgment.intent_type === "one_off";
    if (noDraft && (top.draftMarkdown !== "" || top.targetDirectory !== "") || !noDraft && !(top.draftMarkdown as string).trim()) return fail("信息不足或不保存结论与草稿不一致", "RESULT_INVALID_DRAFT");
    if (judgment.should_reject_or_ask && judgment.primary_destination !== "manual_review" || judgment.intent_type === "one_off" && judgment.primary_destination !== "none") return fail("信息不足或一次性意图去向不一致", "RESULT_INVALID_JUDGMENT");
    const directory = top.targetDirectory as string;
    if (directory && (directory.startsWith("/") || directory.includes("\\") || directory.split("/").some(p => p === ".." || p === ".") || /[\x00-\x1f]/.test(directory))) return fail("建议目录需为知识库相对位置", "RESULT_INVALID_DIRECTORY");
    if (record.context.sourceUrl && ["topic", "compiled", "published"].includes(String(judgment.obsidian_layer)) && judgment.raw_level !== "raw-full") return fail("外部资料用于创作或沉淀需保留完整正文", "RESULT_INVALID_DRAFT");
    if (!noDraft && judgment.raw_level === "raw-full" && !(top.draftMarkdown as string).includes(record.context.sourceText)) return fail("完整资料草稿未保留用户提供的原正文", "RESULT_INCOMPLETE_SOURCE");
    return raw as KnowledgeIntakeResult;
  }
  async review(value: unknown): Promise<KnowledgeIntakeRun> {
    const body = fields(value, ["projectId", "runId", "threadId"]); const input = binding(body);
    return this.locked(input.runId, async () => {
      const record = await this.load(input); if (!record.run.threadId || body.threadId !== record.run.threadId || record.run.state === "prepared") return fail("只接受此资料的原生建议会话", "INTAKE_THREAD_CHANGED", 409); await this.frozen(record);
      const message = await this.provider.readFinalMessage({ ...input, threadId: record.run.threadId });
      if (message.threadId !== record.run.threadId || !message.turnId || !message.itemId || typeof message.text !== "string") return fail("原生报告来源不匹配", "RESULT_SOURCE_MISMATCH");
      if (record.run.message) { if (record.run.message.turnId === message.turnId && record.run.message.itemId === message.itemId && record.run.message.sha256 === hash(message.text)) return structuredClone(record.run); return fail("已有冻结报告，新回复不能覆盖，请建立新资料运行", "RESULT_ALREADY_FROZEN", 409); }
      const result = this.parseResult(message.text, record); await this.frozen(record);
      record.run.result = result; record.run.reviewHash = hash(JSON.stringify(result)); record.run.message = { turnId: message.turnId, itemId: message.itemId, sha256: hash(message.text) }; record.run.state = "review";
      await this.persist(record); return structuredClone(record.run);
    });
  }
  async save(value: unknown): Promise<KnowledgeIntakeSaveResult> {
    const body = fields(value, ["projectId", "runId", "expectedReviewHash", "confirmed"]); const input = binding(body);
    if (body.confirmed !== true || typeof body.expectedReviewHash !== "string") return fail("请明确确认保存项目草稿", "INTAKE_CONFIRM_REQUIRED");
    return this.locked(input.runId, async () => {
      const record = await this.load(input); const run = record.run; const result = run.result;
      if (!result || run.reviewHash !== body.expectedReviewHash || !run.message || !run.threadId || !result.draftMarkdown.trim() || result.judgment.should_reject_or_ask || ["none", "manual_review"].includes(result.judgment.primary_destination)) return fail("报告未审阅、摘要变化或没有可保存草稿", "INTAKE_REVIEW_REQUIRED", 409);
      const projectPath = await this.projectPath(input.projectId);
      if (run.savedDraft) {
        try { const draft = await saveProjectIntakeDraft(projectPath, { id: run.savedDraft.id, title: result.title, text: result.draftMarkdown, expectedSha256: run.savedDraft.expectedSha256, source: { threadId: run.threadId, turnId: run.message.turnId, itemId: run.message.itemId } }, true); run.savedDraft = { ...run.savedDraft, status: "saved", item: draft }; run.state = "saved"; await this.persist(record); return { run: structuredClone(run), draft }; }
        catch (error) { run.state = "unverified"; run.savedDraft.status = "unverified"; run.savedDraft.reason = error instanceof Error ? error.message : String(error); await this.persist(record); return fail("先前草稿保存未核验，不会创建第二份或自动覆盖", "INTAKE_DRAFT_UNVERIFIED", 409); }
      }
      await this.frozen(record);
      run.savedDraft = { id: randomUUID(), expectedSha256: hash(result.draftMarkdown), status: "saving" }; await this.persist(record);
      try {
        await this.frozen(record);
        const draft = await saveProjectIntakeDraft(projectPath, { id: run.savedDraft.id, title: result.title, text: result.draftMarkdown, expectedSha256: run.savedDraft.expectedSha256, source: { threadId: run.threadId, turnId: run.message.turnId, itemId: run.message.itemId } });
        run.savedDraft = { ...run.savedDraft, status: "saved", item: draft }; run.state = "saved"; await this.persist(record); return { run: structuredClone(run), draft };
      } catch (error) { run.state = "unverified"; run.savedDraft.status = "unverified"; run.savedDraft.reason = error instanceof Error ? error.message : String(error); await this.persist(record); throw error; }
    });
  }
  async get(value: unknown): Promise<KnowledgeIntakeRun> { const body = fields(value, ["projectId", "runId"]); return structuredClone((await this.load(binding(body))).run); }
  async list(value: unknown): Promise<KnowledgeIntakeRun[]> { const body = fields(value, ["projectId"]); if (typeof body.projectId !== "string" || !body.projectId) return fail("请选择项目", "INVALID_INTAKE_REQUEST"); const records = await listProjectKnowledgeIntake(await this.projectPath(body.projectId)); for (const record of records) this.validateRecord(record, { projectId: body.projectId, runId: record.run.id }); return records.map(record => structuredClone(record.run)); }
}
