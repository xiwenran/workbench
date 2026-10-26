import { storageLstat, sameStorageIdentity, validStorageIdentity, currentStorageIdentity, type StorageIdentity } from './windows-safe-io.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { KnowledgeLibrary, KnowledgeLibraryError, knowledgeConnectionScope } from './knowledge-library.js';

export interface KnowledgeAnnotation {
  id: string; text: string; start: number; end: number; prefix: string; suffix: string;
  color: 'yellow' | 'green' | 'blue'; note: string; sourceSha256: string; createdAt: string; updatedAt: string;
}
export interface KnowledgeReaderState {
  documentId: string; libraryId: string; path: string; revision: number; archived: boolean;
  annotations: KnowledgeAnnotation[]; draft?: { content: string; baseSha256: string; updatedAt: string; version?: string };
  readingOffset?: number;
}
type Index = { version: 1; libraries: { id: string; root: string; connectionId?: string; rootIdentity?: StorageIdentity }[]; documents: (StorageIdentity & { id: string; libraryId: string; path: string; sha256: string })[] };
const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
const validHash = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const fail = (message: string, code = 'READER_INVALID', status: 400 | 403 | 404 | 413 | 500 = 400): never => { throw new KnowledgeLibraryError(message, code, status); };

/** 阅读记录只写应用数据目录，正文仍由原知识库和受控保存服务维护。 */
export class KnowledgeReaderStore {
  private root: string;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private library: KnowledgeLibrary, appDataDir: string) { this.root = path.join(appDataDir, 'knowledge-reader'); }
  private exclusive<T>(action: () => Promise<T>): Promise<T> { const next = this.queue.then(action); this.queue = next.catch(() => undefined); return next; }
  private async prepare() {
    if (await fs.realpath(path.dirname(this.root)) !== path.dirname(this.root)) return fail('阅读记录父目录不能包含符号链接', 'READER_STORAGE_INVALID', 500);
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    if (await fs.realpath(this.root) !== this.root) return fail('阅读记录目录不能包含符号链接', 'READER_STORAGE_INVALID', 500);
  }
  private async readJson<T>(name: string, fallback: T): Promise<T> {
    const file = path.join(this.root, name);
    try {
      const stat = await storageLstat(file); if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024) return fail('阅读记录文件类型或大小无效', 'READER_STORAGE_INVALID', 500);
      return JSON.parse(await fs.readFile(file, 'utf8')) as T;
    } catch (cause) { if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return fallback; if (cause instanceof KnowledgeLibraryError) throw cause; return fail('阅读记录损坏，原文件保留，请检查存储', 'READER_STORAGE_INVALID', 500); }
  }
  private async writeJson(name: string, data: unknown) {
    const content = JSON.stringify(data, null, 2) + '\n';
    if (Buffer.byteLength(content) > 4 * 1024 * 1024) return fail('阅读记录超过存储上限，请先导出并整理标注', 'READER_STORAGE_LIMIT', 413);
    const target = path.join(this.root, name);
    try { if ((await storageLstat(target)).isSymbolicLink()) return fail('阅读记录目标不能是链接', 'READER_STORAGE_INVALID', 500); } catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause; }
    const temporary = path.join(this.root, `${name}.${randomUUID()}.tmp`);
    await fs.writeFile(temporary, content, { flag: 'wx', mode: 0o600 }); await fs.rename(temporary, target);
  }
  private async context(value: unknown) {
    if (typeof value !== 'string') return fail('请选择知识页');
    const status = await this.library.status(); if (!status.connection?.enabled || !status.health.ok) return fail('知识库未连接或授权已关闭', 'READER_NOT_CONNECTED', 403);
    const connection = status.connection;
    const snapshot = await this.library.snapshotAppendTarget(value, connection);
    await this.prepare();
    const index = await this.readJson<Index>('index.json', { version: 1, libraries: [], documents: [] });
    if (index.version !== 1 || !Array.isArray(index.libraries) || !Array.isArray(index.documents) || index.documents.length > 100000 || index.libraries.some(x => !x || typeof x.id !== 'string' || typeof x.root !== 'string' || !path.isAbsolute(x.root) || x.connectionId !== undefined && typeof x.connectionId !== 'string' || x.rootIdentity !== undefined && !validStorageIdentity(x.rootIdentity)) || index.documents.some(x => !x || typeof x.id !== 'string' || typeof x.libraryId !== 'string' || typeof x.path !== 'string' || !validHash(x.sha256) || !validStorageIdentity(x))) return fail('阅读索引结构损坏', 'READER_STORAGE_INVALID', 500);
    const oldBinding = index.libraries.find(x => x.root === connection.root && x.connectionId === connection.id);
    if (process.platform === 'win32' && oldBinding && (!currentStorageIdentity(oldBinding.rootIdentity) || index.documents.some(x => x.libraryId === oldBinding.id && !currentStorageIdentity(x)))) return fail('Windows 阅读身份来自旧数字记录，请重新登记知识库并重新预览；草稿与标注保留', 'WINDOWS_IDENTITY_REFRESH_REQUIRED', 403);
    let library = index.libraries.find(x => x.root === connection.root && (x.connectionId === connection.id || !x.connectionId && connection.authorizationRevision === 'legacy') && (!x.rootIdentity || sameStorageIdentity(x.rootIdentity, snapshot.rootIdentity))), changed = false;
    if (library && (!library.rootIdentity || !library.connectionId)) { library.rootIdentity = snapshot.rootIdentity; library.connectionId = connection.id; changed = true; }
    if (!library) { library = { id: randomUUID(), root: connection.root, connectionId: connection.id, rootIdentity: snapshot.rootIdentity }; index.libraries.push(library); changed = true; }
    const sha256 = hash(snapshot.bytes);
    let document = index.documents.find(x => x.libraryId === library!.id && x.path === snapshot.path);
    if (!document) {
      const moved = index.documents.filter(x => x.libraryId === library!.id && sameStorageIdentity(x, snapshot.identity) && x.sha256 === sha256);
      if (moved.length === 1) {
        try { await this.library.snapshotAppendTarget(moved[0]!.path, connection); }
        catch (cause) { if (cause instanceof KnowledgeLibraryError && cause.code === 'PATH_MISSING') document = moved[0]; }
      }
      if (!document) { document = { id: randomUUID(), libraryId: library.id, path: snapshot.path, sha256, ...snapshot.identity }; index.documents.push(document); }
      changed = true;
    }
    if (!/^[a-f0-9-]{36}$/.test(document.id) || !/^[a-f0-9-]{36}$/.test(library.id)) return fail('阅读记录身份无效', 'READER_STORAGE_INVALID', 500);
    if (document.path !== snapshot.path || document.sha256 !== sha256 || !sameStorageIdentity(document, snapshot.identity)) { Object.assign(document, { path: snapshot.path, sha256, ...snapshot.identity }); changed = true; }
    const state = await this.readJson<KnowledgeReaderState>(`${document.id}.json`, { documentId: document.id, libraryId: library.id, path: snapshot.path, revision: 0, archived: false, annotations: [] });
    if (state.documentId !== document.id || state.libraryId !== library.id || !Number.isSafeInteger(state.revision) || state.revision < 0 || typeof state.archived !== 'boolean' || !Array.isArray(state.annotations) || state.annotations.length > 2000 || state.annotations.some(a => !a || typeof a.id !== 'string' || typeof a.text !== 'string' || typeof a.note !== 'string' || typeof a.prefix !== 'string' || typeof a.suffix !== 'string' || !validHash(a.sourceSha256) || !Number.isSafeInteger(a.start) || !Number.isSafeInteger(a.end) || a.start < 0 || a.end <= a.start || !['yellow','green','blue'].includes(a.color)) || state.draft && (typeof state.draft.content !== 'string' || !validHash(state.draft.baseSha256))) return fail('阅读记录身份或结构不一致', 'READER_STORAGE_INVALID', 500);
    state.path = snapshot.path;
    await this.library.assertConnection(connection);
    if (changed) await this.writeJson('index.json', index);
    return { connection, snapshot, sha256, state };
  }
  snapshot(document: unknown) {
    return this.exclusive(async () => {
      const c = await this.context(document);
      return { document: { path: c.snapshot.path, name: path.basename(c.snapshot.path), content: c.snapshot.content, sha256: c.sha256 }, state: c.state, libraryRoot: c.connection.root, connectionId: c.connection.id, authorizationRevision: c.connection.authorizationRevision, scopeKey: knowledgeConnectionScope(c.connection) };
    });
  }
  /** 宿主只写应用草稿，原文保存仍由页面预览、本人确认和 PageEditor 负责。 */
  stagePipelineDraft(document: string, expectedSourceSha256: string, content: string, scope: { id?: string; authorizationRevision?: string; activationNonce?: string }) {
    return this.exclusive(async () => {
      const c = await this.context(document);
      if (c.connection.id !== scope.id || c.connection.authorizationRevision !== scope.authorizationRevision || c.connection.activationNonce !== scope.activationNonce) return fail('原管线知识库已切换，请重新预览', 'READER_CONTEXT_CHANGED');
      if (c.sha256 !== expectedSourceSha256 || !content.trim() || Buffer.byteLength(content) > 1024 * 1024) return fail('选题原文已变化或草稿无效', 'READER_REVISION_CHANGED');
      if (c.state.draft) return fail('此页已有工作台草稿，请先处理现有草稿', 'READER_DRAFT_EXISTS');
      c.state.draft = { content, baseSha256: c.sha256, updatedAt: new Date().toISOString(), version: randomUUID() };
      c.state.revision++;
      await this.library.assertConnection(c.connection);
      await this.writeJson(`${c.state.documentId}.json`, c.state);
      return c.state;
    });
  }
  clearSavedDraft(document: string, documentId: string, libraryId: string, expectedDraftFingerprint: string, savedSha256: string) {
    return this.exclusive(async () => {
      const c = await this.context(document);
      if (c.state.documentId !== documentId || c.state.libraryId !== libraryId || c.sha256 !== savedSha256) return fail('保存后的文档身份或版本已变', 'READER_REVISION_CHANGED');
      if (c.state.draft && hash(JSON.stringify(c.state.draft)) === expectedDraftFingerprint) { delete c.state.draft; c.state.revision++; await this.library.assertConnection(c.connection); await this.writeJson(`${documentId}.json`, c.state); }
      return c.state;
    });
  }
  mutate(input: unknown) {
    return this.exclusive(async () => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('阅读操作参数无效');
      const p = input as Record<string, unknown>;
      if (Object.keys(p).some(key => !['path', 'expectedRevision', 'expectedDocumentId', 'expectedLibraryId', 'action', 'value'].includes(key)) || !Number.isSafeInteger(p.expectedRevision) || typeof p.expectedDocumentId !== 'string' || typeof p.expectedLibraryId !== 'string') return fail('阅读操作字段无效');
      const c = await this.context(p.path); const s = c.state;
      if (s.documentId !== p.expectedDocumentId || s.libraryId !== p.expectedLibraryId) return fail('阅读页面或知识库已切换，请重新加载', 'READER_CONTEXT_CHANGED');
      if (s.revision !== p.expectedRevision) return fail('阅读记录已更新，请刷新后重试', 'READER_REVISION_CHANGED');
      if (p.action === 'annotation') {
        if (!p.value || typeof p.value !== 'object' || Array.isArray(p.value)) return fail('标注内容无效');
        const v = p.value as Record<string, unknown>;
        if (Object.keys(v).some(key => !['id','text','start','end','prefix','suffix','color','note','sourceSha256'].includes(key)) || !validHash(v.sourceSha256) || v.sourceSha256 !== c.sha256 || typeof v.text !== 'string' || !v.text.trim() || v.text.length > 20000 || !Number.isSafeInteger(v.start) || !Number.isSafeInteger(v.end) || Number(v.start) < 0 || Number(v.end) <= Number(v.start) || Number(v.end) > 2 * 1024 * 1024 || !['yellow','green','blue'].includes(String(v.color)) || typeof v.note !== 'string' || v.note.length > 20000 || typeof v.prefix !== 'string' || v.prefix.length > 200 || typeof v.suffix !== 'string' || v.suffix.length > 200) return fail('标注原文已变或参数不完整', 'ANNOTATION_SOURCE_CHANGED');
        const existing = typeof v.id === 'string' ? s.annotations.find(a => a.id === v.id) : undefined;
        if (v.id !== undefined && !existing) return fail('标注不存在', 'ANNOTATION_MISSING', 404);
        if (!existing && s.annotations.length >= 2000) return fail('当前页面标注已达上限', 'ANNOTATION_LIMIT', 413);
        const now = new Date().toISOString();
        const item: KnowledgeAnnotation = { id: existing?.id ?? randomUUID(), text: v.text, start: Number(v.start), end: Number(v.end), prefix: v.prefix, suffix: v.suffix, color: v.color as KnowledgeAnnotation['color'], note: v.note, sourceSha256: v.sourceSha256, createdAt: existing?.createdAt ?? now, updatedAt: now };
        s.annotations = [...s.annotations.filter(a => a.id !== item.id), item];
      } else if (p.action === 'remove-annotation') {
        if (typeof p.value !== 'string' || !s.annotations.some(a => a.id === p.value)) return fail('标注不存在', 'ANNOTATION_MISSING', 404);
        s.annotations = s.annotations.filter(a => a.id !== p.value);
      } else if (p.action === 'draft') {
        const v = p.value as { content?: unknown; baseSha256?: unknown } | undefined;
        if (!v || typeof v.content !== 'string' || Buffer.byteLength(v.content) > 1024 * 1024 || !validHash(v.baseSha256)) return fail('草稿内容或版本无效');
        s.draft = { content: v.content, baseSha256: v.baseSha256, updatedAt: new Date().toISOString(), version: randomUUID() };
      } else if (p.action === 'clear-draft') { delete s.draft;
      } else if (p.action === 'archive') { if (typeof p.value !== 'boolean') return fail('归档状态无效'); s.archived = p.value;
      } else if (p.action === 'location') { if (!Number.isSafeInteger(p.value) || Number(p.value) < 0 || Number(p.value) > 10_000_000) return fail('阅读位置无效'); s.readingOffset = Number(p.value);
      } else return fail('未知阅读操作');
      s.revision++;
      await this.library.assertConnection(c.connection);
      await this.writeJson(`${s.documentId}.json`, s);
      return s;
    });
  }
}
