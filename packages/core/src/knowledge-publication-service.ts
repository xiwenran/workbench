import fs from "node:fs/promises";
import { storageLstat } from './windows-safe-io.js';
import { randomUUID } from "node:crypto";
import { KnowledgeLibrary, type KnowledgeAppendTarget, type KnowledgeConnection, type KnowledgeCreateTarget } from "./knowledge-library.js";
import { KnowledgeCurrentCapture, captureSectionAnchors, type CurrentCaptureCase } from "./knowledge-current-capture.js";
import { maintenanceBackup, maintenanceChange, maintenanceConfirmation, maintenanceConnection, maintenanceFail, maintenanceFields, maintenanceHash, maintenanceId, maintenanceJournal, maintenanceLock, maintenancePreview, maintenanceStructure, maintenanceText, maintenanceUnchanged, maintenanceVersion, sameMaintenanceIdentity, MAINTENANCE_TTL, KnowledgeMaintenanceError, KnowledgeMaintenanceMover, type MaintenancePreview, type MaintenanceResult, type MaintenanceSection } from "./knowledge-maintenance-io.js";

const DRAFTS = "分享/草稿", PUBLISHED = "分享/已发布", BIO = "关于我/个人简介.md";
export interface PublicationInspection { inspectId: string; expiresAt: number; sources: { id: string; path: string }[]; sections: { id: string; title: string }[]; unavailable: string[] }
export interface PublicationPreviewInput { inspectId: string; sourceId: string; sectionId: string; date: string; title: string; platform: string }
interface PublicationCapture {
  previewPublicationRecord(original: Buffer, record: string, targetName: string, anchor: string): Promise<CurrentCaptureCase>;
  assertCase(value: CurrentCaptureCase): Promise<void>;
  confirm(value: CurrentCaptureCase, parent: string, guard: () => Promise<void>, expectedParent?: { dev: number; ino: number }): Promise<void>;
}
interface Inspection { public: PublicationInspection; connection: KnowledgeConnection; bio: KnowledgeAppendTarget; version: string; sections: MaintenanceSection[]; sources: Map<string, { path: string; size?: number; modifiedAt?: string }> }
interface Binding { inspection: Inspection; preview: MaintenancePreview; source: KnowledgeAppendTarget; target: KnowledgeCreateTarget; capture: CurrentCaptureCase }

/** 归档本人已发布文章；不向任何平台发送内容，也不验证平台发布状态。 */
export class KnowledgePublicationService {
  private inspections = new Map<string, Inspection>(); private previews = new Map<string, Binding>();
  constructor(private library: KnowledgeLibrary, private appDataDir: string,
    private capture: PublicationCapture = new KnowledgeCurrentCapture(appDataDir) as unknown as PublicationCapture,
    private mover = new KnowledgeMaintenanceMover(), private version = maintenanceVersion, private now = Date.now) {}
  private prune() { for (const [id, value] of this.inspections) if (value.public.expiresAt <= this.now()) this.inspections.delete(id); for (const [id, value] of this.previews) if (value.preview.expiresAt <= this.now()) this.previews.delete(id); }
  async inspectBound(expected: KnowledgeConnection): Promise<PublicationInspection> { return this.inspect({}, expected); }
  async inspect(value: unknown = {}, expected?: KnowledgeConnection): Promise<PublicationInspection> {
    maintenanceFields(value, []);
    if (expected) await this.library.assertConnection(expected);
    const connection = await maintenanceConnection(this.library, [DRAFTS, PUBLISHED, BIO]), version = await this.version();
    if (expected) await this.library.assertConnection(expected);
    const bio = await this.library.snapshotAppendTarget(BIO, connection), structure = maintenanceStructure(bio.content);
    const anchors = captureSectionAnchors(bio.content), sections = structure.sections.filter(section => anchors.includes(section.title));
    const sources = new Map<string, { path: string; size?: number; modifiedAt?: string }>(); const queue = [DRAFTS]; let visited = 0;
    while (queue.length) {
      if (++visited > 100) return maintenanceFail("草稿目录过多，需先缩小授权范围", "MAINTENANCE_SOURCE_LIMIT");
      const listing = await this.library.list(queue.shift()!, connection);
      if (listing.truncated) return maintenanceFail("草稿清单已截断，本次不提供不完整选择", "MAINTENANCE_SOURCE_LIMIT");
      for (const item of listing.entries) {
        if (item.type === "directory") queue.push(item.path);
        else if (item.path.endsWith(".md")) { if (sources.size >= 100) return maintenanceFail("草稿超过单次 100 篇上限", "MAINTENANCE_SOURCE_LIMIT"); const id = maintenanceHash(`${item.path}:${item.size}:${item.modifiedAt}`); sources.set(id, { path: item.path, size: item.size, modifiedAt: item.modifiedAt }); }
      }
    }
    await maintenanceUnchanged(this.library, connection, [bio]);
    if (version !== await this.version()) return maintenanceFail("流程来源已变化", "MAINTENANCE_VERSION_CHANGED", 409);
    this.prune(); if (this.inspections.size >= 16) return maintenanceFail("待审阅的文章结构过多", "MAINTENANCE_CAPACITY", 409);
    const publicValue: PublicationInspection = { inspectId: randomUUID(), expiresAt: this.now() + MAINTENANCE_TTL, sources: [...sources].map(([id, source]) => ({ id, path: source.path })), sections: sections.map(section => ({ id: section.id, title: section.title })), unavailable: sections.length ? [] : ["个人简介没有可唯一定位的真实章节，不能追加发布记录"] };
    this.inspections.set(publicValue.inspectId, { public: publicValue, connection, bio, version, sections, sources }); return publicValue;
  }
  private async frozen(inspection: Inspection, source?: KnowledgeAppendTarget) {
    await maintenanceUnchanged(this.library, inspection.connection, [inspection.bio, ...(source ? [source] : [])]);
    if (inspection.public.expiresAt <= this.now() || inspection.version !== await this.version()) return maintenanceFail("读取结果过期或流程来源已变化，请重新读取", "MAINTENANCE_VERSION_CHANGED", 409);
  }
  async preview(value: unknown): Promise<MaintenancePreview> {
    const body = maintenanceFields(value, ["inspectId", "sourceId", "sectionId", "date", "title", "platform"]), inspection = this.inspections.get(maintenanceId(body.inspectId));
    if (!inspection) return maintenanceFail("文章结构读取不存在或已过期", "MAINTENANCE_INSPECTION_UNAVAILABLE", 409);
    const listed = inspection.sources.get(maintenanceId(body.sourceId)), section = inspection.sections.find(section => section.id === maintenanceId(body.sectionId));
    if (!listed || !section) return maintenanceFail("源文章或发布记录章节未知，不能执行");
    const date = maintenanceText(body.date, "发布日期", 10), title = maintenanceText(body.title, "文章标题", 200), platform = maintenanceText(body.platform, "平台名称", 100);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + "T00:00:00Z")) || new Date(date + "T00:00:00Z").toISOString().slice(0, 10) !== date || /[\[\]《》]/.test(title) || /[\[\]]/.test(platform)) return maintenanceFail("发布日期、标题或平台名称格式不支持");
    await this.frozen(inspection); await this.mover.ready();
    const source = await this.library.snapshotAppendTarget(listed.path, inspection.connection);
    const stat = await fs.lstat(source.target);
    if (source.bytes.length !== listed.size || stat.mtime.toISOString() !== listed.modifiedAt) return maintenanceFail("源草稿清单之后已变化，请重新读取", "MAINTENANCE_SOURCE_CHANGED", 409);
    const target = await this.library.validateCreateTarget(PUBLISHED + "/" + source.path.slice(DRAFTS.length + 1), inspection.connection);
    if (typeof this.capture.previewPublicationRecord !== "function") return maintenanceFail("文章发布记录适配尚不可用", "PUBLICATION_CAPTURE_UNAVAILABLE", 500);
    const record = `- ${date}《${title}》- [${platform}]`;
    const capture = await this.capture.previewPublicationRecord(inspection.bio.bytes, record, "个人简介.md", section.title);
    await this.frozen(inspection, source);
    const preview = maintenancePreview([
      maintenanceChange(target.path, source.content, source.content, "将已发布文章从草稿归档（全文字节保持）", { sourcePath: source.path }),
      maintenanceChange(BIO, inspection.bio.content, capture.output.toString("utf8"), "在选定现存章节追加发布记录；原流程可能统一行尾", { section: section.title, diff: capture.diff })
    ], inspection.version, this.now());
    this.prune(); if (this.previews.size >= 16) return maintenanceFail("待确认文章预览过多", "MAINTENANCE_CAPACITY", 409);
    this.previews.set(preview.previewId, { inspection, preview, source, target, capture }); return preview;
  }
  async previewBound(value: unknown, expected: KnowledgeConnection): Promise<MaintenancePreview> {
    await this.library.assertConnection(expected);
    const body = maintenanceFields(value, ["inspectId", "sourceId", "sectionId", "date", "title", "platform"]);
    const inspection = this.inspections.get(maintenanceId(body.inspectId));
    if (!inspection || JSON.stringify(inspection.connection) !== JSON.stringify(expected)) return maintenanceFail("维护结构不属于本会话连接", "MAINTENANCE_BINDING_CHANGED", 409);
    const preview = await this.preview(value); await this.library.assertConnection(expected); return preview;
  }
  async getPreviewBound(previewId: string, previewHash: string, expected: KnowledgeConnection): Promise<MaintenancePreview> {
    await this.library.assertConnection(expected);
    const binding = this.previews.get(previewId);
    if (!binding || binding.preview.previewHash !== previewHash || JSON.stringify(binding.inspection.connection) !== JSON.stringify(expected)) return maintenanceFail("维护建议已失效，请返回会话修订", "PREVIEW_UNAVAILABLE", 409);
    await this.frozen(binding.inspection, binding.source); return structuredClone(binding.preview);
  }
  async confirm(value: unknown): Promise<MaintenanceResult> {
    const input = maintenanceConfirmation(value), binding = this.previews.get(input.previewId);
    if (!binding) return maintenanceFail("预览不存在或已消费", "PREVIEW_UNAVAILABLE", 409);
    this.previews.delete(input.previewId);
    if (binding.preview.previewHash !== input.expectedPreviewHash || binding.preview.expiresAt <= this.now()) return maintenanceFail("预览不匹配或已过期", "PREVIEW_CHANGED", 409);
    const release = maintenanceLock([binding.source.target, binding.target.target, binding.inspection.bio.target]);
    let journal: Awaited<ReturnType<typeof maintenanceBackup>> | undefined, moveAttempted = false, bioAttempted = false;
    const checkMoved = async () => {
      try {
        const moved = await this.library.snapshotAppendTarget(binding.target.path, binding.inspection.connection), parent = await storageLstat(binding.source.parent);
        if (!moved.bytes.equals(binding.source.bytes) || !sameMaintenanceIdentity(moved.identity, binding.source.identity) || !sameMaintenanceIdentity(parent, binding.source.parentIdentity) || !sameMaintenanceIdentity(moved.parentIdentity, binding.target.parentIdentity) || !sameMaintenanceIdentity(moved.rootIdentity, binding.source.rootIdentity)) return maintenanceFail("归档后的文章对象、全文或目录已变化", "MAINTENANCE_SOURCE_CHANGED", 409);
        try { await fs.lstat(binding.source.target); return maintenanceFail("原草稿路径再次存在，请核对归档结果", "MAINTENANCE_MOVE_UNVERIFIED", 500); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      } catch (error) {
        if (journal) { journal.result.unverified = [...new Set([...journal.result.unverified, binding.source.path, binding.target.path])]; journal.result.changed = journal.result.changed.filter(value => !journal!.result.unverified.includes(value)); }
        throw error;
      }
    };
    try {
      const beforeMove = () => this.frozen(binding.inspection, binding.source); await beforeMove(); await this.capture.assertCase(binding.capture);
      const location = await this.library.validateCreateTarget(binding.target.path, binding.inspection.connection);
      if (!sameMaintenanceIdentity(location.parentIdentity, binding.target.parentIdentity) || !sameMaintenanceIdentity(location.rootIdentity, binding.target.rootIdentity)) return maintenanceFail("归档目录已变化", "MAINTENANCE_SOURCE_CHANGED", 409);
      journal = await maintenanceBackup(this.appDataDir, [binding.source, binding.inspection.bio]);
      journal.result.unchanged = [binding.source.path, binding.target.path, BIO]; await maintenanceJournal(journal);
      await this.mover.move(this.library, binding.inspection.connection, binding.source, binding.target, beforeMove, () => { moveAttempted = true; });
      journal.result.changed = [binding.source.path, binding.target.path]; journal.result.unchanged = [BIO]; journal.result.status = "partial"; await maintenanceJournal(journal);
      const afterMove = async () => {
        await this.frozen(binding.inspection); await this.capture.assertCase(binding.capture);
        await checkMoved();
      };
      await afterMove(); bioAttempted = true;
      await this.capture.confirm(binding.capture, binding.inspection.bio.parent, afterMove, binding.inspection.bio.parentIdentity);
      const saved = await this.library.snapshotAppendTarget(BIO, binding.inspection.connection);
      if (!saved.bytes.equals(binding.capture.output) || !sameMaintenanceIdentity(saved.parentIdentity, binding.inspection.bio.parentIdentity) || !sameMaintenanceIdentity(saved.rootIdentity, binding.inspection.bio.rootIdentity) || binding.inspection.version !== await this.version()) return maintenanceFail("发布记录最终读回未核实", "MAINTENANCE_READBACK_FAILED", 500);
      await checkMoved();
      journal.result.status = "saved"; journal.result.changed.push(BIO); journal.result.unchanged = []; await maintenanceJournal(journal); return journal.result;
    } catch (error) {
      if (!journal) throw error;
      journal.result.status = journal.result.changed.length || moveAttempted || bioAttempted ? "partial" : "not_written";
      if (moveAttempted && !journal.result.changed.length) journal.result.unverified = [...new Set([...journal.result.unverified, binding.source.path, binding.target.path])];
      if (bioAttempted) journal.result.unverified = [...new Set([...journal.result.unverified, BIO])];
      journal.result.unchanged = journal.result.unchanged.filter(value => !journal!.result.unverified.includes(value)); journal.result.error = error instanceof Error ? error.message : "归档失败";
      try { await maintenanceJournal(journal); } catch (journalError) { journal.result.error += `；操作记录更新失败：${journalError instanceof Error ? journalError.message : "存储错误"}`; }
      throw new KnowledgeMaintenanceError("文章归档未全部完成；请核对已变动对象、备份与操作记录，本次不会自动重试或回滚", error instanceof KnowledgeMaintenanceError ? error.code : "MAINTENANCE_PUBLICATION_FAILED", 500, journal.result);
    } finally { release(); }
  }
}
