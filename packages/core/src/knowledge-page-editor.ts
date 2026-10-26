import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { KnowledgeLibrary, type KnowledgeConnection, type KnowledgeAppendTarget } from './knowledge-library.js';
import { KnowledgeReaderStore } from './knowledge-reader-store.js';
import { KnowledgeSaveError } from './knowledge-save-service.js';
import { reserveKnowledgeTargets, type KnowledgeTargetLease } from './knowledge-target-lock.js';
import { windowsSafeIO } from './windows-safe-io.js';

const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
/** 与原 capture 按行解析相同：围栏示例不作为真实区域。 */
export function knowledgeSyncZones(value: string): { name: string; start: number; end: number; innerStart: number; innerEnd: number }[] {
  const result: { name: string; start: number; end: number; innerStart: number; innerEnd: number }[] = [];
  let offset = 0, fence = '', length = 0;
  let active: { name: string; start: number; innerStart: number } | undefined;
  const invalid = () => { throw new KnowledgeSaveError('同步区域边界不明确，请先核对来源', 'EDITOR_ZONE_INVALID', 409); };
  for (const line of value.match(/[^\r\n]*(?:\r\n|\n|\r|$)/g) ?? []) {
    if (!line) continue;
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) { fence = marker[0]!; length = marker.length; offset += line.length; continue; }
      if (marker[0] === fence && marker.length >= length) { fence = ''; length = 0; offset += line.length; continue; }
    }
    if (!fence) {
      const start = /^\s*<!--\s*sync:start\s+section="([^"\r\n]+)"\s*-->\s*$/.exec(line);
      const end = /^\s*<!--\s*sync:end\s*-->\s*$/.test(line);
      if (/^<!--\s*sync:(?:start|end)\b/.test(line.trim()) && !start && !end) invalid();
      if (start) {
        if (active || result.some(zone => zone.name === start[1])) invalid();
        active = { name: start[1]!, start: offset, innerStart: offset + line.length };
      } else if (end) {
        if (!active) invalid();
        result.push({ ...active!, innerEnd: offset, end: offset + line.length }); active = undefined;
      }
    }
    offset += line.length;
  }
  if (active) invalid();
  return result;
}
function zones(value: string): string[] { return knowledgeSyncZones(value).map(zone => value.slice(zone.start, zone.end)); }
export function validateOrdinaryKnowledgeEdit(original: string, content: string): void {
  if (JSON.stringify(zones(original)) !== JSON.stringify(zones(content))) throw new KnowledgeSaveError('同步生成区需要通过来源或区块更新，普通保存只修改区外正文', 'EDITOR_ZONE_PROTECTED', 409);
}

export interface KnowledgeEditPreview { previewId: string; previewHash: string; path: string; originalContent: string; content: string; sha256: string; expiresAt: number }
type Binding = { preview: KnowledgeEditPreview; connection: KnowledgeConnection; original: KnowledgeAppendTarget; draftFingerprint: string; documentId: string; libraryId: string };

// 仅操作宿主传入的目录描述符。原文及临时名均为库内单个文件名，输入是JSON数据。
const WRITE_PAGE = String.raw`
import os,sys,json,hashlib,base64,fcntl,tempfile,stat
p=json.load(sys.stdin)
name=p['name']
if not name or '/' in name or '\\' in name or name in ('.','..'): raise ValueError('invalid_name')
os.fchdir(3)
parent=os.fstat(3)
if [parent.st_dev,parent.st_ino]!=p['parent']: raise ValueError('parent_changed')
fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW)
written=False
temporary=None
try:
 fcntl.flock(fd,fcntl.LOCK_EX)
 def check():
  a=os.fstat(fd); b=os.stat(name,follow_symlinks=False)
  if not stat.S_ISREG(a.st_mode) or [a.st_dev,a.st_ino]!=p['identity'] or (a.st_dev,a.st_ino)!=(b.st_dev,b.st_ino): raise ValueError('target_changed')
  os.lseek(fd,0,os.SEEK_SET)
  data=b''
  while len(data)<=1048576:
   part=os.read(fd,65536)
   if not part: break
   data+=part
  if hashlib.sha256(data).hexdigest()!=p['before']: raise ValueError('source_changed')
 check()
 data=base64.b64decode(p['content'],validate=True)
 if len(data)>1048576: raise ValueError('too_large')
 tmp,temporary=tempfile.mkstemp(prefix='.reader-',suffix='.tmp',dir='.')
 with os.fdopen(tmp,'wb') as out:
  os.fchmod(out.fileno(),os.fstat(fd).st_mode & 0o777)
  out.write(data);out.flush();os.fsync(out.fileno())
 check()
 os.replace(temporary,name);written=True;os.fsync(3)
 print(json.dumps({'ok':True,'sha256':hashlib.sha256(data).hexdigest()}))
except Exception as e:
 print(json.dumps({'ok':False,'written':written,'reason':type(e).__name__,'temporary':os.path.basename(temporary) if temporary else None}))
 sys.exit(2)
finally:
 os.close(fd)
`;

/** 手动正文编辑只消费应用草稿；不暴露任意目标写入或执行器参数。 */
export class KnowledgePageEditor {
  private previews = new Map<string, Binding>();
  private directory: string;
  constructor(private library: KnowledgeLibrary, private reader: KnowledgeReaderStore, appDataDir: string, private python: string | undefined, private assertResources: () => Promise<void> = async () => {}) { this.directory = path.join(appDataDir, 'knowledge-edits'); }
  async preview(input: unknown): Promise<KnowledgeEditPreview> { return this.prepare(input); }
  /** 仅供宿主组合事务调用；普通 HTTP 入口不传入正文覆盖或 lease。 */
  async previewComposite(input: unknown, ordinaryContent: string, recovery?: { draftFingerprint: string; baseSha256: string }): Promise<KnowledgeEditPreview> { return this.prepare(input, ordinaryContent, recovery); }
  forgetCompositePreview(previewId: string): void { this.previews.delete(previewId); }
  private async prepare(input: unknown, ordinaryContent?: string, recovery?: { draftFingerprint: string; baseSha256: string }): Promise<KnowledgeEditPreview> {
    await this.assertResources();
    if (!this.python) throw new KnowledgeSaveError('保存运行资源尚未准备', 'EDITOR_UNAVAILABLE', 500);
    const p = input as { path?: unknown; expectedSourceSha256?: unknown; expectedDocumentId?: unknown; expectedLibraryId?: unknown };
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).sort().join(',') !== 'expectedDocumentId,expectedLibraryId,expectedSourceSha256,path' || typeof p.path !== 'string' || typeof p.expectedDocumentId !== 'string' || typeof p.expectedLibraryId !== 'string' || typeof p.expectedSourceSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(p.expectedSourceSha256)) throw new KnowledgeSaveError('正文保存参数无效', 'EDITOR_INVALID');
    if (/(?:^|\/)(?:AGENTS|CLAUDE|SKILL)\.md$/i.test(p.path)) throw new KnowledgeSaveError('此页是运行规则，请通过来源修改流程更新', 'EDITOR_RULE_PROTECTED', 403);
    const status = await this.library.status(); if (!status.connection?.enabled || !status.health.ok) throw new KnowledgeSaveError('知识库不可用', 'EDITOR_NOT_CONNECTED', 403);
    const connection = status.connection;
    const document = await this.reader.snapshot(p.path); const draft = document.state.draft;
    if (document.state.documentId !== p.expectedDocumentId || document.state.libraryId !== p.expectedLibraryId) throw new KnowledgeSaveError('知识库或页面已切换，请重新加载', 'EDITOR_CONTEXT_CHANGED', 409);
    const original = await this.library.snapshotAppendTarget(p.path, connection);
    if (!draft || (recovery ? hash(JSON.stringify(draft)) !== recovery.draftFingerprint || draft.baseSha256 !== recovery.baseSha256 : draft.baseSha256 !== p.expectedSourceSha256) || hash(original.bytes) !== p.expectedSourceSha256) throw new KnowledgeSaveError('原文已更新或草稿未保存，请保留草稿并重新核对', 'EDITOR_SOURCE_CHANGED', 409);
    let content = ordinaryContent ?? draft.content;
    if (original.content.startsWith('\uFEFF') && !content.startsWith('\uFEFF')) content = '\uFEFF' + content;
    if (original.content.includes('\r\n') && !original.content.replace(/\r\n/g, '').includes('\n')) content = content.replace(/\r?\n/g, '\r\n');
    if (Buffer.byteLength(content) > 1024 * 1024) throw new KnowledgeSaveError('正文超过 1 MiB 上限', 'EDITOR_TOO_LARGE', 413);
    validateOrdinaryKnowledgeEdit(original.content, content);
    for (const [id, value] of this.previews) if (value.preview.expiresAt <= Date.now()) this.previews.delete(id);
    if (this.previews.size >= 32) throw new KnowledgeSaveError('待确认保存过多，请稍后重试', 'EDITOR_PREVIEW_LIMIT', 409);
    const details = { previewId: randomUUID(), path: original.path, originalContent: original.content, content, sha256: hash(content), expiresAt: Date.now() + 600000 };
    const preview = { ...details, previewHash: hash(JSON.stringify({ ...details, connection, draft: draft.content, identity: original.identity, parent: original.parentIdentity })) };
    this.previews.set(preview.previewId, { preview, connection, original, draftFingerprint: hash(JSON.stringify(draft)), documentId: document.state.documentId, libraryId: document.state.libraryId }); return preview;
  }
  async confirm(input: unknown) { return this.confirmPrepared(input); }
  async confirmComposite(input: unknown, lease: KnowledgeTargetLease) { return this.confirmPrepared(input, lease); }
  private async confirmPrepared(input: unknown, lease?: KnowledgeTargetLease) {
    await this.assertResources();
    const p = input as { previewId?: unknown; expectedPreviewHash?: unknown; confirmed?: unknown };
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).sort().join(',') !== 'confirmed,expectedPreviewHash,previewId' || typeof p.previewId !== 'string' || p.confirmed !== true) throw new KnowledgeSaveError('需要确认本次正文保存', 'EDITOR_CONFIRMATION_REQUIRED');
    const binding = this.previews.get(p.previewId); if (!binding || binding.preview.previewHash !== p.expectedPreviewHash || binding.preview.expiresAt <= Date.now()) throw new KnowledgeSaveError('保存预览失效，请重新预览', 'EDITOR_PREVIEW_CHANGED', 409);
    this.previews.delete(p.previewId);
    const { preview, original, connection } = binding;
    const release = reserveKnowledgeTargets([original.target], lease); if (!release) throw new KnowledgeSaveError('此页正在保存，请稍后重新预览', 'TARGET_BUSY', 409);
    let attempted = false;
    try {
      const live = await this.library.snapshotAppendTarget(original.path, connection);
      const state = await this.reader.snapshot(original.path);
      if (!live.bytes.equals(original.bytes) || live.identity.dev !== original.identity.dev || live.identity.ino !== original.identity.ino || hash(JSON.stringify(state.state.draft ?? null)) !== binding.draftFingerprint) throw new KnowledgeSaveError('原文或草稿已变，请重新预览', 'EDITOR_SOURCE_CHANGED', 409);
      if (await fs.realpath(path.dirname(this.directory)) !== path.dirname(this.directory)) throw new KnowledgeSaveError('保存记录父目录不安全', 'EDITOR_STORAGE_INVALID', 500);
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 }); if (await fs.realpath(this.directory) !== this.directory) throw new KnowledgeSaveError('保存记录目录不安全', 'EDITOR_STORAGE_INVALID', 500);
      await fs.writeFile(path.join(this.directory, preview.previewId + '.before.md'), original.bytes, { flag: 'wx', mode: 0o600 });
      const record = path.join(this.directory, preview.previewId + '.json');
      const details = { id: preview.previewId, path: original.path, documentId: binding.documentId, libraryId: binding.libraryId, before: hash(original.bytes), after: preview.sha256 };
      await fs.writeFile(record, JSON.stringify({ ...details, status: 'prepared' }), { flag: 'wx', mode: 0o600 });
      if (process.platform === 'win32') {
        await this.library.assertConnection(connection); attempted = true;
        await windowsSafeIO(this.python!, { operation: 'replace', root: connection.root, rootIdentity: [original.rootIdentity.dev, original.rootIdentity.ino], parent: original.parent, parentIdentity: [original.parentIdentity.dev, original.parentIdentity.ino], name: path.basename(original.target), identity: [original.identity.dev, original.identity.ino], before: hash(original.bytes), content: Buffer.from(preview.content).toString('base64') });
      } else {
      const parent = await fs.open(original.parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      try {
        const info = await parent.stat(); if (info.dev !== original.parentIdentity.dev || info.ino !== original.parentIdentity.ino) throw new KnowledgeSaveError('原文目录已变，请重新预览', 'EDITOR_SOURCE_CHANGED', 409);
        await this.library.assertConnection(connection); attempted = true;
        await this.write(parent.fd, { name: path.basename(original.path), parent: [info.dev, info.ino], identity: [original.identity.dev, original.identity.ino], before: hash(original.bytes), content: Buffer.from(preview.content).toString('base64') });
      } finally { await parent.close(); }
      }
      const saved = await this.library.snapshotAppendTarget(original.path, connection);
      if (hash(saved.bytes) !== preview.sha256) throw new KnowledgeSaveError('写后核对未完成，请检查原文及恢复副本', 'EDITOR_READBACK_FAILED', 500, [], original.path, 'update_unverified');
      const receipt = path.join(this.directory, `${preview.previewId}.${randomUUID()}.tmp`);
      await fs.writeFile(receipt, JSON.stringify({ ...details, status: 'saved' }), { flag: 'wx', mode: 0o600 }); await fs.rename(receipt, record);
      let stateWarning: string | undefined;
      try { if (!lease) await this.reader.clearSavedDraft(original.path, binding.documentId, binding.libraryId, binding.draftFingerprint, preview.sha256); }
      catch { stateWarning = '正文已保存，但草稿状态未更新，请刷新核对，勿重复保存。'; }
      return { status: 'saved' as const, path: original.path, sha256: preview.sha256, recoveryId: preview.previewId, ...(stateWarning ? { warning: stateWarning } : {}) };
    } catch (cause) {
      if (cause instanceof KnowledgeSaveError) throw cause;
      throw new KnowledgeSaveError(attempted ? '保存结果需要核对，草稿与恢复副本保留，请勿重复提交' : '保存前核对失败，原文未写入', 'EDITOR_WRITE_FAILED', attempted ? 500 : 409, [], original.path, attempted ? 'update_unverified' : 'not_written');
    } finally { release(); }
  }
  private write(parent: number, input: object): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.python!, ['-I', '-B', '-c', WRITE_PAGE], { stdio: ['pipe','pipe','pipe',parent], env: { PYTHONDONTWRITEBYTECODE: '1' }, timeout: 10000 });
      let out = ''; child.stdout!.on('data', (data: Buffer) => { out += data.toString('utf8'); if (out.length > 4096) child.kill(); });
      child.stderr!.resume(); child.stdin!.on('error', () => undefined); child.on('error', reject);
      child.on('close', code => { try { const result = JSON.parse(out); if (code === 0 && result.ok === true) resolve(); else reject(new Error('editor-result-unverified')); } catch { reject(new Error('editor-result-unverified')); } });
      child.stdin!.end(JSON.stringify(input));
    });
  }
}
