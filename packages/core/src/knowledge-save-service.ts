import { storageLstat, storageFstat, storageIdentity, storageIdentityPair, sameStorageIdentity, windowsSafeIO, type StorageIdentity } from './windows-safe-io.js';
import fs, { type FileHandle } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { KnowledgeLibrary, KnowledgeLibraryError, KNOWLEDGE_LIMITS, type KnowledgeConnection, type KnowledgeCreateTarget, type KnowledgeAppendTarget } from "./knowledge-library.js";
import { getProjectContent } from "./project-content-store.js";
import MarkdownIt from "markdown-it";
import { reserveKnowledgeTargets } from "./knowledge-target-lock.js";
import { KnowledgeCurrentCapture, KnowledgeCurrentCaptureError, captureSectionAnchors, type SectionCaptureType, type CurrentCaptureCase } from "./knowledge-current-capture.js";

// 新页与追加使用单页执行器；current 区仅由固定原 capture CLI 执行。
export const KNOWLEDGE_SAVE_VERSION = "tuyan-single-page-v2";
export const KNOWLEDGE_SAVE_TTL_MS = 10 * 60 * 1000;
export interface KnowledgeSaveInput { projectId: string; contentId: string; targetPath: string; operation: "create_only" | "append" | "replace_zone" | "section_append"; captureType?: SectionCaptureType; anchor?: string }
export interface KnowledgeSectionInput { targetPath: string; captureType: SectionCaptureType }
export interface KnowledgeSaveConfirmInput { previewId: string; expectedPreviewHash: string; confirmed: true }
export interface KnowledgeMocInput { sourcePath: string; expectedSourceSha: string; mocPath: string }
export interface KnowledgeBoundSaveOwner { authority: object; runId: string; entryId: string; action: "entry" | "moc" }
export type KnowledgeMocPreview = { status: "already_linked"; sourcePath: string; targetPath: string } | (KnowledgeSavePreview & { status: "preview"; sourcePath: string });
export interface KnowledgeSavePreview {
  previewId: string; previewHash: string; expiresAt: number; targetPath: string; target: string;
  title: string; content: string; diff: string; bytes: number; sha256: string; sourceSha256: string;
  operation: KnowledgeSaveInput["operation"]; version: string;
  originalContent: string; addedContent: string; originalSha256?: string;
  captureType?: SectionCaptureType; anchor?: string;
  draftSource?: { threadId?: string; turnId?: string; itemId?: string };
}
export interface KnowledgeSaveResult { status: "saved"; path: string; target: string; content: string; bytes: number; sha256: string; operation: KnowledgeSaveInput["operation"] }
export class KnowledgeSaveError extends Error {
  constructor(message: string, readonly code: string, readonly status: 400 | 403 | 409 | 413 | 500 = 400,
    readonly partialCreatedPaths: string[] = [], readonly target?: string, readonly stage?: "not_written" | "partial" | "created_unverified" | "append_partial" | "appended_unverified" | "update_unverified") { super(message); }
}
type ProjectResolver = (id: string) => Promise<{ path: string; status?: string }>;
type Binding = { input: KnowledgeSaveInput; connection: KnowledgeConnection; location: KnowledgeCreateTarget; sourcePath: string; sourceIdentity: StorageIdentity; sourceBytes: Buffer; original?: KnowledgeAppendTarget; preview: KnowledgeSavePreview; current?: CurrentCaptureCase; mocSource?: KnowledgeAppendTarget; sourceGuard?: () => Promise<void>; boundOwner?: KnowledgeBoundSaveOwner };
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const fail = (message: string, code: string, status: 400 | 403 | 409 | 413 | 500 = 400): never => { throw new KnowledgeSaveError(message, code, status); };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function fields(input: unknown, keys: string[]): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).sort().join(",") !== keys.sort().join(",")) return fail("保存请求字段无效", "INVALID_SAVE_REQUEST");
  return input as Record<string, unknown>;
}
const sameIdentity = sameStorageIdentity;

// 只提取正文，忽略 frontmatter 和代码围栏中的示例。无法确认结构时拒绝追加。
function mocBody(content: string): { text: string; headings: { level: number; title: string; index: number }[] } {
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/); const body: string[] = [];
  let index = 0;
  if (lines[0] === "---") { index = lines.findIndex((line, n) => n > 0 && /^(---|\.\.\.)$/.test(line)); if (index < 0) return fail("MOC 文档头未闭合，请手动处理", "MOC_STRUCTURE_UNSUPPORTED"); index++; }
  let fence: { char: string; length: number } | undefined;
  for (; index < lines.length; index++) {
    const line = lines[index]!; const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) { if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined; continue; }
    if (marker) { fence = { char: marker[1]![0]!, length: marker[1]!.length }; continue; }
    body.push(line);
  }
  if (fence) return fail("MOC 代码围栏未闭合，请手动处理", "MOC_STRUCTURE_UNSUPPORTED");
  type Token = { type: string; tag: string; content: string; children?: Token[]; map?: [number, number] };
  const markdown = body.join("\n");
  if ([...markdown.matchAll(/<!--[\s\S]*?-->|<!--/g)].some((match) => match[0] === "<!--")) return fail("MOC 注释未闭合，请手动处理", "MOC_STRUCTURE_UNSUPPORTED");
  const parser = new MarkdownIt({ html: true }) as unknown as { parse(value: string, env: object): Token[] };
  const tokens = parser.parse(markdown, {});
  const headings: { level: number; title: string; index: number }[] = [];
  const visible: string[] = [];
  for (let n = 0; n < tokens.length; n++) {
    const token = tokens[n]!;
    if (token.type === "heading_open") headings.push({ level: Number(token.tag.slice(1)), title: tokens[n + 1]?.content.trim() ?? "", index: token.map?.[0] ?? n });
    if (token.type === "inline") visible.push((token.children ?? []).map((child) => child.type === "text" ? child.content : "\n").join(""));
  }
  return { text: visible.join("\n"), headings };
}

export function knowledgeHasWikiLink(content: string, targetPath: string): boolean {
  const target = targetPath.replace(/\.md$/i, "");
  return [...mocBody(content).text.matchAll(/\[\[([^\]\n]+)\]\]/g)].some((match) => match[1]!.split("|")[0]!.replace(/\.md$/i, "") === target);
}

/** 只有宿主显式确认接口可调用；不作为模型工具注册。预览仅保留内存并一次消费。 */
export class KnowledgeSaveService {
  private previews = new Map<string, Binding>();
  private pendingPreviews = 0;
  constructor(private library: KnowledgeLibrary, private project: ProjectResolver, private now = Date.now, private currentCapture?: KnowledgeCurrentCapture, private assertResources: () => Promise<void> = async () => {}, private assertHostDraft: (input: KnowledgeSaveInput) => Promise<void> = async () => {}) {}
  private validateSectionTarget(value: Record<string, unknown>) {
    if (typeof value.targetPath !== "string" || value.targetPath.length > 500 || (value.captureType !== "pitfall" && value.captureType !== "standard")) return fail("请选择项目踩坑或内容规范的固定目标", "SECTION_TARGET_INVALID");
    if (value.captureType === "pitfall" ? !/^项目\/[^/\\]+\/踩坑记录\.md$/.test(value.targetPath) : value.targetPath !== "规范/内容系统总规范.md") return fail("此记录类型只能更新对应的固定知识页", "SECTION_TARGET_INVALID", 403);
  }
  async sections(value: unknown): Promise<{ targetPath: string; captureType: SectionCaptureType; anchors: string[] }> {
    const body = fields(value, ["targetPath", "captureType"]); this.validateSectionTarget(body);
    const status = await this.library.status();
    if (!status.connection?.enabled || !status.health.ok) return fail(status.health.error || "知识库连接不可用", "KNOWLEDGE_UNAVAILABLE", 403);
    this.assertSectionAuthorization(body.targetPath as string, status.connection);
    const original = await this.library.snapshotAppendTarget(body.targetPath as string, status.connection);
    return { targetPath: original.path, captureType: body.captureType as SectionCaptureType, anchors: captureSectionAnchors(original.content) };
  }
  private assertSectionAuthorization(target: string, connection: KnowledgeConnection) {
    if (!connection.allowedDirectories.some(dir => dir === "." || target === dir || target.startsWith(dir + "/"))) return fail(`目标 ${target} 不在已授权目录内；本次不会读取或写入，请先在设置中明确授权对应目录`, "SECTION_TARGET_UNAUTHORIZED", 403);
  }
  private async source(input: KnowledgeSaveInput) {
    await this.assertHostDraft(input);
    const project = await this.project(input.projectId);
    if (project.status === "missing" || !path.isAbsolute(project.path) || await fs.realpath(project.path) !== project.path) return fail("草稿项目不存在或包含符号链接", "SOURCE_FORBIDDEN", 403);
    const { item } = await getProjectContent(project.path, input.contentId);
    const target = path.join(project.path, "content", "items", `${input.contentId}.md`);
    if (item.kind !== "text" || item.tool !== "创作会话" || item.path !== target || await fs.realpath(target) !== target) return fail("只支持当前项目内已保存的会话文字草稿", "SOURCE_FORBIDDEN", 403);
    const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await storageFstat(handle);
      if (!before.isFile() || before.size > KNOWLEDGE_LIMITS.fileBytes) return fail("草稿需要是 1 MiB 以内的普通文字文件", "SOURCE_TOO_LARGE", 413);
      const buffer = Buffer.alloc(KNOWLEDGE_LIMITS.fileBytes + 1); let total = 0;
      while (total < buffer.length) { const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null); if (!bytesRead) break; total += bytesRead; }
      const after = await storageFstat(handle); const current = await storageLstat(target);
      if (total > KNOWLEDGE_LIMITS.fileBytes) return fail("草稿超过 1 MiB 上限", "SOURCE_TOO_LARGE", 413);
      if (!sameIdentity(before, after) || !sameIdentity(after, current) || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || await fs.realpath(target) !== target) return fail("草稿读取期间变化，请重新预览", "SOURCE_CHANGED", 409);
      const raw = buffer.subarray(0, total);
      let content: string;
      try { content = new TextDecoder("utf-8", { fatal: true }).decode(raw); } catch { return fail("草稿不是有效的 UTF-8 文字", "SOURCE_INVALID"); }
      if (!content.trim()) return fail("草稿正文为空", "SOURCE_EMPTY");
      return { title: item.title, content, draftSource: item.source, sha256: hash(raw), sourcePath: target, bytes: raw, identity: storageIdentity(after) };
    } finally { await handle.close(); }
  }
  async preview(value: unknown): Promise<KnowledgeSavePreview> {
    for (const [id, saved] of this.previews) if (saved.preview.expiresAt <= this.now()) this.previews.delete(id);
    if (this.previews.size + this.pendingPreviews >= 32) return fail("待确认预览过多，请稍后重试", "PREVIEW_LIMIT", 409);
    this.pendingPreviews++;
    try { return await this.previewReserved(value); }
    finally { this.pendingPreviews--; }
  }
  private async previewReserved(value: unknown, zone?: string): Promise<KnowledgeSavePreview> {
    await this.assertResources();
    const section = !!value && typeof value === "object" && (value as { operation?: unknown }).operation === "section_append";
    const body = fields(value, ["projectId", "contentId", "targetPath", "operation", ...(section ? ["captureType", "anchor"] : [])]);
    if (typeof body.projectId !== "string" || !body.projectId || body.projectId.length > 200 || typeof body.contentId !== "string" || !uuid.test(body.contentId) || typeof body.targetPath !== "string" || body.targetPath.length > 500 || (!["create_only", "append", "replace_zone", "section_append"].includes(String(body.operation)))) return fail("请明确选择保存方式、项目草稿与单篇目标", "INVALID_SAVE_REQUEST");
    if (section) { this.validateSectionTarget(body); if (typeof body.anchor !== "string" || !body.anchor || body.anchor.length > 500) return fail("请选择真实且唯一的目标章节", "SECTION_ANCHOR_INVALID"); }
    const input = body as unknown as KnowledgeSaveInput;
    const status = await this.library.status();
    if (!status.connection?.enabled || !status.health.ok) return fail(status.health.error || "知识库连接不可用", "KNOWLEDGE_UNAVAILABLE", 403);
    const connection = status.connection;
    if (section) this.assertSectionAuthorization(input.targetPath, connection);
    const original = input.operation !== "create_only" ? await this.library.snapshotAppendTarget(input.targetPath, connection) : undefined;
    const location = original ?? await this.library.validateCreateTarget(input.targetPath, connection);
    const source = await this.source(input);
    await this.library.assertConnection(connection);
    // 最终字节在预览时冻结，不在确认时重新排版。
    const originalContent = original?.content ?? "";
    const separator = !originalContent || /\n\r?\n$/.test(originalContent) ? "" : originalContent.endsWith("\n") ? "\n" : "\n\n";
    let current: CurrentCaptureCase | undefined;
    if (input.operation === "replace_zone" || section) {
      if (!this.currentCapture) return fail("当前环境未接入当前区更新，请检查记录流程依赖", "CURRENT_UNAVAILABLE", 500);
      try { current = section ? await this.currentCapture.previewSection(original!.bytes, source.content, path.basename(location.target), input.captureType!, input.anchor!) : zone ? await this.currentCapture.previewZone(original!.bytes, source.content, path.basename(location.target), zone) : await this.currentCapture.preview(original!.bytes, source.content, path.basename(location.target)); }
      catch (error) { if (error instanceof KnowledgeCurrentCaptureError) throw new KnowledgeSaveError(error.message, error.code, 409, [], location.target, "not_written"); throw error; }
    }
    const addedContent = current ? source.content : (original ? separator : "") + source.content.trim() + "\n";
    const content = current ? current.output.toString("utf8") : originalContent + addedContent;
    const bytes = Buffer.byteLength(content); const sha256 = hash(content);
    if (bytes > KNOWLEDGE_LIMITS.fileBytes) return fail("最终知识页超过 1 MiB 上限", "TARGET_TOO_LARGE", 413);
    const previewId = randomUUID(); const expiresAt = this.now() + KNOWLEDGE_SAVE_TTL_MS;
    const details = { previewId, expiresAt, targetPath: location.path, target: location.target, title: source.title,
      content, originalContent, addedContent, ...(source.draftSource ? { draftSource: source.draftSource } : {}), ...(original ? { originalSha256: hash(original.bytes) } : {}),
      diff: current ? current.diff : original ? `--- ${location.path}\n+++ ${location.path}\n原文完整保留（${original.bytes.length} 字节）；仅在文件末尾追加以下内容：\n${addedContent.split("\n").map((line) => "+" + line).join("\n")}\n` : `--- /dev/null\n+++ ${location.path}\n@@ -0,0 +1,${content.split("\n").length - 1} @@\n${content.slice(0, -1).split("\n").map((line) => "+" + line).join("\n")}\n`, bytes, sha256, sourceSha256: source.sha256,
      operation: input.operation, version: KNOWLEDGE_SAVE_VERSION, ...(section ? { captureType: input.captureType, anchor: input.anchor } : {}) };
    const preview = { ...details, previewHash: hash(JSON.stringify({ ...details, input, connection, location: { ...location, bytes: undefined }, sourcePath: source.sourcePath, sourceIdentity: source.identity })) };
    for (const [id, saved] of this.previews) if (saved.preview.expiresAt <= this.now()) this.previews.delete(id);
    if (this.previews.size >= 32) return fail("待确认预览过多，请稍后重试", "PREVIEW_LIMIT", 409);
    this.previews.set(previewId, { input: { ...input }, connection, location, sourcePath: source.sourcePath, sourceIdentity: source.identity, sourceBytes: source.bytes, original, preview, current });
    return { ...preview };
  }
  protected async writeContent(handle: FileHandle, content: string) { await handle.writeFile(content, "utf8"); await handle.sync(); }
  /** 返回宿主私有能力；HTTP 层仅持有普通保存器，不接收 zone 或 authority。 */
  namedZoneWriter(authority: object) {
    return async (value: KnowledgeSaveInput, zone: string, guard: () => Promise<void>, owner: KnowledgeBoundSaveOwner) => {
      if (owner.authority !== authority || value.operation !== "replace_zone") return fail("同步预览授权不匹配", "PREVIEW_OWNER_MISMATCH", 403);
      if (this.previews.size + this.pendingPreviews >= 32) return fail("待确认预览过多", "PREVIEW_LIMIT", 409);
      this.pendingPreviews++;
      try {
        await guard(); const preview = await this.previewReserved(value, zone);
        const binding = this.previews.get(preview.previewId)!;
        binding.sourceGuard = guard; binding.boundOwner = { ...owner };
        await guard(); return preview;
      } finally { this.pendingPreviews--; }
    };
  }
  /** 仅宿主服务传入冻结来源校验；HTTP 请求不能提供回调。 */
  async previewBound(value: unknown, guard: () => Promise<void>, owner: KnowledgeBoundSaveOwner): Promise<KnowledgeSavePreview> {
    await guard(); const preview = await this.preview(value);
    this.previews.get(preview.previewId)!.sourceGuard = guard;
    this.previews.get(preview.previewId)!.boundOwner = { ...owner };
    await guard(); return preview;
  }
  async previewMocBound(value: unknown, guard: () => Promise<void>, owner: KnowledgeBoundSaveOwner): Promise<KnowledgeMocPreview> {
    await guard(); const preview = await this.previewMoc(value);
    if (preview.status === "preview") { this.previews.get(preview.previewId)!.sourceGuard = guard; this.previews.get(preview.previewId)!.boundOwner = { ...owner }; }
    await guard(); return preview;
  }
  async previewMoc(value: unknown): Promise<KnowledgeMocPreview> {
    const body = fields(value, ["sourcePath", "expectedSourceSha", "mocPath"]);
    if (typeof body.sourcePath !== "string" || typeof body.mocPath !== "string" || body.sourcePath.length > 500 || body.mocPath.length > 500 || typeof body.expectedSourceSha !== "string" || !/^[a-f0-9]{64}$/.test(body.expectedSourceSha)) return fail("请选择已保存知识页和已有项目导航页", "INVALID_MOC_REQUEST");
    // 字段只作待核实引用，链接正文全部由服务端生成。
    if ([body.sourcePath, body.mocPath].some((value) => /[\x00-\x1f\x7f-\x9f\[\]()#|`<>\\*{}_!]/.test(value))) return fail("路径包含不能安全写入链接的字符", "INVALID_MOC_PATH");
    const project = body.mocPath.match(/^(项目\/[^/]+)\/MOC\.md$/);
    if (!project || !body.sourcePath.startsWith(project[1]! + "/") || body.sourcePath === body.mocPath) return fail("请选择同项目目录中的知识页和项目 MOC.md；根目录导航页不在本次范围", "MOC_PROJECT_MISMATCH");
    const status = await this.library.status();
    if (!status.connection?.enabled || !status.health.ok) return fail(status.health.error || "知识库连接不可用", "KNOWLEDGE_UNAVAILABLE", 403);
    const connection = status.connection;
    const source = await this.library.snapshotAppendTarget(body.sourcePath, connection);
    if (hash(source.bytes) !== body.expectedSourceSha) return fail("已保存知识页已变化，请重新核对来源", "SOURCE_CHANGED", 409);
    const original = await this.library.snapshotAppendTarget(body.mocPath, connection);
    const bodyContent = mocBody(original.content); const linkTarget = source.path.replace(/\.md$/i, "");
    if ([...bodyContent.text.matchAll(/\[\[([^\]\n]+)\]\]/g)].some((match) => match[1]!.split("|")[0]!.replace(/\.md$/i, "") === linkTarget)) return { status: "already_linked", sourcePath: source.path, targetPath: original.path };
    const reading = bodyContent.headings.filter((entry) => entry.level === 2 && entry.title === "延伸阅读");
    if (reading.length > 1 || (reading.length === 1 && bodyContent.headings.some((entry) => entry.index > reading[0]!.index && entry.level <= 2))) return fail("延伸阅读不是可安全末尾追加的章节，请手动处理导航页", "MOC_STRUCTURE_UNSUPPORTED");
    const separator = /\n\r?\n$/.test(original.content) ? "" : original.content.endsWith("\n") ? "\n" : "\n\n";
    const addedContent = separator + (reading.length ? "" : "## 延伸阅读\n\n") + `- [[${linkTarget}]]\n`;
    const content = original.content + addedContent; const bytes = Buffer.byteLength(content);
    if (bytes > KNOWLEDGE_LIMITS.fileBytes) return fail("导航页追加后超过 1 MiB 上限", "TARGET_TOO_LARGE", 413);
    const details: KnowledgeSavePreview = { previewId: randomUUID(), previewHash: "", expiresAt: this.now() + KNOWLEDGE_SAVE_TTL_MS, targetPath: original.path, target: original.target, title: "加入项目导航页", content, originalContent: original.content, addedContent, bytes, sha256: hash(content), sourceSha256: hash(source.bytes), originalSha256: hash(original.bytes), operation: "append", version: KNOWLEDGE_SAVE_VERSION, diff: `--- ${original.path}\n+++ ${original.path}\n仅末尾追加：\n${addedContent.split("\n").map((line) => "+" + line).join("\n")}\n` };
    details.previewHash = hash(JSON.stringify({ ...details, connection, sourcePath: source.path, sourceIdentity: source.identity, targetIdentity: original.identity, rootIdentity: original.rootIdentity, parentIdentity: original.parentIdentity }));
    for (const [id, saved] of this.previews) if (saved.preview.expiresAt <= this.now()) this.previews.delete(id);
    if (this.previews.size + this.pendingPreviews >= 32) return fail("待确认预览过多，请稍后重试", "PREVIEW_LIMIT", 409);
    this.previews.set(details.previewId, { input: { projectId: "", contentId: "", targetPath: original.path, operation: "append" }, connection, location: original, sourcePath: source.target, sourceIdentity: source.identity, sourceBytes: source.bytes, original, preview: details, mocSource: source });
    return { ...details, status: "preview", sourcePath: source.path };
  }
  confirmMoc(value: unknown): Promise<KnowledgeSaveResult> { return this.confirm(value, true); }
  confirmBound(value: unknown, owner: KnowledgeBoundSaveOwner): Promise<KnowledgeSaveResult> { return this.confirmInternal(value, owner.action === "moc", owner); }
  private async assertSource(binding: Binding) {
    await binding.sourceGuard?.();
    if (binding.mocSource) {
      const source = await this.library.snapshotAppendTarget(binding.mocSource.path, binding.connection);
      if (!sameIdentity(source.identity, binding.sourceIdentity) || !sameIdentity(source.rootIdentity, binding.mocSource.rootIdentity) || !sameIdentity(source.parentIdentity, binding.mocSource.parentIdentity) || !source.bytes.equals(binding.sourceBytes) || hash(source.bytes) !== binding.preview.sourceSha256) return fail("源知识页已变化，请重新预览", "SOURCE_CHANGED", 409);
      return;
    }
    const source = await this.source(binding.input);
    if (source.sha256 !== binding.preview.sourceSha256 || JSON.stringify(source.draftSource) !== JSON.stringify(binding.preview.draftSource) || !source.bytes.equals(binding.sourceBytes) || source.sourcePath !== binding.sourcePath || !sameIdentity(source.identity, binding.sourceIdentity)) return fail("源草稿已变化，请重新预览", "SOURCE_CHANGED", 409);
  }
  private async assertLocation(binding: Binding, opened?: StorageIdentity) {
    await this.library.assertConnection(binding.connection);
    const root = await storageLstat(binding.connection.root); const parent = await storageLstat(binding.location.parent);
    if (!root.isDirectory() || !parent.isDirectory() || root.isSymbolicLink() || parent.isSymbolicLink() ||
      !sameIdentity(root, binding.location.rootIdentity) || !sameIdentity(parent, binding.location.parentIdentity) ||
      await fs.realpath(binding.connection.root) !== binding.connection.root || await fs.realpath(binding.location.parent) !== binding.location.parent) return fail("新页父目录已变化，请重新预览", "TARGET_CHANGED", 409);
    if (opened) {
      const current = await storageLstat(binding.location.target);
      if (!current.isFile() || current.isSymbolicLink() || !sameIdentity(current, opened) || await fs.realpath(binding.location.target) !== binding.location.target) return fail("创建期间目标路径已变化，未验证保存", "TARGET_CHANGED", 409);
    } else if (binding.original) {
      const fresh = await this.library.snapshotAppendTarget(binding.location.path, binding.connection);
      if (!sameIdentity(fresh.parentIdentity, binding.location.parentIdentity) || !sameIdentity(fresh.rootIdentity, binding.location.rootIdentity) || !sameIdentity(fresh.identity, binding.original.identity) || !fresh.bytes.equals(binding.original.bytes) || hash(fresh.bytes) !== binding.preview.originalSha256) return fail("已有知识页已变化，请重新预览", "TARGET_CHANGED", 409);
    } else {
      const fresh = await this.library.validateCreateTarget(binding.location.path, binding.connection);
      if (!sameIdentity(fresh.parentIdentity, binding.location.parentIdentity) || !sameIdentity(fresh.rootIdentity, binding.location.rootIdentity)) return fail("新页父目录已变化，请重新预览", "TARGET_CHANGED", 409);
    }
  }
  async confirm(value: unknown, moc = false): Promise<KnowledgeSaveResult> {
    return this.confirmInternal(value, moc);
  }
  private async confirmInternal(value: unknown, moc: boolean, owner?: KnowledgeBoundSaveOwner): Promise<KnowledgeSaveResult> {
    await this.assertResources();
    const body = fields(value, ["previewId", "expectedPreviewHash", "confirmed"]);
    if (typeof body.previewId !== "string" || !uuid.test(body.previewId) || typeof body.expectedPreviewHash !== "string" || !/^[a-f0-9]{64}$/.test(body.expectedPreviewHash) || body.confirmed !== true) return fail("需要明确确认这次单篇保存", "CONFIRMATION_REQUIRED");
    const binding = this.previews.get(body.previewId);
    if (!binding) return fail("预览已消费或不存在，请重新预览", "PREVIEW_UNAVAILABLE", 409);
    const expected = binding.boundOwner;
    if (expected ? !owner || expected.authority !== owner.authority || expected.runId !== owner.runId || expected.entryId !== owner.entryId || expected.action !== owner.action : !!owner) return fail("此预览仅能由所属沉淀条目确认，普通保存入口不可执行", "PREVIEW_OWNER_MISMATCH", 403);
    if (Boolean(binding.mocSource) !== moc) return fail("预览与确认操作不匹配", "INVALID_SAVE_REQUEST");
    // 在首个 await 前消费。成功、失败或重复提交都不能再次执行同一预览。
    this.previews.delete(body.previewId);
    const preview = binding.preview;
    if (preview.previewHash !== body.expectedPreviewHash || preview.expiresAt <= this.now()) return fail("预览不匹配或已过期，请重新预览", "PREVIEW_CHANGED", 409);
    const release = reserveKnowledgeTargets([binding.location.target]);
    if (!release) throw new KnowledgeSaveError("同一知识页正在保存，请重新预览", "TARGET_BUSY", 409, [], preview.target, "not_written");
    try {
    await this.assertSource(binding);
    await this.assertLocation(binding);
    if (binding.current) return await this.replaceCurrent(binding);
    if (process.platform === 'win32') return await this.windowsWrite(binding);
    if (binding.original) return await this.append(binding);
    let handle: FileHandle;
    try { handle = await fs.open(binding.location.target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); }
    catch (error) { return fail((error as NodeJS.ErrnoException).code === "EEXIST" ? "目标已存在，不会覆盖" : "新页无法创建，请检查本机权限", (error as NodeJS.ErrnoException).code === "EEXIST" ? "TARGET_EXISTS" : "CREATE_FAILED", (error as NodeJS.ErrnoException).code === "EEXIST" ? 409 : 500); }
    let written = false;
    try {
      const identity = await storageFstat(handle);
      await this.assertLocation(binding, identity);
      await this.assertSource(binding);
      await this.writeContent(handle, preview.content); written = true;
      await this.assertLocation(binding, identity);
      await handle.close();
      const read = await this.library.read(preview.targetPath, binding.connection);
      if (read.size !== preview.bytes || hash(read.content) !== preview.sha256 || read.content !== preview.content) return fail("新页已创建，读回正文不一致；请核对目标文件", "READBACK_MISMATCH", 500);
      await this.assertLocation(binding, identity);
      await this.assertSource(binding);
      return { status: "saved", path: preview.targetPath, target: preview.target, content: read.content, bytes: read.size, sha256: preview.sha256, operation: preview.operation };
    } catch (error) {
      throw new KnowledgeSaveError(written ? "新页已创建，但读回或路径验证未完成；请核对文件，不会自动覆盖重试" : "新页创建未完成，可能保留空文件或部分正文；请核对目标路径，不会自动删除",
        error instanceof KnowledgeSaveError ? error.code : error instanceof KnowledgeLibraryError ? error.code : written ? "READBACK_FAILED" : "WRITE_FAILED", 500, [preview.target], preview.target, written ? "created_unverified" : "partial");
    } finally { await handle.close().catch(() => undefined); }
    } catch (error) {
      if (error instanceof KnowledgeSaveError && error.stage) throw error;
      throw new KnowledgeSaveError(error instanceof Error ? error.message : "保存前校验失败", error instanceof KnowledgeSaveError || error instanceof KnowledgeLibraryError ? error.code : "VALIDATION_FAILED", error instanceof KnowledgeSaveError ? error.status : 409, [], preview.target, "not_written");
    } finally { release(); }
  }
  private async replaceCurrent(binding: Binding): Promise<KnowledgeSaveResult> {
    const preview = binding.preview; let attempted = false;
    try {
      await this.currentCapture!.assertCase(binding.current!);
      await this.currentCapture!.confirm(binding.current!, binding.location.parent, async () => {
        await this.assertSource(binding); await this.assertLocation(binding);
        attempted = true;
      }, binding.location.parentIdentity);
      await this.assertSource(binding);
      await this.currentCapture!.assertCase(binding.current!);
      const read = await this.library.snapshotAppendTarget(preview.targetPath, binding.connection);
      if (!sameIdentity(read.rootIdentity, binding.location.rootIdentity) || !sameIdentity(read.parentIdentity, binding.location.parentIdentity) || !read.bytes.equals(binding.current!.output) || read.content !== preview.content || hash(read.bytes) !== preview.sha256 || read.bytes.length !== preview.bytes) return fail("当前区更新后正文或路径与预览不一致", "READBACK_MISMATCH", 500);
      return { status: "saved", path: preview.targetPath, target: preview.target, content: read.content, bytes: read.bytes.length, sha256: preview.sha256, operation: preview.operation };
    } catch (error) {
      throw new KnowledgeSaveError(attempted ? "知识页更新结果未完全核验，请核对目标页；原文副本已保留，不会自动重试或回滚" : error instanceof Error ? error.message : "知识页更新前检查未通过",
        error instanceof KnowledgeCurrentCaptureError || error instanceof KnowledgeSaveError || error instanceof KnowledgeLibraryError ? error.code : "CURRENT_UPDATE_FAILED", attempted ? 500 : 409, [], preview.target, attempted ? "update_unverified" : "not_written");
    }
  }
  private async windowsWrite(binding: Binding): Promise<KnowledgeSaveResult> {
    const preview = binding.preview; let attempted = false;
    if (!this.library.storagePython) return fail('知识库安全保存运行资源不可用', 'STORAGE_UNAVAILABLE', 500);
    try {
      await this.assertSource(binding); await this.assertLocation(binding);
      attempted = true;
      const original = binding.original;
      const result = await windowsSafeIO(this.library.storagePython, { operation: original ? 'replace' : 'durable_record', root: binding.connection.root, rootIdentity: storageIdentityPair(binding.location.rootIdentity), parent: binding.location.parent, parentIdentity: storageIdentityPair(binding.location.parentIdentity), name: path.basename(binding.location.target), ...(original ? { identity: storageIdentityPair(original.identity), before: hash(original.bytes) } : { first: true }), content: Buffer.from(preview.content).toString('base64'), limit: KNOWLEDGE_LIMITS.fileBytes });
      const read = await this.library.snapshotAppendTarget(preview.targetPath, binding.connection);
      if (JSON.stringify(storageIdentityPair(read.identity)) !== JSON.stringify(result.identity) || !sameIdentity(read.parentIdentity, binding.location.parentIdentity) || !sameIdentity(read.rootIdentity, binding.location.rootIdentity) || !read.bytes.equals(Buffer.from(preview.content)) || hash(read.bytes) !== preview.sha256) return fail('保存已提交，但正文或精确身份读回不一致，请核对目标页', 'READBACK_MISMATCH', 500);
      await this.assertLocation(binding, read.identity); await this.assertSource(binding);
      return { status: 'saved', path: preview.targetPath, target: preview.target, content: read.content, bytes: read.bytes.length, sha256: preview.sha256, operation: preview.operation };
    } catch (error) {
      throw new KnowledgeSaveError(error instanceof Error ? error.message : '保存结果需要核对，不会自动重试', error instanceof KnowledgeSaveError || error instanceof KnowledgeLibraryError ? error.code : 'WINDOWS_WRITE_FAILED', attempted ? 500 : 409, [], preview.target, attempted ? binding.original ? 'appended_unverified' : 'created_unverified' : 'not_written');
    }
  }
  private async append(binding: Binding): Promise<KnowledgeSaveResult> {
    const preview = binding.preview; const original = binding.original!;
    // 不带 CREATE/TRUNC。O_APPEND 保留原字节，但不能锁住其他程序的写入。
    let handle: FileHandle;
    try { handle = await fs.open(binding.location.target, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW); }
    catch { throw new KnowledgeSaveError("已有知识页无法打开，本次未追加", "APPEND_OPEN_FAILED", 403, [], preview.target, "not_written"); }
    let attempted = false; let written = false;
    try {
      const identity = await storageFstat(handle);
      if (!identity.isFile() || !sameIdentity(identity, original.identity)) return fail("已有知识页已替换，请重新预览", "TARGET_CHANGED", 409);
      await this.assertLocation(binding);
      await this.assertSource(binding);
      // 最后一次校验仍使用已打开的原文件，避免仅依赖 mtime 或路径。
      const before = Buffer.alloc(original.bytes.length + 1); let total = 0;
      while (total < before.length) { const { bytesRead } = await handle.read(before, total, before.length - total, total); if (!bytesRead) break; total += bytesRead; }
      if (total !== original.bytes.length || !before.subarray(0, total).equals(original.bytes)) return fail("已有知识页正文已变化，请重新预览", "TARGET_CHANGED", 409);
      await this.assertLocation(binding, identity);
      attempted = true;
      await this.writeContent(handle, preview.addedContent); written = true;
      await this.assertLocation(binding, identity);
      await this.assertSource(binding);
      const read = await this.library.snapshotAppendTarget(preview.targetPath, binding.connection);
      if (!sameIdentity(read.identity, identity) || read.bytes.length !== preview.bytes || !read.bytes.subarray(0, original.bytes.length).equals(original.bytes) || hash(read.bytes) !== preview.sha256 || read.content !== preview.content) return fail("追加已执行，但最终正文与预览不一致；请核对目标文件", "READBACK_MISMATCH", 500);
      await this.assertLocation(binding, identity);
      await this.assertSource(binding);
      return { status: "saved", path: preview.targetPath, target: preview.target, content: read.content, bytes: read.bytes.length, sha256: preview.sha256, operation: "append" };
    } catch (error) {
      throw new KnowledgeSaveError(!attempted ? "追加前校验未通过，本次未写入；请重新预览" : written ? "追加已执行，但读回或最终校验未完成；请核对这一文件，不会自动重试" : "追加未完成，文件可能已追加部分正文；请核对这一文件，不会自动回滚",
        error instanceof KnowledgeSaveError || error instanceof KnowledgeLibraryError ? error.code : written ? "READBACK_FAILED" : attempted ? "APPEND_FAILED" : "VALIDATION_FAILED", attempted ? 500 : 409, [], preview.target, !attempted ? "not_written" : written ? "appended_unverified" : "append_partial");
    } finally { await handle.close().catch(() => undefined); }
  }
}
