import { sameStorageIdentity, currentStorageIdentity } from './windows-safe-io.js';
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { writeInboxMark } from "./knowledge-inbox-mark.js";
import { KnowledgeLibrary, type KnowledgeAppendTarget } from "./knowledge-library.js";
import { KnowledgeSaveService, KnowledgeSaveError, KNOWLEDGE_SAVE_TTL_MS, knowledgeHasWikiLink } from "./knowledge-save-service.js";
import { saveProjectTextContent, readProjectKnowledgeIngest, writeProjectKnowledgeIngest, listProjectKnowledgeIngest } from "./project-content-store.js";
import type { KnowledgeInboxMarkPreview, KnowledgeIngestBinding, KnowledgeIngestContext, KnowledgeIngestEntry, KnowledgeIngestFileIdentity, KnowledgeIngestPreview, KnowledgeIngestProvider, KnowledgeIngestRun, KnowledgeIngestStoredRun, KnowledgeIngestSuggestion } from "./knowledge-ingest-types.js";

export const KNOWLEDGE_INGEST_LIMITS = { entries: 20, references: 12, contextBytes: 128 * 1024, planBytes: 256 * 1024 };
export class KnowledgeIngestError extends Error {
  constructor(message: string, readonly code: string, readonly status: 400 | 403 | 409 | 413 | 500 = 400, readonly target?: string) { super(message); }
}
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const fail = (message: string, code: string, status: KnowledgeIngestError["status"] = 400): never => { throw new KnowledgeIngestError(message, code, status); };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function fields(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== [...keys].sort().join(",")) return fail("沉淀请求字段无效", "INVALID_INGEST_REQUEST");
  return value as Record<string, unknown>;
}
function binding(value: Record<string, unknown>): KnowledgeIngestBinding {
  if (typeof value.projectId !== "string" || !value.projectId || value.projectId.length > 200 || typeof value.runId !== "string" || !uuid.test(value.runId)) return fail("请选择项目和沉淀记录", "INVALID_INGEST_REQUEST");
  return { projectId: value.projectId, runId: value.runId };
}
function identity(snapshot: KnowledgeAppendTarget): KnowledgeIngestFileIdentity { return { ...snapshot.identity, parent: snapshot.parentIdentity, root: snapshot.rootIdentity }; }
const same = sameStorageIdentity;
function sameFile(a: KnowledgeIngestFileIdentity, b: KnowledgeIngestFileIdentity) { return same(a,b) && same(a.parent,b.parent) && same(a.root,b.root); }
function urls(text: string): string[] { return [...text.matchAll(/https?:\/\/[^\s<>"\[\]]+/g)].map((m) => m[0].replace(/[)）。，,;；]+$/, "")); }

export function parseKnowledgeInbox(raw: Buffer, sourceSha: string): KnowledgeIngestEntry[] {
  let content: string;
  try { content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw); } catch { return fail("收件箱必须为有效 UTF-8", "INBOX_FORMAT_UNSUPPORTED"); }
  const lines = content.split(/(?<=\n)/); const blocks: { start: number; byte: number; title: string; checked: boolean; processed?: boolean }[] = [];
  let offset = 0; let fence: { char: string; length: number } | undefined;
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]!.replace(/\r?\n$/, "").replace(n === 0 ? /^\uFEFF/ : /$^/, "");
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) { if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined; }
    else if (marker) fence = { char: marker[1]![0]!, length: marker[1]!.length };
    else {
      const checkbox = line.match(/^- \[([ xX])\] (.+?)\s*$/);
      if (checkbox) blocks.push({ start: n, byte: offset, title: checkbox[2]!.trim(), checked: checkbox[1]!.toLowerCase() === "x" });
      else if (/^- \[/.test(line)) return fail("收件箱顶层勾选行格式不支持，请使用 - [x] 标题", "INBOX_FORMAT_UNSUPPORTED");
      else if (/^✅ 已 ingest → \[\[[^\]\r\n]+\]\]$/.test(line) && blocks.length) blocks[blocks.length - 1]!.processed = true;
    }
    offset += Buffer.byteLength(lines[n]!);
  }
  if (fence) return fail("收件箱代码围栏未闭合，无法确认条目边界", "INBOX_FORMAT_UNSUPPORTED");
  const checked = blocks.flatMap((block, n) => {
    if (!block.checked || block.processed) return [];
    const endLine = blocks[n + 1]?.start ?? lines.length; const endByte = blocks[n + 1]?.byte ?? raw.length;
    const body = lines.slice(block.start + 1, endLine).join("").trim(); const bytes = raw.subarray(block.byte, endByte);
    return [{ id: hash(`${sourceSha}:${block.byte}:${endByte}`), title: block.title, body, url: urls(body)[0] ?? null, startLine: block.start + 1, endLine, sha256: hash(bytes) }];
  });
  if (!checked.length) return fail("收件箱没有真实顶层已勾选条目", "INBOX_NO_CHECKED_ENTRIES");
  if (checked.length > KNOWLEDGE_INGEST_LIMITS.entries) return fail("本次最多处理 20 个已勾选条目，请拆分收件箱", "INGEST_TOO_LARGE", 413);
  return checked;
}

type ProjectResolver = (id: string) => Promise<{ path: string; status?: string }>;
type Pending = { record: KnowledgeIngestStoredRun; entryId: string; preview: KnowledgeIngestPreview; kind: "entry" | "moc" };
/** 有界宿主流程：模型仅提建议，知识写入与原收件箱标记分别预览、分别确认。 */
export class KnowledgeIngestService {
  private readonly saveAuthority = {};
  private pending = new Map<string, Pending>();
  private locks = new Set<string>();
  private activeSaving = new Set<string>();
  private inboxPreviews = new Map<string, { input: KnowledgeIngestBinding; original: KnowledgeAppendTarget; preview: KnowledgeInboxMarkPreview }>();
  constructor(private library: KnowledgeLibrary, private saver: KnowledgeSaveService, private project: ProjectResolver, private provider: KnowledgeIngestProvider, private now = Date.now) {}
  private async projectPath(projectId: string) {
    const project = await this.project(projectId);
    if (project.status === "missing" || !path.isAbsolute(project.path) || await fs.realpath(project.path) !== project.path) return fail("结果项目不存在或包含符号链接", "PROJECT_UNAVAILABLE", 403);
    return project.path;
  }
  private validateRecord(record: KnowledgeIngestStoredRun, input: KnowledgeIngestBinding) {
    if (!record || record.run?.version !== 1 || record.run.id !== input.runId || record.run.projectId !== input.projectId ||
      record.context?.binding?.runId !== input.runId || record.context.binding.projectId !== input.projectId ||
      !Array.isArray(record.run.entries) || !Array.isArray(record.context.references) || !record.inboxIdentity || !record.referenceIdentities ||
      record.run.inboxSha256 !== record.context.inboxSha256 || record.run.inboxPath !== record.context.inboxPath ||
      JSON.stringify(record.run.entries) !== JSON.stringify(record.context.entries)) return fail("沉淀结果记录损坏或归属不匹配", "INGEST_RECORD_INVALID", 500);
    if (process.platform === 'win32' && [record.inboxIdentity, ...Object.values(record.referenceIdentities)].some(v => !currentStorageIdentity(v) || !currentStorageIdentity(v.parent) || !currentStorageIdentity(v.root))) return fail('Windows 沉淀身份来自旧数字记录，请重新生成沉淀预览；已有结果保留', 'WINDOWS_IDENTITY_REFRESH_REQUIRED', 409);
  }
  private async load(input: KnowledgeIngestBinding) {
    const record = await readProjectKnowledgeIngest(await this.projectPath(input.projectId), input.runId);
    this.validateRecord(record, input);
    if (!this.activeSaving.has(input.runId) && record.run.inboxMark?.state === "saving") {
      record.run.inboxMark.state = "unverified"; record.run.inboxMark.reason = "上次收件箱回写没有最终核验结果，请核对原文件和备份；不会自动重写。"; await this.persist(record);
    }
    if (!this.activeSaving.has(input.runId) && Object.values(record.run.outcomes).some((outcome) => outcome.state === "saving" || outcome.moc?.state === "saving")) {
      for (const outcome of Object.values(record.run.outcomes)) { if (outcome.state === "saving") { outcome.state = "unverified"; outcome.reason = "上次保存未留下最终核验结果，请核对目标文件；不会自动重试。"; } if (outcome.moc?.state === "saving") outcome.moc = { state: "unverified", reason: "上次导航页确认未留下最终核验结果，不会自动重试。" }; }
      record.run.state = "partial"; await this.persist(record);
    }
    return record;
  }
  private async persist(record: KnowledgeIngestStoredRun) { await writeProjectKnowledgeIngest(await this.projectPath(record.run.projectId), record.run.id, record, this.library.storagePython); }
  private async frozen(record: KnowledgeIngestStoredRun, except?: string) {
    await this.library.assertConnection(record.context.connection);
    const inbox = await this.library.snapshotAppendTarget(record.run.inboxPath, record.context.connection);
    if (!sameFile(identity(inbox), record.inboxIdentity) || hash(inbox.bytes) !== record.run.inboxSha256) return fail("收件箱来源已变化，请重新开始；已保存结果仍保留", "INBOX_CHANGED", 409);
    for (const ref of record.context.references) {
      if (ref.path === except) continue;
      const current = await this.library.snapshotAppendTarget(ref.path, record.context.connection);
      if (same(current.identity, inbox.identity) || !sameFile(identity(current), record.referenceIdentities[ref.path]!) || hash(current.bytes) !== ref.sha256) return fail("显式参考页已变化，请重新生成建议", "REFERENCE_CHANGED", 409);
    }
    // 业务状态也须可读且属于相同源；客户端普通正文保存不能注册沉淀记录。
    const current = await readProjectKnowledgeIngest(await this.projectPath(record.run.projectId), record.run.id);
    this.validateRecord(current, record.context.binding);
    if (current.run.message?.sha256 !== record.run.message?.sha256 || current.run.threadId !== record.run.threadId || current.run.state === "cancelled") return fail("沉淀运行记录已变化", "INGEST_RECORD_CHANGED", 409);
  }
  async context(input: KnowledgeIngestBinding): Promise<KnowledgeIngestContext> { const record = await this.load(input); if (["cancelled","stale"].includes(record.run.state)) return fail("沉淀运行已取消或失效", "INGEST_INACTIVE", 409); await this.frozen(record); return structuredClone(record.context); }
  private async locked<T>(key: string, action: () => Promise<T>): Promise<T> { if (this.locks.has(key)) return fail("此沉淀记录正在处理，请等待", "INGEST_BUSY", 409); this.locks.add(key); try { return await action(); } finally { this.locks.delete(key); } }
  async snapshot(value: unknown): Promise<KnowledgeIngestRun> {
    const body = fields(value, ["projectId","inboxPath","referencePaths"]);
    if (typeof body.projectId !== "string" || !body.projectId || typeof body.inboxPath !== "string" || !Array.isArray(body.referencePaths) || body.referencePaths.length > KNOWLEDGE_INGEST_LIMITS.references || body.referencePaths.some((p) => typeof p !== "string") || new Set(body.referencePaths).size !== body.referencePaths.length) return fail("请选择一份收件箱与最多 12 篇显式参考页", "INVALID_INGEST_REQUEST");
    const projectPath = await this.projectPath(body.projectId); const status = await this.library.status();
    if (!status.connection?.enabled || !status.health.ok) return fail("需要已启用且有效的只读知识连接", "KNOWLEDGE_UNAVAILABLE", 403);
    const connection = status.connection; const inbox = await this.library.snapshotAppendTarget(body.inboxPath, connection); const inboxSha256 = hash(inbox.bytes);
    const entries = parseKnowledgeInbox(inbox.bytes, inboxSha256); const references: KnowledgeIngestContext["references"] = []; const referenceIdentities: KnowledgeIngestStoredRun["referenceIdentities"] = {};
    for (const p of body.referencePaths as string[]) {
      const ref = await this.library.snapshotAppendTarget(p, connection);
      if (ref.path === inbox.path || same(ref.identity, inbox.identity)) return fail("收件箱本身或同一文件不能作为参考页", "INBOX_REFERENCE_FORBIDDEN", 403);
      references.push({ path: ref.path, content: ref.content, sha256: hash(ref.bytes) }); referenceIdentities[ref.path] = identity(ref);
    }
    if (Buffer.byteLength(JSON.stringify({ entries, references })) > KNOWLEDGE_INGEST_LIMITS.contextBytes) return fail("勾选条目与参考页合计超过 128 KiB，请缩小本次范围", "INGEST_TOO_LARGE", 413);
    const item = await saveProjectTextContent(projectPath, { title: `沉淀记录：${path.posix.basename(inbox.path)}`, text: `# 收件箱沉淀记录\n\n来源：${inbox.path}\nSHA-256：${inboxSha256}\n\n原收件箱保持不变。结果范围仅为所选参考页与本次勾选条目。\n` });
    const run: KnowledgeIngestRun = { version: 1, id: item.id, projectId: body.projectId, createdAt: new Date(this.now()).toISOString(), state: "prepared", inboxPath: inbox.path, inboxSha256, referencePaths: references.map(r=>r.path), entries, outcomes: Object.fromEntries(entries.map(e=>[e.id,{state:"pending"}])) };
    const record: KnowledgeIngestStoredRun = { run, context: { binding: { runId: item.id, projectId: body.projectId }, connection, inboxPath: inbox.path, inboxSha256, entries, references }, inboxIdentity: identity(inbox), referenceIdentities };
    await this.persist(record); await this.frozen(record); return structuredClone(run);
  }
  async start(value: unknown) {
    const body = fields(value,["projectId","runId","cwd"]); const input = binding(body);
    if (typeof body.cwd !== "string" || !path.isAbsolute(body.cwd)) return fail("请选择真实工作目录", "INVALID_INGEST_REQUEST");
    return this.locked(input.runId, async()=>{ const record = await this.load(input); if (record.run.state !== "prepared" && record.run.state !== "suggesting") return fail("此运行已进入审阅或结束，请读取结果", "INGEST_INACTIVE",409); await this.frozen(record);
      const result = await this.provider.startPreparation({...input,cwd:body.cwd as string});
      if (record.run.threadId && record.run.threadId !== result.thread.id) return fail("沉淀运行已绑定其他会话", "INGEST_THREAD_CHANGED",409);
      record.run.threadId = result.thread.id; record.run.state = "suggesting"; await this.persist(record);
      return { ...result, requestId: input.runId, intent: "请按已冻结收件箱与显式参考页，输出完整沉淀建议 JSON；本轮只提出建议。" };
    });
  }
  private parsePlan(text: string, record: KnowledgeIngestStoredRun): KnowledgeIngestSuggestion[] {
    if (Buffer.byteLength(text) > KNOWLEDGE_INGEST_LIMITS.planBytes) return fail("AI 建议超过 256 KiB，未截断或执行", "PLAN_TOO_LARGE",413);
    let parsed: unknown; try { parsed = JSON.parse(text); } catch { return fail("AI 最终回复不是完整 JSON，请在原准备会话重新生成", "PLAN_INVALID_JSON"); }
    const top=fields(parsed,["runId","inboxSha256","decisions"]);
    if(top.runId!==record.run.id || top.inboxSha256!==record.run.inboxSha256 || !Array.isArray(top.decisions) || top.decisions.length!==record.run.entries.length) return fail("AI 建议与冻结来源或条目数不匹配", "PLAN_SOURCE_MISMATCH");
    const seen=new Set<string>(); const refs=new Set(record.run.referencePaths);
    return top.decisions.map(raw=>{const d=fields(raw,["entryId","decision","targetPath","newContent","linkToPath","mocPath","reason"]);
      if(typeof d.entryId!=="string" || !record.run.entries.some(e=>e.id===d.entryId) || seen.has(d.entryId) || !["create","append","link_only","discard"].includes(String(d.decision)) || ["targetPath","newContent","linkToPath","reason"].some(k=>typeof d[k]!=="string") || !(d.mocPath===null || typeof d.mocPath==="string") || !(d.reason as string).trim() || (d.reason as string).length>1000) return fail("AI 建议条目、操作或公开说明无效", "PLAN_INVALID_DECISION");
      seen.add(d.entryId); const decision=d as unknown as KnowledgeIngestSuggestion;
      if(decision.decision==="discard" && (decision.targetPath || decision.newContent || decision.linkToPath || decision.mocPath!==null) || decision.decision==="link_only" && (decision.newContent || !refs.has(decision.targetPath) || !refs.has(decision.linkToPath) || decision.linkToPath===decision.targetPath) || ["create","append"].includes(decision.decision) && (!decision.newContent.trim() || decision.linkToPath) || decision.decision==="append" && !refs.has(decision.targetPath)) return fail("AI 建议字段与四类决策不一致", "PLAN_INVALID_DECISION");
      if(decision.mocPath!==null && (!refs.has(decision.mocPath) || !/^项目\/[^/]+\/MOC\.md$/.test(decision.mocPath) || path.posix.dirname(decision.mocPath)!==path.posix.dirname(decision.targetPath))) return fail("导航页建议需为已选同项目已有 MOC", "PLAN_INVALID_MOC");
      return decision;});
  }
  async review(value: unknown): Promise<KnowledgeIngestRun> {
    const body=fields(value,["projectId","runId","threadId"]); const input=binding(body);
    return this.locked(input.runId,async()=>{const record=await this.load(input); if(["prepared","cancelled","stale"].includes(record.run.state) || body.threadId!==record.run.threadId) return fail("只接受此运行的原生建议会话", "INGEST_THREAD_CHANGED",409); await this.frozen(record);
      const message=await this.provider.readFinalMessage({...input,threadId:record.run.threadId!}); if(message.threadId!==record.run.threadId || !message.turnId || !message.itemId || typeof message.text!=="string") return fail("原生最终消息来源不匹配", "PLAN_SOURCE_MISMATCH");
      if(record.run.message) { if(record.run.message.turnId===message.turnId && record.run.message.itemId===message.itemId && record.run.message.sha256===hash(message.text)) return structuredClone(record.run); return fail("此运行已有冻结建议或实际结果，新回复不能覆盖；请建立新运行", "PLAN_ALREADY_FROZEN",409); }
      const suggestions=this.parsePlan(message.text,record); for(const d of suggestions) if(d.decision==="create") await this.library.validateCreateTarget(d.targetPath,record.context.connection); else if(d.decision!=="discard") await this.library.snapshotAppendTarget(d.targetPath,record.context.connection);
      await this.frozen(record); const asset=await saveProjectTextContent(await this.projectPath(input.projectId),{title:"收件箱沉淀建议",text:message.text,source:{threadId:message.threadId,turnId:message.turnId,itemId:message.itemId}});
      record.run.message={turnId:message.turnId,itemId:message.itemId,sha256:hash(message.text)}; record.run.suggestions=suggestions; record.run.state="review";
      // 最终建议资产保留原生来源；逐条草稿在预览时由宿主生成。
      record.run.outcomes=Object.fromEntries(record.run.entries.map(e=>[e.id,{state:"pending",reason:`建议资产 ${asset.id}`} ])); await this.persist(record); return structuredClone(record.run);
    });
  }
  private entry(record: KnowledgeIngestStoredRun, id: unknown) { if(typeof id!=="string" || !record.run.suggestions) return fail("沉淀建议尚未审阅", "INGEST_NOT_REVIEWED",409); const d=record.run.suggestions.find(d=>d.entryId===id); if(!d) return fail("沉淀条目不存在", "UNKNOWN_INGEST_ENTRY"); return d; }
  private completed(record: KnowledgeIngestStoredRun) { const done=Object.values(record.run.outcomes).every(o=>["saved","already_present","discarded"].includes(o.state)); record.run.state=done?"completed":"partial"; }
  async preview(value: unknown): Promise<KnowledgeIngestPreview> {
    const body=fields(value,["projectId","runId","entryId"]);const input=binding(body);
    return this.locked(input.runId,async()=>{const record=await this.load(input); if(!["review","partial"].includes(record.run.state)) return fail("沉淀运行不可继续确认", "INGEST_INACTIVE",409); await this.frozen(record);const d=this.entry(record,body.entryId); const o=record.run.outcomes[d.entryId]!;
      if(!["pending","previewed","failed"].includes(o.state)) return fail("此条已处理或待核实，不会重复执行", "ENTRY_ALREADY_HANDLED",409);
      const e=record.run.entries.find(e=>e.id===d.entryId)!; let status:KnowledgeIngestPreview["status"]=d.decision==="discard"?"discard":"preview";let reason:string|undefined;let save:KnowledgeIngestPreview["save"];
      if(d.decision!=="discard") {
        if(e.url && (record.context.references.some(r=>urls(r.content).includes(e.url!)) || Object.values(record.run.outcomes).some(r=>r.state==="saved" && r.result && urls(r.result.content).includes(e.url!)))) {status="already_present";reason="同一 URL 已存在于本次显式参考页或本次已保存结果，未写入。";}
        else if(d.decision==="link_only") {const target=await this.library.snapshotAppendTarget(d.targetPath,record.context.connection);const link=d.linkToPath.replace(/\.md$/i,""); if(/[\[\]|#\n\r]/.test(link)) return fail("链接目标路径不支持安全 wikilink", "LINK_PATH_INVALID"); if(knowledgeHasWikiLink(target.content,d.linkToPath)){status="already_present";reason="目标页已有同一完整路径链接，未写入。";} }
        if(status==="preview") {
          const source=`来源: [${record.run.inboxPath}#${e.title.replace(/[\r\n]/g," ")}] · 引入日期 ${new Date(this.now()).toISOString().slice(0,10)}`;
          const text=d.decision==="link_only"?`- [[${d.linkToPath.replace(/\.md$/i,"")}]]`:`${d.newContent.trim()}\n\n${source}`;
          const draft=await saveProjectTextContent(await this.projectPath(input.projectId),{title:e.title,text,source:{threadId:record.run.threadId,turnId:record.run.message!.turnId,itemId:record.run.message!.itemId}});o.draftId=draft.id;
          save=await this.saver.previewBound({projectId:input.projectId,contentId:draft.id,targetPath:d.targetPath,operation:d.decision==="create"?"create_only":"append"},()=>this.frozen(record,d.decision==="create"?undefined:d.targetPath), {authority:this.saveAuthority,runId:input.runId,entryId:d.entryId,action:"entry"});
        }
      }
      const p:KnowledgeIngestPreview={runId:input.runId,entryId:d.entryId,previewId:save?.previewId??randomUUID(),previewHash:save?.previewHash??hash(JSON.stringify({runId:input.runId,entry:d,status,reason,inboxSha256:record.run.inboxSha256})),expiresAt:save?.expiresAt??this.now()+KNOWLEDGE_SAVE_TTL_MS,status,...(reason?{reason}:{}),...(save?{save}:{})};
      o.state="previewed";await this.persist(record);for(const[id,old]of this.pending)if(old.preview.expiresAt<=this.now() || old.record.run.id===input.runId && old.entryId===d.entryId && old.kind==="entry")this.pending.delete(id);this.pending.set(p.previewId,{record,entryId:d.entryId,preview:p,kind:"entry"});return structuredClone(p);
    });
  }
  async confirm(value:unknown):Promise<KnowledgeIngestRun>{return this.confirmPending(value,"entry");}
  private async confirmPending(value:unknown,kind:"entry"|"moc"):Promise<KnowledgeIngestRun>{const body=fields(value,["projectId","runId","entryId","previewId","expectedPreviewHash","confirmed"]);const input=binding(body);
    if(body.confirmed!==true || typeof body.previewId!=="string" || typeof body.expectedPreviewHash!=="string")return fail("需要明确确认本条预览", "CONFIRMATION_REQUIRED");
    const p=this.pending.get(body.previewId);if(!p || p.kind!==kind || p.record.run.id!==input.runId || p.record.run.projectId!==input.projectId || p.entryId!==body.entryId)return fail("预览不存在、已消费或不属于此条", "PREVIEW_UNAVAILABLE",409);
    this.pending.delete(body.previewId);if(p.preview.previewHash!==body.expectedPreviewHash || p.preview.expiresAt<=this.now())return fail("预览摘要不匹配或过期", "PREVIEW_CHANGED",409);
    return this.locked(input.runId,async()=>{const record=await this.load(input);if(["cancelled","stale"].includes(record.run.state))return fail("沉淀运行已结束", "INGEST_INACTIVE",409);await this.frozen(record);const d=this.entry(record,p.entryId);const outcome=record.run.outcomes[p.entryId]!;
      if(kind==="entry" && outcome.state!=="previewed" || kind==="moc" && outcome.state!=="saved")return fail("此条状态不允许重复执行", "ENTRY_ALREADY_HANDLED",409);
      const savePending=!!p.preview.save;this.activeSaving.add(input.runId);if(kind==="entry")outcome.state="saving";else outcome.moc={state:"saving"};
      try{
        await this.persist(record);
        if(savePending){const saved=await this.saver.confirmBound({previewId:p.preview.previewId,expectedPreviewHash:p.preview.previewHash,confirmed:true},{authority:this.saveAuthority,runId:input.runId,entryId:p.entryId,action:kind});
          if(kind==="moc")outcome.moc={state:"saved",result:saved};else{outcome.state="saved";outcome.result=saved;outcome.target=saved.target;}
          const ref=record.context.references.find(r=>r.path===saved.path);if(ref){const current=await this.library.snapshotAppendTarget(saved.path,record.context.connection);if(hash(current.bytes)!==saved.sha256) return fail("保存后参考页再次变化，结果未核实", "REFERENCE_CHANGED",409);ref.content=current.content;ref.sha256=saved.sha256;record.referenceIdentities[ref.path]=identity(current);}
        }else if(kind==="moc")outcome.moc={state:"already_present",reason:p.preview.reason};else{outcome.state=p.preview.status==="discard"?"discarded":"already_present";outcome.reason=p.preview.reason??d.reason;}
        this.completed(record);await this.persist(record);return structuredClone(record.run);
      }catch(error){const stage=error instanceof KnowledgeSaveError?error.stage:undefined;const target=error instanceof KnowledgeSaveError?error.target:p.preview.save?.target;const reason=error instanceof Error?error.message:"沉淀确认失败";
        if(kind==="moc")outcome.moc={state:outcome.moc?.result || stage && stage!=="not_written"?"unverified":"failed",reason,...(outcome.moc?.result?{result:outcome.moc.result}:{})};else{outcome.state=outcome.result || stage && stage!=="not_written"?"unverified":"failed";outcome.reason=reason;outcome.target=target;outcome.errorCode=error instanceof KnowledgeSaveError||error instanceof KnowledgeIngestError?error.code:"INGEST_CONFIRM_FAILED";}
        record.run.state="partial";try{await this.persist(record);}catch{throw new KnowledgeIngestError("目标操作已返回，但实际结果记录未完成；请核对目标，不会自动重试", "RESULT_RECORD_FAILED",500,target);}
        throw error;
      }finally{this.activeSaving.delete(input.runId);}
    });
  }
  async previewMoc(value:unknown):Promise<KnowledgeIngestPreview>{const body=fields(value,["projectId","runId","entryId"]);const input=binding(body);return this.locked(input.runId,async()=>{const record=await this.load(input);await this.frozen(record);const d=this.entry(record,body.entryId);const o=record.run.outcomes[d.entryId]!;if(o.state!=="saved"||!o.result||!d.mocPath||o.moc)return fail("此条没有可确认的导航页建议", "MOC_UNAVAILABLE",409);
    const value=await this.saver.previewMocBound({sourcePath:o.result.path,expectedSourceSha:o.result.sha256,mocPath:d.mocPath},()=>this.frozen(record,d.mocPath!),{authority:this.saveAuthority,runId:input.runId,entryId:d.entryId,action:"moc"});
    const p:KnowledgeIngestPreview=value.status==="preview"?{runId:input.runId,entryId:d.entryId,previewId:value.previewId,previewHash:value.previewHash,expiresAt:value.expiresAt,status:"preview",save:value}:{runId:input.runId,entryId:d.entryId,previewId:randomUUID(),previewHash:hash(JSON.stringify(value)),expiresAt:this.now()+KNOWLEDGE_SAVE_TTL_MS,status:"already_present",reason:"已有项目导航链接，未写入。"};this.pending.set(p.previewId,{record,entryId:d.entryId,preview:p,kind:"moc"});return p;});}
  async confirmMoc(value:unknown):Promise<KnowledgeIngestRun>{return this.confirmPending(value,"moc");}
  private async markerTargets(record: KnowledgeIngestStoredRun) {
    if (record.run.state !== "completed" || record.run.inboxMark) return fail("只对已结束且尚未回写的处理记录追加标记", "INBOX_MARK_UNAVAILABLE", 409);
    const targets: { entry: KnowledgeIngestEntry; marker: string }[] = [];
    for (const entry of record.run.entries) {
      const outcome = record.run.outcomes[entry.id];
      if (outcome?.state !== "saved" || !outcome.result) continue;
      const current = await this.library.snapshotAppendTarget(outcome.result.path, record.context.connection);
      const expected = record.context.references.find(reference => reference.path === current.path)?.sha256 ?? outcome.result.sha256;
      if (hash(current.bytes) !== expected) return fail("已保存知识页变化，不能把原条目标记完成", "SAVED_PAGE_CHANGED", 409);
      const target = current.path.replace(/\.md$/i, "");
      if (/[\[\]\r\n|]/.test(target)) return fail("目标名称不能安全写成知识链接", "INBOX_MARK_TARGET_INVALID");
      targets.push({ entry, marker: `✅ 已 ingest → [[${target}]]` });
    }
    if (!targets.length) return fail("此记录没有可核验的成功写入条目", "INBOX_MARK_EMPTY", 409);
    return targets;
  }
  async previewInbox(value: unknown): Promise<KnowledgeInboxMarkPreview> {
    const input = binding(fields(value, ["projectId", "runId"]));
    return this.locked(input.runId, async () => {
      const record = await this.load(input); await this.frozen(record);
      const targets = await this.markerTargets(record);
      const original = await this.library.snapshotAppendTarget(record.run.inboxPath, record.context.connection);
      if (JSON.stringify(parseKnowledgeInbox(original.bytes, record.run.inboxSha256)) !== JSON.stringify(record.run.entries)) return fail("收件箱条目边界与处理记录不一致", "INBOX_MARK_SOURCE_INVALID", 409);
      const lines = original.content.split(/(?<=\n)/); const eol = original.content.includes("\r\n") ? "\r\n" : "\n";
      for (const { entry, marker } of [...targets].sort((a, b) => b.entry.endLine - a.entry.endLine)) {
        const position = entry.endLine;
        const prefix = position && !lines[position - 1]!.endsWith("\n") ? eol : "";
        lines.splice(position, 0, prefix + marker + eol);
      }
      const content = lines.join("");
      if (Buffer.byteLength(content) > 1024 * 1024) return fail("回写后的收件箱超过读取上限", "INBOX_MARK_TOO_LARGE", 413);
      const previewId = randomUUID();
      const details = { runId: input.runId, previewId, expiresAt: this.now() + KNOWLEDGE_SAVE_TTL_MS, target: original.target, content, addedMarkers: targets.map(target => target.marker), backupPath: path.join(original.parent, `.tuyan-inbox-${previewId}.bak`) };
      const preview = { ...details, previewHash: hash(JSON.stringify({ ...details, input, sourceSha256: record.run.inboxSha256 })) };
      for (const [id, pending] of this.inboxPreviews) if (pending.preview.expiresAt <= this.now() || pending.input.runId === input.runId) this.inboxPreviews.delete(id);
      if (this.inboxPreviews.size >= 32) return fail("待确认收件箱预览过多", "PREVIEW_LIMIT", 409);
      this.inboxPreviews.set(previewId, { input, original, preview }); return structuredClone(preview);
    });
  }
  async confirmInbox(value: unknown): Promise<KnowledgeIngestRun> {
    const body = fields(value, ["projectId", "runId", "previewId", "expectedPreviewHash", "confirmed"]); const input = binding(body);
    if (body.confirmed !== true || typeof body.previewId !== "string") return fail("请明确确认这份收件箱回写预览", "CONFIRMATION_REQUIRED");
    const pending = this.inboxPreviews.get(body.previewId);
    if (!pending || pending.input.projectId !== input.projectId || pending.input.runId !== input.runId) return fail("收件箱预览不存在或归属不匹配", "PREVIEW_UNAVAILABLE", 409);
    this.inboxPreviews.delete(body.previewId);
    if (body.expectedPreviewHash !== pending.preview.previewHash || pending.preview.expiresAt <= this.now()) return fail("收件箱预览已变化或过期", "PREVIEW_CHANGED", 409);
    return this.locked(input.runId, async () => {
      const record = await this.load(input); await this.frozen(record); const targets = await this.markerTargets(record);
      if (JSON.stringify(targets.map(target => target.marker)) !== JSON.stringify(pending.preview.addedMarkers)) return fail("收件箱完成目标已变化", "PREVIEW_CHANGED", 409);
      record.run.inboxMark = { state: "saving", beforeSha256: record.run.inboxSha256, afterSha256: hash(pending.preview.content), backupPath: pending.preview.backupPath, entryIds: targets.map(target => target.entry.id) };
      this.activeSaving.add(input.runId);
      try {
        await this.persist(record);
        const current = await writeInboxMark(this.library, record.context.connection, pending.original, pending.preview.content, pending.preview.backupPath, async () => { await this.frozen(record); await this.markerTargets({ ...record, run: { ...record.run, inboxMark: undefined } }); });
        record.run.inboxSha256 = hash(current.bytes); record.context.inboxSha256 = record.run.inboxSha256; record.inboxIdentity = identity(current);
        record.run.inboxMark.state = "saved"; await this.persist(record); return structuredClone(record.run);
      } catch (error) {
        record.run.inboxMark.state = "unverified"; record.run.inboxMark.reason = error instanceof Error ? error.message : "收件箱回写未核实";
        await this.persist(record); throw error;
      } finally { this.activeSaving.delete(input.runId); }
    });
  }
  async get(value:unknown):Promise<KnowledgeIngestRun>{const input=binding(fields(value,["projectId","runId"]));return structuredClone((await this.load(input)).run);}
  async list(value:unknown):Promise<KnowledgeIngestRun[]>{const b=fields(value,["projectId"]);if(typeof b.projectId!=="string"||!b.projectId)return fail("请选择项目", "INVALID_INGEST_REQUEST");const records=await listProjectKnowledgeIngest(await this.projectPath(b.projectId));return Promise.all(records.map(r=>this.get({projectId:b.projectId,runId:r.run.id})));}
  async cancel(value:unknown):Promise<KnowledgeIngestRun>{const input=binding(fields(value,["projectId","runId"]));return this.locked(input.runId,async()=>{const record=await this.load(input);record.run.state="cancelled";await this.persist(record);for(const[id,p]of this.pending)if(p.record.run.id===input.runId)this.pending.delete(id);return structuredClone(record.run);});}
}
