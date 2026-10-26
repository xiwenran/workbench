import { storageLstat, storageFstat, sameStorageIdentity } from './windows-safe-io.js';
import fs from 'node:fs/promises';
import { auditCaptureTypes, type CaptureTypeAudit, type CaptureTypeDependencies } from './echo-capture-type-maintenance.js';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { auditEchoMatrix, type EchoMatrixAudit, type EchoKnowledgeRoute } from './echo-matrix-audit.js';
import { KnowledgeSaveError } from './knowledge-save-service.js';

export type MaintenanceSourceFile = 'config/AGENTS.md' | 'config/CLAUDE.md';
export interface MaintenanceStatus { configured: boolean; root: string | null; reason: string; captureTypes?: CaptureTypeAudit }
export interface MaintenanceContext { root: string; sourceFile: MaintenanceSourceFile; content: string; sha256: string }
export interface SourceChangePlan {
  id: string; hash: string; root: string; sourceFile: MaintenanceSourceFile;
  before: string; after: string; beforeSha256: string; afterSha256: string;
  patch: { start: number; end: number; removed: string; added: string };
  mapSha256: string; targets: EchoKnowledgeRoute[]; handoffPrompt: string;
  state: 'pending_source_review';
}
export interface SourceChangeCheck { planId: string; state: 'not_applied' | 'ready_to_sync' | 'conflict'; reason: string; currentSha256: string; targets: EchoKnowledgeRoute[] }
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const fail = (message: string, code: string, status: 400 | 403 | 409 | 500 = 400): never => { throw new KnowledgeSaveError(message, code, status); };
const fixed = ['config/AGENTS.md', 'config/CLAUDE.md', 'docs/obsidian-sync-map.yml'] as const;
const sourceFile = (value: unknown): MaintenanceSourceFile => fixed.slice(0, 2).includes(value as MaintenanceSourceFile) ? value as MaintenanceSourceFile : fail('请选择已登记的规则来源文件', 'MAINTENANCE_SOURCE_INVALID');
function fields(input: unknown, keys: string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).sort().join(',') !== keys.sort().join(',')) return fail('来源维护请求字段无效', 'MAINTENANCE_REQUEST_INVALID');
  return input as Record<string, unknown>;
}

/** 连接与候选仅写应用数据；规则源始终只读，由用户在已有源项目会话审阅执行。 */
export class EchoMaintenanceSource {
  private directory: string;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(appDataDir: string, private inspect: (root: string) => Promise<EchoMatrixAudit> = auditEchoMatrix, private captureTypeDependencies?: CaptureTypeDependencies) { this.directory = path.join(appDataDir, 'echo-maintenance'); }
  private serial<T>(action: () => Promise<T>): Promise<T> { const task = this.queue.then(action); this.queue = task.catch(() => undefined); return task; }
  private async safeStore() {
    await fs.mkdir(path.dirname(this.directory), { recursive: true });
    if (await fs.realpath(path.dirname(this.directory)) !== path.dirname(this.directory)) return fail('来源维护记录目录不安全', 'MAINTENANCE_STORAGE_INVALID', 500);
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (await fs.realpath(this.directory) !== this.directory) return fail('来源维护记录目录不安全', 'MAINTENANCE_STORAGE_INVALID', 500);
  }
  private async write(name: string, value: unknown) {
    await this.safeStore(); const temp = path.join(this.directory, `${randomUUID()}.tmp`);
    await fs.writeFile(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 }); await fs.rename(temp, path.join(this.directory, name));
  }
  private async read(name: string): Promise<unknown> {
    await this.safeStore(); const target = path.join(this.directory, name);
    try {
      const handle = await fs.open(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try { const stat = await storageFstat(handle); if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return fail('来源维护记录损坏', 'MAINTENANCE_STORAGE_INVALID', 500); return JSON.parse(await handle.readFile('utf8')) as unknown; }
      finally { await handle.close(); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }
  private validateRoot(value: unknown): string {
    if (typeof value !== 'string' || !path.isAbsolute(value) || path.resolve(value) !== value || value.includes('\0') || value.split(path.sep).filter(Boolean).some(part => part.startsWith('.') || /credentials|secrets|\.key$|\.pem$/i.test(part))) return fail('请选择真实的来源项目目录，隐藏或凭据目录不可连接', 'MAINTENANCE_ROOT_INVALID', 403);
    return value;
  }
  private async fixedRead(root: string, relative: typeof fixed[number]) {
    if (await fs.realpath(root) !== root || await fs.realpath(path.join(root, relative)) !== path.join(root, relative)) return fail('来源维护路径包含链接或已变化', 'MAINTENANCE_PATH_INVALID', 403);
    const file = path.join(root, relative); const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const before = await storageFstat(handle); if (!before.isFile() || before.size > 1024 * 1024) return fail('来源文件须为 1 MiB 以内的普通文件', 'MAINTENANCE_SOURCE_INVALID', 403);
      const bytes = await handle.readFile(); const after = await storageFstat(handle); const live = await storageLstat(file);
      if (bytes.length !== before.size || !sameStorageIdentity(before, after) || !sameStorageIdentity(after, live) || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || await fs.realpath(file) !== file) return fail('来源读取期间变化，请重新预览', 'MAINTENANCE_SOURCE_CHANGED', 409);
      let content: string; try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return fail('来源文件必须是 UTF-8', 'MAINTENANCE_SOURCE_INVALID'); }
      return { content, sha256: hash(bytes) };
    } finally { await handle.close(); }
  }
  async root(): Promise<string> {
    const config = await this.read('connection.json');
    if (config === null) return fail('尚未连接规则维护来源，请在设置中选择来源项目目录', 'MAINTENANCE_NOT_CONFIGURED', 403);
    const record = fields(config, ['root']); const root = this.validateRoot(record.root);
    for (const relative of fixed) await this.fixedRead(root, relative);
    return root;
  }
  /** 只有未连接返回 null；已登记来源缺失、无权或损坏继续明确失败。 */
  async configuredRoot(): Promise<string | null> {
    try { return await this.root(); }
    catch (error) { if (error instanceof KnowledgeSaveError && error.code === 'MAINTENANCE_NOT_CONFIGURED') return null; throw error; }
  }
  async captureTypes(): Promise<CaptureTypeAudit> { return auditCaptureTypes(() => this.root(), this.captureTypeDependencies); }
  async status(): Promise<MaintenanceStatus> {
    try { return { configured: true, root: await this.root(), reason: '来源文件仅供读取和制作修改建议；执行在已有来源项目会话中确认。' }; }
    catch (error) { if (error instanceof KnowledgeSaveError && error.code === 'MAINTENANCE_NOT_CONFIGURED') return { configured: false, root: null, reason: error.message }; throw error; }
  }
  setRoot(input: unknown) { return this.serial(async () => {
    const body = fields(input, ['root']); const root = this.validateRoot(body.root);
    for (const relative of fixed) await this.fixedRead(root, relative);
    await this.write('connection.json', { root }); return this.status();
  }); }
  disconnect() { return this.serial(async () => { await this.write('connection.json', null); return this.status(); }); }
  async audit() { const root = await this.root(); const result = await this.inspect(root); if (await this.root() !== root) return fail('来源连接已变化', 'MAINTENANCE_CONNECTION_CHANGED', 409); return result; }
  async context(input: unknown): Promise<MaintenanceContext> {
    const body = fields(input, ['sourceFile']); const file = sourceFile(body.sourceFile); const root = await this.root(); const content = await this.fixedRead(root, file);
    if (await this.root() !== root) return fail('来源连接已变化', 'MAINTENANCE_CONNECTION_CHANGED', 409);
    return { root, sourceFile: file, ...content };
  }
  prepare(input: unknown) { return this.serial(async (): Promise<SourceChangePlan> => {
    const body = fields(input, ['sourceFile', 'expectedSourceSha256', 'proposedContent']);
    const context = await this.context({ sourceFile: body.sourceFile });
    if (body.expectedSourceSha256 !== context.sha256) return fail('来源版本已变化，请重新读取后制作建议', 'MAINTENANCE_SOURCE_CHANGED', 409);
    if (typeof body.proposedContent !== 'string' || !body.proposedContent.trim() || Buffer.byteLength(body.proposedContent) > 1024 * 1024 || body.proposedContent === context.content) return fail('修改建议须为有实际变化的完整来源正文', 'MAINTENANCE_PATCH_INVALID');
    const after = body.proposedContent; const before = context.content;
    const map = await this.fixedRead(context.root, 'docs/obsidian-sync-map.yml'); const matrix = await this.audit();
    if (matrix.routeConfig?.state !== 'passed') return fail('同步映射尚未通过核对，无法确定受影响目标', 'MAINTENANCE_MAP_INVALID', 409);
    const targets = (matrix.routeConfig.targets ?? []).filter(target => target.sourceFile === context.sourceFile);
    let start = 0; while (start < before.length && start < after.length && before[start] === after[start]) start++;
    let end = before.length, nextEnd = after.length; while (end > start && nextEnd > start && before[end - 1] === after[nextEnd - 1]) { end--; nextEnd--; }
    const id = randomUUID(); const patch = { start, end, removed: before.slice(start, end), added: after.slice(start, nextEnd) };
    const fresh = await this.context({ sourceFile: context.sourceFile });
    if (fresh.root !== context.root || fresh.sha256 !== context.sha256 || (await this.fixedRead(context.root, 'docs/obsidian-sync-map.yml')).sha256 !== map.sha256) return fail('准备期间来源或映射变化', 'MAINTENANCE_SOURCE_CHANGED', 409);
    const handoffPrompt = `请在当前来源项目审阅这份规则修改建议，先给方案并按现行规则取得明确批准，再执行。\n项目目录：${context.root}\n文件：${context.sourceFile}\n预期原始 SHA-256：${context.sha256}\n候选：${id}\n精确替换（JavaScript 字符串索引，以完整原文核对）：\n${JSON.stringify(patch, null, 2)}\n预期结果 SHA-256：${hash(after)}\n影响目标：\n${targets.map(t => `${t.article} · ${t.zone}（来源章节：${t.section}）`).join('\n') || '无固定映射目标'}\n规则通用核按原有双端同步要求处理；完成后回读来源并核对。本交接不授权知识库、发布或额外项目写入，目标同步回工作台另行预览。`;
    const data = { id, root: context.root, sourceFile: context.sourceFile, before, after, beforeSha256: context.sha256, afterSha256: hash(after), patch, mapSha256: map.sha256, targets, handoffPrompt, state: 'pending_source_review' as const };
    const plan = { ...data, hash: hash(JSON.stringify(data)) }; await this.write(`${id}.json`, plan); return plan;
  }); }
  async reconcile(input: unknown): Promise<SourceChangeCheck> {
    const body = fields(input, ['planId']); if (typeof body.planId !== 'string' || !/^[a-f0-9-]{36}$/.test(body.planId)) return fail('来源修改候选标识无效', 'MAINTENANCE_PLAN_INVALID');
    const saved = await this.read(`${body.planId}.json`) as SourceChangePlan | null;
    if (!saved) return fail('来源修改候选不存在', 'MAINTENANCE_PLAN_INVALID');
    const { hash: expected, ...data } = saved; if (hash(JSON.stringify(data)) !== expected) return fail('来源修改候选记录损坏', 'MAINTENANCE_PLAN_INVALID', 500);
    const live = await this.context({ sourceFile: saved.sourceFile }); const map = await this.fixedRead(live.root, 'docs/obsidian-sync-map.yml');
    const state = live.root !== saved.root || map.sha256 !== saved.mapSha256 ? 'conflict' : live.sha256 === saved.beforeSha256 ? 'not_applied' : live.sha256 === saved.afterSha256 ? 'ready_to_sync' : 'conflict';
    return { planId: saved.id, state, currentSha256: live.sha256, targets: saved.targets, reason: state === 'ready_to_sync' ? '来源已与候选一致。目标尚未写入，请使用原同步入口重新读取来源并预览目标。' : state === 'not_applied' ? '来源仍为原版本，等待来源项目审阅执行。' : '来源、映射或连接与候选不一致，请重新读取并预览。' };
  }
}
