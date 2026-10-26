import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { KnowledgeLibrary, knowledgeConnectionScope, type KnowledgeConnection } from './knowledge-library.js';
import { KnowledgeReaderStore } from './knowledge-reader-store.js';
import { KnowledgePageEditor, knowledgeSyncZones, validateOrdinaryKnowledgeEdit } from './knowledge-page-editor.js';
import { KnowledgeCurrentCapture, type CurrentCaptureCase } from './knowledge-current-capture.js';
import { KnowledgeSaveError } from './knowledge-save-service.js';
import { leaseKnowledgeTargets } from './knowledge-target-lock.js';
import { windowsSafeIO } from './windows-safe-io.js';

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export interface KnowledgeCompositeInput { path: string; expectedSourceSha256: string; expectedDocumentId: string; expectedLibraryId: string }
export interface KnowledgeCompositePendingInput { path: string; expectedDocumentId: string; expectedLibraryId: string }
export interface KnowledgeCompositeConfirmation { previewId: string; expectedPreviewHash: string; confirmed: true }
type Step = { type: 'ordinary' | 'current'; selector?: 'current'; before: string; after: string; content: string; current?: Omit<CurrentCaptureCase, 'output'> };
type Identity = { dev: number; ino: number };
type Plan = { previewId: string; path: string; originalContent: string; content: string; sha256: string; expiresAt: number; input: KnowledgeCompositeInput; connection: KnowledgeConnection; draftFingerprint: string; target: string; identity: Identity; parentIdentity: Identity; rootIdentity: Identity; expectedVersions: string[]; steps: Step[]; backupPath: string; recovery?: { previewId: string; completedSteps: number; draftBaseSha256: string } };
type Record = { plan: Plan; previewHash: string; saved: number; attempted?: number; failure?: string; conflict?: boolean; currentIdentity?: Identity; supersededBy?: string; abandoned?: { receiptPath: string; receiptSha256: string } };
export interface KnowledgeCompositePreview { previewId: string; previewHash: string; path: string; originalContent: string; content: string; sha256: string; expiresAt: number; expectedVersions: string[]; backupPath: string; recovery?: { previewId: string; completedSteps: number }; steps: { type: 'ordinary' | 'current'; selector?: 'current'; before: string; after: string }[] }
export interface KnowledgeCompositeStatus extends KnowledgeCompositePreview { status: 'prepared' | 'partial' | 'saved' | 'source_changed' | 'abandoned'; steps: (KnowledgeCompositePreview['steps'][number] & { status: 'saved' | 'failed' | 'unexecuted'; error?: string })[]; remainingContent: string; currentSha256: string; warning?: string }

export interface KnowledgeCompositeAbandonInput { previewId: string; expectedPreviewHash: string; confirmed: true }
export interface KnowledgeCompositeAbandonResult {
  status: 'abandoned'; previewId: string; abandonedPreviewIds: string[]; draftBackupPath: string;
  current: Awaited<ReturnType<KnowledgeReaderStore['snapshot']>>; draftNeedsRebase: boolean;
}

/** 整页计划持久保存在应用目录；库内每步仍由原受控写入路径完成。 */
export class KnowledgeCompositeSaveService {
  private directory: string;
  private inFlight = new Map<string, Promise<KnowledgeCompositeStatus>>();
  constructor(private library: KnowledgeLibrary, private reader: KnowledgeReaderStore, private editor: KnowledgePageEditor, private capture: KnowledgeCurrentCapture, appDataDir: string) { this.directory = path.join(appDataDir, 'knowledge-composite-saves'); }
  private async storage() {
    if (await fs.realpath(path.dirname(this.directory)) !== path.dirname(this.directory)) throw new KnowledgeSaveError('组合保存目录不安全', 'COMPOSITE_STORAGE_INVALID', 500);
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (await fs.realpath(this.directory) !== this.directory) throw new KnowledgeSaveError('组合保存目录不安全', 'COMPOSITE_STORAGE_INVALID', 500);
  }
  private filename(id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new KnowledgeSaveError('组合保存标识无效', 'COMPOSITE_INVALID');
    return path.join(this.directory, id + '.json');
  }
  private async writeDurable(file: string, content: string | Buffer) {
    if (process.platform === 'win32') { await this.windowsRecord(file, content, true); return; }
    const handle = await fs.open(file, 'wx', 0o600);
    try { await handle.writeFile(content); await handle.sync(); } finally { await handle.close(); }
  }
  private async windowsRecord(file: string, content: string | Buffer, first: boolean) {
    if (!this.library.storagePython) throw new KnowledgeSaveError('组合保存安全运行资源不可用', 'COMPOSITE_STORAGE_INVALID', 500);
    const result = await windowsSafeIO(this.library.storagePython, { operation: 'durable_record', parent: path.dirname(file), name: path.basename(file), content: Buffer.from(content).toString('base64'), first, limit: 12 * 1024 * 1024 });
    if (result.durability !== 'file_flush_write_through_move') throw new KnowledgeSaveError('组合保存回执未确认持久写入', 'COMPOSITE_STORAGE_INVALID', 500);
  }
  private async syncDirectory() {
    const handle = await fs.open(this.directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { await handle.sync(); } finally { await handle.close(); }
  }
  private async persist(record: Record, first = false) {
    await this.storage(); const file = this.filename(record.plan.previewId);
    if (process.platform === 'win32') { await this.windowsRecord(file, JSON.stringify(record), first); return; }
    if (first) { await this.writeDurable(file, JSON.stringify(record)); await this.syncDirectory(); return; }
    const temporary = path.join(this.directory, randomUUID() + '.tmp');
    await this.writeDurable(temporary, JSON.stringify(record)); await fs.rename(temporary, file); await this.syncDirectory();
  }
  private async load(id: string): Promise<Record> {
    await this.storage(); const file = this.filename(id);
    const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 12 * 1024 * 1024) throw new Error('invalid record');
      const record = JSON.parse(await handle.readFile('utf8')) as Record;
      if (record.plan.previewId !== id || hash(JSON.stringify(record.plan)) !== record.previewHash || !Number.isInteger(record.saved) || record.saved < 0 || record.saved > record.plan.steps.length) throw new Error('changed record');
      record.abandoned = (await this.abandonIndex())[id] ?? record.abandoned;
      return record;
    } catch { throw new KnowledgeSaveError('组合保存记录不可用，请保留草稿并重新预览', 'COMPOSITE_STORAGE_INVALID', 409); }
    finally { await handle.close(); }
  }
  private async abandonIndex(): Promise<{ [id: string]: NonNullable<Record['abandoned']> }> {
    let handle;
    try { handle = await fs.open(path.join(this.directory, 'abandoned-index.json'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error; }
    try {
      const info = await handle.stat(); if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) throw new Error('invalid index');
      const index = JSON.parse(await handle.readFile('utf8')) as { [id: string]: NonNullable<Record['abandoned']> };
      if (!index || typeof index !== 'object' || Array.isArray(index) || Object.entries(index).some(([id, value]) => !/^[a-f0-9-]{36}$/.test(id) || !value || typeof value.receiptPath !== 'string' || !/^[a-f0-9]{64}$/.test(value.receiptSha256))) throw new Error('invalid index');
      return index;
    } catch { throw new KnowledgeSaveError('终止恢复索引不可用，请保留草稿与恢复副本', 'COMPOSITE_STORAGE_INVALID', 409); }
    finally { await handle.close(); }
  }
  private view(record: Record): KnowledgeCompositePreview {
    const p = record.plan;
    return { previewId: p.previewId, previewHash: record.previewHash, path: p.path, originalContent: p.originalContent, content: p.content, sha256: p.sha256, expiresAt: p.expiresAt, expectedVersions: p.expectedVersions, backupPath: p.backupPath, ...(p.recovery ? { recovery: { previewId: p.recovery.previewId, completedSteps: p.recovery.completedSteps } } : {}), steps: p.steps.map(({ type, selector, before, after }) => ({ type, ...(selector ? { selector } : {}), before, after })) };
  }
  private async findPending(input: KnowledgeCompositePendingInput, fingerprint?: string, includeCompleted = false): Promise<Record | undefined> {
    await this.storage(); const candidates: Record[] = [];
    for (const name of await fs.readdir(this.directory)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
      const record = await this.load(name.slice(0, -5)); const p = record.plan;
      if (record.supersededBy || record.abandoned) continue;
      if (p.path !== input.path || p.input.expectedDocumentId !== input.expectedDocumentId || p.input.expectedLibraryId !== input.expectedLibraryId || fingerprint && p.draftFingerprint !== fingerprint) continue;
      if (record.saved === p.steps.length && !includeCompleted || !record.saved && record.attempted === undefined && p.expiresAt <= Date.now()) continue;
      candidates.push(record);
    }
    return candidates.sort((a, b) => b.plan.expiresAt - a.plan.expiresAt)[0];
  }
  async pending(input: unknown): Promise<KnowledgeCompositeStatus | null> {
    const p = input as KnowledgeCompositePendingInput;
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).sort().join(',') !== 'expectedDocumentId,expectedLibraryId,path' || typeof p.path !== 'string' || typeof p.expectedDocumentId !== 'string' || typeof p.expectedLibraryId !== 'string') throw new KnowledgeSaveError('待恢复页面参数无效', 'COMPOSITE_INVALID');
    const current = await this.reader.snapshot(p.path);
    if (current.state.documentId !== p.expectedDocumentId || current.state.libraryId !== p.expectedLibraryId) throw new KnowledgeSaveError('页面身份已变，请刷新核对', 'COMPOSITE_CONTEXT_CHANGED', 409);
    const record = await this.findPending(p) ?? (current.state.draft ? await this.findPending(p, hash(JSON.stringify(current.state.draft)), true) : undefined);
    if (!record) return null;
    const connection = await this.liveConnection(record.plan.connection);
    if (!record.saved && record.attempted === undefined && JSON.stringify(connection) !== JSON.stringify(record.plan.connection)) return null;
    return this.status(record.plan.previewId);
  }
  async prepare(input: unknown): Promise<KnowledgeCompositePreview | KnowledgeCompositeStatus> {
    const p = input as KnowledgeCompositeInput;
    // 先复用编辑器的严格参数、身份、依赖与草稿校验；区域内容随后分解。
    const document = await this.reader.snapshot(p?.path);
    const draft = document.state.draft;
    if (!draft) throw new KnowledgeSaveError('请先保存本页草稿', 'COMPOSITE_DRAFT_REQUIRED', 409);
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).sort().join(',') !== 'expectedDocumentId,expectedLibraryId,expectedSourceSha256,path' || typeof p.path !== 'string' || typeof p.expectedDocumentId !== 'string' || typeof p.expectedLibraryId !== 'string' || typeof p.expectedSourceSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(p.expectedSourceSha256)) throw new KnowledgeSaveError('组合保存参数无效', 'COMPOSITE_INVALID');
    if (document.state.documentId !== p.expectedDocumentId || document.state.libraryId !== p.expectedLibraryId) throw new KnowledgeSaveError('页面身份已变，请重新加载', 'COMPOSITE_CONTEXT_CHANGED', 409);
    const fingerprint = hash(JSON.stringify(draft));
    const previous = await this.findPending(p, fingerprint, true) ?? await this.findPending(p);
    const active = await this.library.status(); const connection = active.connection;
    if (!connection || !active.health.ok) throw new KnowledgeSaveError('知识库不可用', 'COMPOSITE_NOT_CONNECTED', 403);
    let recovery: Plan['recovery'];
    let recoveryContent: string | undefined;
    if (previous) {
      await this.liveConnection(previous.plan.connection);
      const unchangedConnection = JSON.stringify(connection) === JSON.stringify(previous.plan.connection);
      if (unchangedConnection && !previous.conflict && previous.plan.draftFingerprint === fingerprint) {
        const existing = await this.status(previous.plan.previewId);
        if (existing.status !== 'source_changed') return existing;
      }
      if (previous.saved || previous.attempted !== undefined) {
        await this.reconcile(previous, connection);
        const live = await this.library.snapshotAppendTarget(p.path, connection);
        const expectedIdentity = previous.currentIdentity ?? previous.plan.identity;
        if (live.identity.dev !== expectedIdentity.dev || live.identity.ino !== expectedIdentity.ino || live.parentIdentity.dev !== previous.plan.parentIdentity.dev || live.parentIdentity.ino !== previous.plan.parentIdentity.ino || live.rootIdentity.dev !== previous.plan.rootIdentity.dev || live.rootIdentity.ino !== previous.plan.rootIdentity.ino) throw new KnowledgeSaveError('知识页或目录身份已更换，请核对原页与恢复副本', 'COMPOSITE_IDENTITY_CHANGED', 409);
        if (hash(live.bytes) !== p.expectedSourceSha256) throw new KnowledgeSaveError('重新预览需要页面当前全文版本，请刷新阅读后重试', 'COMPOSITE_SOURCE_CHANGED', 409);
        const remaining = previous.plan.steps.slice(previous.saved);
        if (!remaining.length) return this.result(previous, hash(live.bytes));
        if (!(previous.saved || previous.plan.recovery) || remaining.length !== 1 || remaining[0]!.type !== 'current') throw new KnowledgeSaveError('未完成部分与外部修改需要手动核对，请以最新原文重新编辑草稿', 'COMPOSITE_REBASE_REQUIRED', 409);
        const before = previous.saved ? previous.plan.steps[previous.saved - 1]!.content : previous.plan.originalContent;
        const beforeZone = knowledgeSyncZones(before).find(zone => zone.name === 'current');
        const liveZone = knowledgeSyncZones(live.content).find(zone => zone.name === 'current');
        let desired = draft.content;
        if (live.content.startsWith('\uFEFF') && !desired.startsWith('\uFEFF')) desired = '\uFEFF' + desired;
        if (live.content.includes('\r\n') && !live.content.replace(/\r\n/g, '').includes('\n')) desired = desired.replace(/\r?\n/g, '\r\n');
        const finalZone = knowledgeSyncZones(desired).find(zone => zone.name === 'current');
        if (!beforeZone || !liveZone || !finalZone || before.slice(beforeZone.start, beforeZone.end) !== live.content.slice(liveZone.start, liveZone.end)) throw new KnowledgeSaveError('当前信息区已被外部修改，与未完成更新冲突；请保留草稿并手动核对当前区', 'COMPOSITE_CURRENT_CONFLICT', 409);
        const outside = (content: string) => { const zone = knowledgeSyncZones(content).find(item => item.name === 'current')!; return content.slice(0, zone.innerStart) + content.slice(zone.innerEnd); };
        if (outside(desired) !== outside(live.content) && outside(desired) !== outside(previous.plan.content)) throw new KnowledgeSaveError('草稿区外正文与最新原文存在不同修改，请手动合并后重新预览', 'COMPOSITE_OUTSIDE_CONFLICT', 409);
        recoveryContent = live.content.slice(0, liveZone.innerStart) + desired.slice(finalZone.innerStart, finalZone.innerEnd) + live.content.slice(liveZone.innerEnd);
        recovery = { previewId: previous.plan.previewId, completedSteps: (previous.plan.recovery?.completedSteps ?? 0) + previous.saved, draftBaseSha256: draft.baseSha256 };
      } else {
        const live = await this.library.snapshotAppendTarget(p.path, connection); const old = previous.plan;
        if (live.identity.dev !== old.identity.dev || live.identity.ino !== old.identity.ino || live.parentIdentity.dev !== old.parentIdentity.dev || live.parentIdentity.ino !== old.parentIdentity.ino || live.rootIdentity.dev !== old.rootIdentity.dev || live.rootIdentity.ino !== old.rootIdentity.ino) throw new KnowledgeSaveError('知识页或目录身份已更换，旧预览不可重新绑定', 'COMPOSITE_IDENTITY_CHANGED', 409);
      }
    }
    let finalContent = recoveryContent ?? draft.content;
    if (document.document.content.startsWith('\uFEFF') && !finalContent.startsWith('\uFEFF')) finalContent = '\uFEFF' + finalContent;
    if (document.document.content.includes('\r\n') && !document.document.content.replace(/\r\n/g, '').includes('\n')) finalContent = finalContent.replace(/\r?\n/g, '\r\n');
    const original = document.document.content;
    const originalZones = knowledgeSyncZones(original), draftZones = knowledgeSyncZones(finalContent);
    const current = originalZones.find(zone => zone.name === 'current');
    const nextCurrent = draftZones.find(zone => zone.name === 'current');
    let ordinary = finalContent;
    let currentContent: string | undefined;
    if (current && nextCurrent) {
      currentContent = finalContent.slice(nextCurrent.innerStart, nextCurrent.innerEnd);
      ordinary = finalContent.slice(0, nextCurrent.innerStart) + original.slice(current.innerStart, current.innerEnd) + finalContent.slice(nextCurrent.innerEnd);
    }
    validateOrdinaryKnowledgeEdit(original, ordinary);
    const ordinaryPreview = await this.editor.previewComposite(input, ordinary, recovery ? { draftFingerprint: hash(JSON.stringify(draft)), baseSha256: recovery.draftBaseSha256 } : undefined);
    this.editor.forgetCompositePreview(ordinaryPreview.previewId);
    const state = await this.reader.snapshot(p.path);
    if (hash(JSON.stringify(state.state.draft)) !== hash(JSON.stringify(draft))) throw new KnowledgeSaveError('草稿已变，请重新预览', 'COMPOSITE_DRAFT_CHANGED', 409);
    const target = await this.library.snapshotAppendTarget(p.path, connection);
    if (hash(target.bytes) !== p.expectedSourceSha256) throw new KnowledgeSaveError('原文已更新，请重新预览', 'COMPOSITE_SOURCE_CHANGED', 409);
    const steps: Step[] = []; const versions = [hash(original)];
    if (ordinary !== original) { steps.push({ type: 'ordinary', before: hash(original), after: hash(ordinary), content: ordinary }); versions.push(hash(ordinary)); }
    if (ordinary !== finalContent) {
      if (currentContent === undefined) throw new KnowledgeSaveError('当前区边界缺失，请重新预览', 'COMPOSITE_ZONE_INVALID', 409);
      const value = await this.capture.previewZone(Buffer.from(ordinary), currentContent, path.basename(target.path), 'current');
      if (value.output.toString('utf8') !== finalContent) throw new KnowledgeSaveError('当前区草稿与记录流程结果不一致，请核对空白和换行后重新预览', 'COMPOSITE_RESULT_CHANGED', 409);
      const { output: _output, ...currentCase } = value;
      steps.push({ type: 'current', selector: 'current', before: hash(ordinary), after: hash(finalContent), content: finalContent, current: currentCase }); versions.push(hash(finalContent));
    }
    if (!steps.length) throw new KnowledgeSaveError('正文没有待保存的变化', 'COMPOSITE_UNCHANGED', 409);
    await this.storage(); const id = randomUUID(); const backupPath = path.join(this.directory, id + '.before.md');
    await this.writeDurable(backupPath, target.bytes);
    const plan: Plan = { previewId: id, path: target.path, originalContent: original, content: finalContent, sha256: hash(finalContent), expiresAt: Date.now() + 600000, input: p, connection, draftFingerprint: hash(JSON.stringify(draft)), target: target.target, identity: target.identity, parentIdentity: target.parentIdentity, rootIdentity: target.rootIdentity, expectedVersions: versions, steps, backupPath, ...(recovery ? { recovery } : {}) };
    // editor 预览只证明普通步骤可用；确认时按冻结内容重建，支持应用重开。
    const record: Record = { plan, previewHash: hash(JSON.stringify(plan)), saved: 0 }; await this.persist(record, true);
    if (previous) { previous.supersededBy = id; await this.persist(previous); }
    return this.view(record);
  }
  private async liveConnection(expected: KnowledgeConnection): Promise<KnowledgeConnection> {
    const status = await this.library.status(); const current = status.connection;
    if (!current || !status.health.ok || knowledgeConnectionScope(current) !== knowledgeConnectionScope(expected)) throw new KnowledgeSaveError('知识库根目录或授权已变化，旧计划不可恢复，请核对连接及原页', 'COMPOSITE_AUTHORIZATION_CHANGED', 403);
    await this.library.assertConnection(current); return current;
  }
  private async reconcile(record: Record, connection = record.plan.connection): Promise<string> {
    await this.library.assertConnection(connection);
    const live = await this.library.snapshotAppendTarget(record.plan.path, connection); const sha = hash(live.bytes);
    const same = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino;
    const index = record.plan.expectedVersions.indexOf(sha, record.saved);
    if (!same(live.parentIdentity, record.plan.parentIdentity) || !same(live.rootIdentity, record.plan.rootIdentity) || index === record.saved && !same(live.identity, record.currentIdentity ?? record.plan.identity)) record.conflict = true;
    if (index < 0 || index > record.saved + (record.attempted === record.saved ? 1 : 0)) record.conflict = true;
    else if (index > record.saved) { record.saved = index; record.currentIdentity = live.identity; delete record.attempted; delete record.failure; }
    await this.persist(record); return sha;
  }
  private result(record: Record, sha: string, warning?: string): KnowledgeCompositeStatus {
    return { ...this.view(record), status: record.abandoned ? 'abandoned' : record.conflict ? 'source_changed' : record.saved === record.plan.steps.length ? 'saved' : record.saved || record.attempted !== undefined || record.failure ? 'partial' : 'prepared', currentSha256: sha, remainingContent: record.saved === record.plan.steps.length ? '' : record.plan.content, steps: this.view(record).steps.map((step, index) => ({ ...step, status: index < record.saved ? 'saved' : index === record.saved && record.failure ? 'failed' : 'unexecuted', ...(index === record.saved && record.failure ? { error: record.failure } : {}) })), ...(warning ? { warning } : {}) };
  }
  async status(previewId: string): Promise<KnowledgeCompositeStatus> {
    const record = await this.load(previewId); const lock = leaseKnowledgeTargets([record.plan.target]);
    if (!lock) throw new KnowledgeSaveError('此页正在保存，请稍后核对', 'TARGET_BUSY', 409);
    try {
      const connection = await this.liveConnection(record.plan.connection);
      const sha = await this.reconcile(record, connection); const result = this.result(record, sha);
      if (result.status !== 'saved' && result.status !== 'abandoned' && JSON.stringify(connection) !== JSON.stringify(record.plan.connection)) return { ...result, status: 'source_changed', warning: '知识库已切换后返回，请重新预览剩余步骤并确认。' };
      return result;
    } finally { lock.release(); }
  }
  /** 明确终止恢复只修改应用账本；原文、阅读草稿与成功步骤均保留。 */
  async abandon(input: unknown): Promise<KnowledgeCompositeAbandonResult> {
    const p = input as KnowledgeCompositeAbandonInput;
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).sort().join(',') !== 'confirmed,expectedPreviewHash,previewId' || p.confirmed !== true || typeof p.previewId !== 'string' || typeof p.expectedPreviewHash !== 'string') throw new KnowledgeSaveError('需要明确确认终止旧恢复计划', 'COMPOSITE_CONFIRMATION_REQUIRED');
    let record = await this.load(p.previewId);
    if (record.previewHash !== p.expectedPreviewHash) throw new KnowledgeSaveError('旧恢复计划已变，请重新核对', 'COMPOSITE_PREVIEW_CHANGED', 409);
    const lock = leaseKnowledgeTargets([record.plan.target, path.join(this.directory, 'abandoned-index.json')]);
    if (!lock) throw new KnowledgeSaveError('此页正在保存，请等待完成后再终止恢复', 'TARGET_BUSY', 409);
    try {
      record = await this.load(p.previewId);
      const connection = await this.liveConnection(record.plan.connection);
      const current = await this.reader.snapshot(record.plan.path);
      if (current.state.documentId !== record.plan.input.expectedDocumentId || current.state.libraryId !== record.plan.input.expectedLibraryId) throw new KnowledgeSaveError('页面身份已变，旧恢复计划不可绑定当前页', 'COMPOSITE_CONTEXT_CHANGED', 409);
      if (record.abandoned) return this.readAbandonReceipt(record.abandoned);
      if (record.saved === record.plan.steps.length) throw new KnowledgeSaveError('此计划已经全部保存，没有待终止的步骤', 'COMPOSITE_ALREADY_SAVED', 409);
      const records: Record[] = [];
      for (const name of await fs.readdir(this.directory)) {
        if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
        const candidate = await this.load(name.slice(0, -5)); const plan = candidate.plan;
        if (candidate.abandoned || candidate.saved === plan.steps.length || plan.path !== record.plan.path || plan.input.expectedDocumentId !== record.plan.input.expectedDocumentId || plan.input.expectedLibraryId !== record.plan.input.expectedLibraryId || knowledgeConnectionScope(plan.connection) !== knowledgeConnectionScope(connection)) continue;
        records.push(candidate);
      }
      const receiptPath = path.join(this.directory, randomUUID() + '.abandoned.json');
      const result: KnowledgeCompositeAbandonResult = { status: 'abandoned', previewId: p.previewId, abandonedPreviewIds: records.map(item => item.plan.previewId), draftBackupPath: receiptPath, current, draftNeedsRebase: !!current.state.draft && current.state.draft.baseSha256 !== current.document.sha256 };
      const receipt = JSON.stringify(result);
      await this.writeDurable(receiptPath, receipt); if (process.platform !== 'win32') await this.syncDirectory();
      await this.library.assertConnection(connection);
      const index = await this.abandonIndex();
      for (const candidate of records) index[candidate.plan.previewId] = { receiptPath, receiptSha256: hash(receipt) };
      const temporary = path.join(this.directory, randomUUID() + '.tmp');
      if (process.platform === 'win32') await this.windowsRecord(path.join(this.directory, 'abandoned-index.json'), JSON.stringify(index), false);
      else { await this.writeDurable(temporary, JSON.stringify(index)); await fs.rename(temporary, path.join(this.directory, 'abandoned-index.json')); await this.syncDirectory(); }
      return result;
    } finally { lock.release(); }
  }
  private async readAbandonReceipt(abandoned: NonNullable<Record['abandoned']>): Promise<KnowledgeCompositeAbandonResult> {
    if (path.dirname(abandoned.receiptPath) !== this.directory || !/^[a-f0-9-]{36}\.abandoned\.json$/.test(path.basename(abandoned.receiptPath))) throw new KnowledgeSaveError('终止恢复回执路径无效', 'COMPOSITE_STORAGE_INVALID', 409);
    const handle = await fs.open(abandoned.receiptPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > 12 * 1024 * 1024) throw new Error('invalid receipt');
      const content = await handle.readFile('utf8');
      if (hash(content) !== abandoned.receiptSha256) throw new Error('changed receipt');
      return JSON.parse(content) as KnowledgeCompositeAbandonResult;
    } catch { throw new KnowledgeSaveError('终止恢复回执不可用，原始草稿副本仍需核对', 'COMPOSITE_STORAGE_INVALID', 409); }
    finally { await handle.close(); }
  }
  async confirm(input: unknown): Promise<KnowledgeCompositeStatus> {
    const p = input as KnowledgeCompositeConfirmation;
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).sort().join(',') !== 'confirmed,expectedPreviewHash,previewId' || p.confirmed !== true || typeof p.previewId !== 'string' || typeof p.expectedPreviewHash !== 'string') throw new KnowledgeSaveError('需要明确确认本次组合预览', 'COMPOSITE_CONFIRMATION_REQUIRED');
    const active = this.inFlight.get(p.previewId); if (active) { const r = await this.load(p.previewId); if (r.previewHash !== p.expectedPreviewHash) throw new KnowledgeSaveError('组合预览已变', 'COMPOSITE_PREVIEW_CHANGED', 409); return active; }
    const task = this.execute(p); this.inFlight.set(p.previewId, task);
    try { return await task; } finally { this.inFlight.delete(p.previewId); }
  }
  private async execute(input: KnowledgeCompositeConfirmation): Promise<KnowledgeCompositeStatus> {
    const record = await this.load(input.previewId); const p = record.plan;
    if (record.abandoned) throw new KnowledgeSaveError('旧恢复计划已明确终止，请重新预览当前草稿', 'COMPOSITE_ABANDONED', 409);
    if (record.supersededBy) throw new KnowledgeSaveError('此预览已由新的剩余预览替代，请确认新预览', 'COMPOSITE_PREVIEW_CHANGED', 409);
    if (record.previewHash !== input.expectedPreviewHash) throw new KnowledgeSaveError('组合预览已变，请重新预览', 'COMPOSITE_PREVIEW_CHANGED', 409);
    if (!record.saved && record.attempted === undefined && p.expiresAt <= Date.now()) throw new KnowledgeSaveError('组合预览已过期，请重新预览', 'COMPOSITE_PREVIEW_EXPIRED', 409);
    const lock = leaseKnowledgeTargets([p.target]); if (!lock) throw new KnowledgeSaveError('此页正在保存，请稍后核对', 'TARGET_BUSY', 409);
    try {
      if ((await this.abandonIndex())[input.previewId]) throw new KnowledgeSaveError('旧恢复计划已明确终止，请重新预览当前草稿', 'COMPOSITE_ABANDONED', 409);
      let sha = await this.reconcile(record);
      if (record.conflict) return this.result(record, sha);
      if (record.saved === p.steps.length) return this.complete(record, sha);
      const guardDraft = async () => {
        const live = await this.reader.snapshot(p.path);
        if (live.state.documentId !== p.input.expectedDocumentId || live.state.libraryId !== p.input.expectedLibraryId || hash(JSON.stringify(live.state.draft)) !== p.draftFingerprint) throw new KnowledgeSaveError('页面、知识库或草稿已变，请重新预览剩余内容', 'COMPOSITE_DRAFT_CHANGED', 409);
      };
      for (let index = record.saved; index < p.steps.length; index++) {
        const step = p.steps[index]!;
        try {
          await guardDraft(); await this.library.assertConnection(p.connection);
          const live = await this.library.snapshotAppendTarget(p.path, p.connection);
          if (hash(live.bytes) !== step.before || live.parentIdentity.dev !== p.parentIdentity.dev || live.parentIdentity.ino !== p.parentIdentity.ino || live.rootIdentity.dev !== p.rootIdentity.dev || live.rootIdentity.ino !== p.rootIdentity.ino) { record.conflict = true; await this.persist(record); return this.result(record, hash(live.bytes)); }
          record.attempted = index; delete record.failure; await this.persist(record);
          if (step.type === 'ordinary') {
            const preview = await this.editor.previewComposite(p.input, step.content, p.recovery ? { draftFingerprint: p.draftFingerprint, baseSha256: p.recovery.draftBaseSha256 } : undefined);
            if (preview.sha256 !== step.after) throw new KnowledgeSaveError('普通正文预期版本变化', 'COMPOSITE_RESULT_CHANGED', 409);
            await this.editor.confirmComposite({ previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true }, lock.lease);
          } else {
            const value = { ...step.current!, output: Buffer.from(step.content) };
            await this.capture.confirm(value, live.parent, async () => {
              await guardDraft(); await this.library.assertConnection(p.connection);
              const before = await this.library.snapshotAppendTarget(p.path, p.connection);
              if (hash(before.bytes) !== step.before || before.identity.dev !== live.identity.dev || before.identity.ino !== live.identity.ino) throw new KnowledgeSaveError('当前区原文已变，请重新预览', 'COMPOSITE_SOURCE_CHANGED', 409);
            }, live.parentIdentity);
          }
          const after = await this.library.snapshotAppendTarget(p.path, p.connection); sha = hash(after.bytes);
          if (sha !== step.after) { record.conflict = true; throw new KnowledgeSaveError('写后全文核对未完成，请保留草稿及恢复副本', 'COMPOSITE_READBACK_FAILED', 500); }
          record.saved = index + 1; record.currentIdentity = after.identity; delete record.attempted; delete record.failure; await this.persist(record);
        } catch (error) {
          record.failure = error instanceof Error ? error.message : '此步骤未完成'; await this.persist(record);
          sha = await this.reconcile(record); return record.saved === p.steps.length && !record.conflict ? this.complete(record, sha) : this.result(record, sha);
        }
      }
      return this.complete(record, sha);
    } finally { lock.release(); }
  }
  private async complete(record: Record, sha: string): Promise<KnowledgeCompositeStatus> {
    const p = record.plan; let warning: string | undefined;
    try { await this.reader.clearSavedDraft(p.path, p.input.expectedDocumentId, p.input.expectedLibraryId, p.draftFingerprint, p.sha256); }
    catch { warning = '全文已保存，草稿状态未更新，请刷新核对。'; }
    return this.result(record, sha, warning);
  }

}
