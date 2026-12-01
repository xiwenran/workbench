import { storageLstat, storageFstat, storageIdentity, sameStorageIdentity } from './windows-safe-io.js';
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { auditEchoMatrix, type EchoKnowledgeRoute, type EchoMatrixAudit } from "./echo-matrix-audit.js";
import { KnowledgeLibrary, type KnowledgeConnection } from "./knowledge-library.js";
import { KnowledgeCurrentReader } from "./knowledge-current-reader.js";
import { KnowledgeSaveService, KnowledgeSaveError, type KnowledgeSavePreview, type KnowledgeSaveConfirmInput, type KnowledgeBoundSaveOwner } from "./knowledge-save-service.js";

export interface EchoSyncRoute extends EchoKnowledgeRoute { routeId: string }
export interface EchoSyncRoutes { routes: EchoSyncRoute[]; reason: string; unauthorized: number; sourceConfigured?: boolean }
export interface EchoSyncPreview extends KnowledgeSavePreview { route: EchoSyncRoute; sourceContent: string; sourceFileSha256: string; draftContent: string; draftProjectId: string; draftContentId: string }
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const id = (route: EchoKnowledgeRoute) => hash(JSON.stringify([route.sourceFile, route.section, route.article, route.zone]));
const fail = (message: string, code = "SYNC_REQUEST_INVALID", status: 400 | 403 | 409 | 500 = 400): never => { throw new KnowledgeSaveError(message, code, status); };
function fields(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== keys.sort().join(",")) return fail("同步请求字段无效");
  return value as Record<string, unknown>;
}

/** 固定映射宿主入口。正文只来自保存草稿；语义关系由本人审阅确认。 */
export class EchoSyncWriteService {
  private authority = Object.freeze({});
  private writer: ReturnType<KnowledgeSaveService["namedZoneWriter"]>;
  private previews = new Map<string, { owner: KnowledgeBoundSaveOwner; preview: EchoSyncPreview; saveHash: string }>();
  constructor(private library: KnowledgeLibrary, private saver: KnowledgeSaveService, private reader: KnowledgeCurrentReader,
    private sourceRoot = path.join(os.homedir(), "Echo"), private audit: () => Promise<EchoMatrixAudit> = () => auditEchoMatrix(sourceRoot),
    private maintenance?: { root(): Promise<string>; audit(): Promise<EchoMatrixAudit> }) {
    this.writer = saver.namedZoneWriter(this.authority);
  }
  private async map() {
    const root = this.maintenance ? await this.maintenance.root() : this.sourceRoot;
    const file = path.join(root, "docs/obsidian-sync-map.yml");
    if (await fs.realpath(file) !== file) return fail("同步映射路径不安全", "SYNC_MAP_INVALID", 403);
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await storageFstat(handle);
      if (!before.isFile() || before.size > 1024 * 1024) return fail("同步映射不是有效普通文件", "SYNC_MAP_INVALID", 403);
      const raw = Buffer.alloc(before.size + 1); let total = 0;
      while (total < raw.length) { const read = await handle.read(raw, total, raw.length - total, null); if (!read.bytesRead) break; total += read.bytesRead; }
      const after = await storageFstat(handle); const current = await storageLstat(file);
      if (!sameStorageIdentity(before, after) || !sameStorageIdentity(after, current) || total !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || await fs.realpath(file) !== file) return fail("映射读取期间变化", "SYNC_MAP_CHANGED", 409);
      try { new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, total)); } catch { return fail("同步映射不是 UTF-8", "SYNC_MAP_INVALID"); }
      return { root, sha256: hash(raw.subarray(0, total)), ...storageIdentity(after) };
    } finally { await handle.close(); }
  }
  private async available(): Promise<EchoSyncRoutes> {
    let matrix: EchoMatrixAudit;
    try { matrix = this.maintenance ? await this.maintenance.audit() : await this.audit(); }
    catch (error) { if (error instanceof KnowledgeSaveError && error.code === "MAINTENANCE_NOT_CONFIGURED") return { routes: [], reason: error.message, unauthorized: 0 }; throw error; }
    const config = matrix.routeConfig;
    if (!config || config.state !== "passed" || !config.root || !config.targets) return { routes: [], reason: "映射配置尚未通过核对", unauthorized: 0 };
    const status = await this.library.status(); const connection = status.connection;
    if (!connection?.enabled || !status.health.ok || connection.root !== config.root) return { routes: [], reason: "知识库连接不可用或与固定映射库根不一致", unauthorized: config.targets.length };
    const allowed = config.targets.filter(route => connection.allowedDirectories.some(dir => dir === "." || route.article.startsWith(dir + "/")));
    return { routes: allowed.map(route => ({ ...route, routeId: id(route) })), reason: allowed.length ? "只展示当前授权范围内的固定映射" : "当前授权目录与同步映射没有交集；没有读取任何目标正文", unauthorized: config.targets.length - allowed.length };
  }
  routes() { return this.available(); }
  async routesBound(expected: KnowledgeConnection) {
    await this.library.assertConnection(expected); const routes = await this.available(); await this.library.assertConnection(expected); return routes;
  }
  async readContextBound(routeId: string, expected: KnowledgeConnection) {
    await this.library.assertConnection(expected);
    const mapped = await this.map(); const route = (await this.routesBound(expected)).routes.find(value => value.routeId === routeId);
    if (!route) return fail("同步关系未授权", "SYNC_ROUTE_UNAUTHORIZED", 403);
    const source = await this.reader.ruleSource(route.sourceFile, route.section);
    const target = await this.reader.read({ path: route.article, zone: route.zone }, expected);
    if (target.status !== "ok") return fail("固定目标区不可读取", "SYNC_TARGET_UNAVAILABLE", 409);
    await this.library.assertConnection(expected);
    const fresh = await this.reader.ruleSource(route.sourceFile, route.section);
    if (JSON.stringify(mapped) !== JSON.stringify(await this.map()) || source.sha256 !== fresh.sha256 || JSON.stringify(source.identity) !== JSON.stringify(fresh.identity)) return fail("同步来源变化", "SYNC_SOURCE_CHANGED", 409);
    return { route, sourceContent: source.read.content, sourceFileSha256: source.sha256, targetContent: target.content, mapFingerprint: hash(JSON.stringify(mapped)), targetZoneSha256: hash(target.content) };
  }
  async preview(value: unknown): Promise<EchoSyncPreview> {
    const body = fields(value, ["projectId", "contentId", "routeId"]);
    if (typeof body.projectId !== "string" || typeof body.contentId !== "string" || typeof body.routeId !== "string") return fail("请选择项目草稿与固定同步关系");
    const mapped = await this.map(); const route = (await this.available()).routes.find(route => route.routeId === body.routeId);
    if (!route) return fail("同步关系不存在或没有获得目标目录授权", "SYNC_ROUTE_UNAUTHORIZED", 403);
    const source = await this.reader.ruleSource(route.sourceFile, route.section);
    const guard = async () => {
      const freshMap = await this.map();
      if (JSON.stringify(freshMap) !== JSON.stringify(mapped)) return fail("同步映射已变化，请重新预览", "SYNC_MAP_CHANGED", 409);
      const freshRoute = (await this.available()).routes.find(candidate => candidate.routeId === route.routeId);
      if (JSON.stringify(freshRoute) !== JSON.stringify(route)) return fail("同步关系或授权已变化，请重新预览", "SYNC_ROUTE_CHANGED", 409);
      const fresh = await this.reader.ruleSource(route.sourceFile, route.section);
      if (fresh.sha256 !== source.sha256 || JSON.stringify(fresh.identity) !== JSON.stringify(source.identity)) return fail("规则来源已变化，请重新预览", "SYNC_SOURCE_CHANGED", 409);
    };
    const owner: KnowledgeBoundSaveOwner = { authority: this.authority, runId: route.routeId, entryId: body.contentId, action: "entry" };
    const saved = await this.writer({ projectId: body.projectId, contentId: body.contentId, targetPath: route.article, operation: "replace_zone" }, route.zone, guard, owner);
    const hostContext = (saved.draftSource as import("./project-content-store.js").ProjectContentItem["source"])?.hostSyncContext;
    if (hostContext) {
      const connection = (await this.library.status()).connection;
      if (!connection) return fail("同步连接失效", "SYNC_ROUTE_UNAUTHORIZED", 403);
      const fresh = await this.readContextBound(route.routeId, connection);
      if (hostContext.routeId !== route.routeId || hostContext.sourceFileSha256 !== fresh.sourceFileSha256 || hostContext.mapFingerprint !== fresh.mapFingerprint || hostContext.targetZoneSha256 !== fresh.targetZoneSha256) return fail("整理时的同步来源或目标区已变化，请返回会话重新整理", "SYNC_CONTEXT_CHANGED", 409);
    }
    const details = { ...saved, route, sourceContent: source.read.content, sourceFileSha256: source.sha256, draftContent: saved.addedContent, draftProjectId: body.projectId, draftContentId: body.contentId };
    const preview = { ...details, previewHash: hash(JSON.stringify({ details, mapped, sourceIdentity: source.identity })) };
    for (const [key, binding] of this.previews) if (binding.preview.expiresAt <= Date.now()) this.previews.delete(key);
    this.previews.set(preview.previewId, { owner, preview, saveHash: saved.previewHash });
    return preview;
  }
  async confirm(value: unknown) {
    const body = fields(value, ["previewId", "expectedPreviewHash", "confirmed"]);
    if (typeof body.previewId !== "string" || typeof body.expectedPreviewHash !== "string" || body.confirmed !== true) return fail("需要本人核对并明确确认来源与稿件关系", "CONFIRMATION_REQUIRED");
    const binding = this.previews.get(body.previewId);
    if (!binding) return fail("同步预览已消费或不存在", "PREVIEW_UNAVAILABLE", 409);
    this.previews.delete(body.previewId);
    if (binding.preview.previewHash !== body.expectedPreviewHash || binding.preview.expiresAt <= Date.now()) return fail("同步预览已变化或过期", "PREVIEW_CHANGED", 409);
    return this.saver.confirmBound({ previewId: body.previewId, expectedPreviewHash: binding.saveHash, confirmed: true } satisfies KnowledgeSaveConfirmInput, binding.owner);
  }
}
