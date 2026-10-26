import fs from 'node:fs/promises';
import { storageLstat, storageIdentity, sameStorageIdentity, currentStorageIdentity, type StorageIdentity } from './windows-safe-io.js';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { KnowledgeLibrary, KnowledgeLibraryError } from './knowledge-library.js';
import { KnowledgeReaderStore } from './knowledge-reader-store.js';
import { saveProjectIntakeDraft, getProjectContent } from './project-content-store.js';

export type PipelineSource = { threadId: string; turnId: string; itemId: string };
export interface PipelineDocument { kind: string; markdown: string; suggestedRelativePath: string; layer: string; onlyCreate: boolean; sourceRefs?: unknown[] }
export interface PipelineReviewResult {
  command: string; writes: false; libraryId?: string; authorizationRevision?: string; activationNonce?: string;
  sources?: { path: string; sha256: string; bytes: number }[];
  generatedDocuments?: PipelineDocument[];
  transition?: { path: string; old_status: string; new_status: string; applied: false; sourceSha256: string; afterContent: string; afterSha256?: string } | null;
}
type Context = { projectId: string; projectPath: string; result: PipelineReviewResult; projectIdentity?: StorageIdentity };
export interface PipelineReview {
  id: string; source: PipelineSource; projectId: string; command: string; createdAt: number;
  documents: PipelineDocument[]; transition?: PipelineReviewResult['transition'];
  sources: NonNullable<PipelineReviewResult['sources']>;
  state: 'preview' | 'saving' | 'saved' | 'unknown';
  saved?: PipelineReviewHandoff;
  contentSha256?: string;
  artifactFiles?: { path: string; sha256: string; bytes: number }[];
}
export type PipelineReviewHandoff = { kind: 'topic'; path: string; requestId: string; libraryId?: string; authorizationRevision?: string; activationNonce?: string } | {
  kind: 'knowledge' | 'artifact'; requestId: string; projectId: string; contentId: string; createdAt: number;
  suggestedDirectory: string; suggestedName: string; directorySuggestion: string;
};
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const fail = (message: string): never => { throw new KnowledgeLibraryError(message, 'PIPELINE_REVIEW_INVALID'); };
const recordCommands = new Set(['draft', 'content-draft', 'topic-card-draft', 'intake', 'publish-status-suggest', 'publish-backfill']);
const artifactCommands = new Set(['source-object', 'route', 'handoff', 'tool-audit', 'sqlite-assess', 'usage-artifacts', 'publish-package']);
const allowedLayers: Record<string, string[]> = { draft: ['raw', 'compiled', 'topic', 'note'], 'content-draft': ['topic'], 'topic-card-draft': ['topic'], intake: ['raw', 'compiled', 'topic', 'note'], 'publish-status-suggest': ['published'], 'publish-backfill': ['published'] };
const relative = (v: string) => !!v && !path.isAbsolute(v) && !/[\\\x00-\x1f]/.test(v) && !v.split('/').some(x => !x || x === '.' || x === '..');

/** 宿主从真实会话重算候选；此服务只写应用草稿或当前项目稿件。原知识页沿用原生预览与确认。 */
export class EchoPipelineReviewService {
  private queue: Promise<unknown> = Promise.resolve();
  private root: string;
  constructor(appDataDir: string, private library: KnowledgeLibrary, private reader: KnowledgeReaderStore,
    private resolve: (source: PipelineSource) => Promise<Context>) { this.root = path.join(appDataDir, 'echo-pipeline-review'); }
  private exclusive<T>(fn: () => Promise<T>): Promise<T> { const next = this.queue.then(fn); this.queue = next.catch(() => undefined); return next; }
  private async ready() {
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    if (await fs.realpath(this.root) !== this.root) fail('审阅存储不能包含链接');
  }
  private file(id: string) { if (!/^[a-f0-9-]{36}$/.test(id)) fail('审阅标识无效'); return path.join(this.root, `${id}.json`); }
  private async write(value: PipelineReview, binding: Context) {
    const temporary = path.join(this.root, `${randomUUID()}.tmp`);
    await fs.writeFile(temporary, JSON.stringify({ review: value, binding }), { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, this.file(value.id));
  }
  private async read(id: string): Promise<{ review: PipelineReview; binding: Context }> {
    const file = this.file(id), stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) fail('审阅记录无效');
    const stored = JSON.parse(await fs.readFile(file, 'utf8')) as { review: PipelineReview; binding: Context };
    if (process.platform === 'win32' && !currentStorageIdentity(stored?.binding?.projectIdentity)) fail('Windows 管线审阅来自旧数字身份记录，请在会话中重新生成预览；原稿件保留');
    return stored;
  }
  private async current(binding: Context) {
    const s = await this.library.status(), r = binding.result;
    if (!s.connection?.enabled || !s.health.ok || s.connection.id !== r.libraryId || s.connection.authorizationRevision !== r.authorizationRevision || s.connection.activationNonce !== r.activationNonce) return fail('知识库已切换或授权已变化，请重新生成预览');
    await this.library.assertConnection(s.connection);
    for (const source of r.sources ?? []) {
      const snapshot = await this.library.snapshotAppendTarget(source.path, s.connection);
      if (hash(snapshot.bytes) !== source.sha256) fail('来源正文已变化，请重新生成预览');
      if (r.transition?.path === source.path && !/^---\r?\n[\s\S]*?^obsidian_layer:\s*["']?topic["']?\s*\r?$[\s\S]*?^---\s*$/m.test(snapshot.content)) fail('状态流转仅限选题层');
      if (r.transition?.path === source.path) {
        const split = (value: string) => value.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/);
        const before = split(snapshot.content), after = split(r.transition.afterContent);
        const stable = (value: string) => value.split(/\r?\n/).filter(line => !/^(?:status|updated_at):/.test(line)).join('\n').trim();
        if (!before || !after || before[2]!.trim() !== after[2]!.trim() || stable(before[1]!) !== stable(after[1]!)) fail('此页结构复杂，权威转换会改动其他内容，请在阅读页人工审阅编辑');
        // 权威序列化会修整正文首尾空行；宿主恢复原正文，状态流转只保留前置字段变化。
        r.transition.afterContent = r.transition.afterContent.slice(0, r.transition.afterContent.length - after![2]!.length) + before![2]!;
        r.transition.afterSha256 = hash(r.transition.afterContent);
      }
    }
    if (await fs.realpath(binding.projectPath) !== binding.projectPath || !(await storageLstat(binding.projectPath)).isDirectory()) fail('原项目目录已变化');
    const stat = await storageLstat(binding.projectPath);
    if (binding.projectIdentity && !sameStorageIdentity(stat, binding.projectIdentity)) fail('原项目目录身份已变化，请重新生成预览');
    return s.connection;
  }
  prepare(source: PipelineSource) { return this.exclusive(async () => {
    if (!source || Object.keys(source).sort().join(',') !== 'itemId,threadId,turnId' || Object.values(source).some(v => typeof v !== 'string' || !v || v.length > 200)) fail('请选择真实会话中的管线结果');
    const binding = await this.resolve(source), result = binding.result;
    await this.current(binding); await this.ready();
    const stat = await storageLstat(binding.projectPath); binding.projectIdentity = storageIdentity(stat);
    if (result.writes !== false) fail('仅可审阅只读管线结果');
    const docs = result.generatedDocuments ?? [];
    if (result.command !== 'topic-flow' && !recordCommands.has(result.command) && !artifactCommands.has(result.command)) fail('此命令没有可保存成品');
    if (result.command === 'topic-flow') {
      const t = result.transition;
      if (!t || t.applied !== false || !relative(t.path) || !t.path.endsWith('.md') || !t.afterContent || !result.sources?.some(s => s.path === t.path && s.sha256 === t.sourceSha256)) fail('选题流转缺少完整正文或原文摘要');
    } else {
      if (result.command === 'handoff' && !docs.length) fail('当前资料无需飞书交接，没有新增成品');
      if (!docs.length || docs.length > 20) fail('管线尚未产生可保存的完整成品');
      for (const doc of docs) {
        if (!relative(doc.suggestedRelativePath) || !/\.(?:md|json|txt)$/.test(doc.suggestedRelativePath) || !doc.markdown?.trim() || Buffer.byteLength(doc.markdown) > 1024 * 1024 || doc.onlyCreate !== true) fail('文稿缺少新建目标或完整正文');
        if (recordCommands.has(result.command) && !allowedLayers[result.command]?.includes(doc.layer)) fail('管线目标层不符合命令约束');
        if (recordCommands.has(result.command) && !doc.suggestedRelativePath.endsWith('.md')) fail('知识新建目标须为 Markdown 文稿');
        if (artifactCommands.has(result.command) && doc.layer !== 'project') fail('此成品仅可保存到当前项目');
      }
      if (result.command.startsWith('publish-') && recordCommands.has(result.command) && docs.some(d => !/^published_at:\s*["']?\d{4}-\d\d-\d\d/m.test(d.markdown) || !/^(?:published_url|url):\s*["']?https?:\/\//m.test(d.markdown))) fail('发布回写缺少真实发布日期或网址，不能形成已发布记录');
    }
    const digest = hash(JSON.stringify([source, binding.projectId, result.command, result.libraryId, result.authorizationRevision, result.activationNonce, result.sources ?? []]));
    const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
    try {
      const stored = await this.read(id);
      if (Date.now() - stored.review.createdAt > 10 * 60_000) fail('这条管线结果已过期，请在会话中重新生成');
      if (stored.review.state === 'saving' || stored.review.state === 'unknown') fail('上次保存结果尚未核实，本次不会重复写入');
      return stored.review;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const review: PipelineReview = { id, source, projectId: binding.projectId, command: result.command, createdAt: Date.now(), documents: docs, transition: result.transition, sources: result.sources ?? [], state: 'preview' };
    await this.write(review, binding); return review;
  }); }
  materialize(id: string) { return this.exclusive(async () => {
    await this.ready(); const { review, binding } = await this.read(id);
    if (Date.now() - review.createdAt > 10 * 60_000) fail('审阅已过期，请重新预览');
    if (review.state === 'saved') {
      await this.current(binding);
      for (const file of review.artifactFiles ?? []) {
        const target = path.join(binding.projectPath, file.path), stat = await fs.lstat(target);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || await fs.realpath(target) !== target || hash(await fs.readFile(target)) !== file.sha256) fail('已保存的项目成品已变化，本次不会重复写入');
      }
      return review.saved!;
    }
    if (review.state !== 'preview') fail('上次保存结果尚未核实，本次不会重复写入');
    await this.current(binding);
    // 先持久记录尝试。中途失败或进程退出后保持未知，不自动重试。
    review.state = 'saving'; await this.write(review, binding);
    try {
      if (review.transition) {
        const t = review.transition;
        const scope = binding.result;
        await this.reader.stagePipelineDraft(t.path, t.sourceSha256, t.afterContent, { id: scope.libraryId, authorizationRevision: scope.authorizationRevision, activationNonce: scope.activationNonce });
        review.saved = { kind: 'topic', path: t.path, requestId: review.id, libraryId: scope.libraryId, authorizationRevision: scope.authorizationRevision, activationNonce: scope.activationNonce };
      } else {
        const docs = review.documents;
        // 知识新建一次只交接一篇；项目成品保持原文件名与字节，稿件列表只保存索引。
        if (recordCommands.has(review.command) && docs.length !== 1) fail('知识新建需要单篇文稿，请分别审阅');
        const doc = docs[0]!;
        const evidence = `\n\n<!-- Echo pipeline provenance\n${JSON.stringify({ command: review.command, source: review.source, sources: review.sources, documentSha256: docs.map(d => hash(d.markdown)) }, null, 2)}\n-->\n`;
        let text = doc.markdown;
        if (artifactCommands.has(review.command)) {
          const directory = path.join(binding.projectPath, 'content', 'pipeline-results', review.id);
          const secureDirectory = async (target: string) => {
            let current = binding.projectPath;
            for (const part of path.relative(binding.projectPath, target).split(path.sep)) {
              current = path.join(current, part);
              try { await fs.mkdir(current, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
              const stat = await fs.lstat(current);
              if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(current) !== current) fail('项目成品目录包含链接或类型错误');
            }
          };
          review.artifactFiles = [];
          for (const document of docs) {
            const file = path.join(directory, document.suggestedRelativePath); await secureDirectory(path.dirname(file));
            if (file.endsWith('.json')) JSON.parse(document.markdown);
            await this.current(binding);
            await fs.writeFile(file, document.markdown, { flag: 'wx', mode: 0o600 });
            const bytes = await fs.readFile(file), stat = await fs.lstat(file);
            if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || hash(bytes) !== hash(document.markdown)) fail('项目成品写入后尚未核实');
            review.artifactFiles.push({ path: path.relative(binding.projectPath, file).split(path.sep).join('/'), sha256: hash(bytes), bytes: bytes.length });
          }
          text = `# 管线成品\n\n${review.artifactFiles.map(file => `- ${path.posix.basename(file.path)}（${file.bytes} 字节）\n  SHA-256：${file.sha256}`).join('\n')}\n${evidence}`;
        }
        const item = await saveProjectIntakeDraft(binding.projectPath, { id: review.id, title: path.posix.basename(doc.suggestedRelativePath, '.md'), text, expectedSha256: hash(text), source: review.source });
        review.contentSha256 = hash(text);
        review.saved = { kind: recordCommands.has(review.command) ? 'knowledge' : 'artifact', requestId: review.id, projectId: review.projectId, contentId: item.id, createdAt: item.timestamp, suggestedDirectory: path.posix.dirname(doc.suggestedRelativePath), suggestedName: path.posix.basename(doc.suggestedRelativePath), directorySuggestion: `管线 ${review.command}；目标层 ${doc.layer}；新建记录` };
      }
      review.state = 'saved'; await this.write(review, binding); return review.saved;
    } catch (error) { review.state = 'unknown'; await this.write(review, binding); throw error; }
  }); }
  /** 保存服务调用：宿主生成的稿件限制为原命令指定的精确新建目标。 */
  async assertSaveTarget(projectId: string, contentId: string, targetPath: string, operation: string) {
    await this.ready();
    let stored: Awaited<ReturnType<EchoPipelineReviewService['read']>>;
    try { stored = await this.read(contentId); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const { review, binding } = stored;
    if (Date.now() - review.createdAt > 10 * 60_000) fail('管线文稿审阅已过期，请重新预览');
    if (review.projectId !== projectId || review.state !== 'saved' || review.saved?.kind !== 'knowledge' || operation !== 'create_only' || targetPath !== review.documents[0]?.suggestedRelativePath) fail('这份管线稿件仅可按原命令新建到指定知识层');
    await this.current(binding);
    const { item } = await getProjectContent(binding.projectPath, contentId);
    if (hash(await fs.readFile(item.path)) !== review.contentSha256 || JSON.stringify(item.source) !== JSON.stringify(review.source)) fail('管线项目文稿或来源已变化，请重新生成预览');
  }
  async constraint(projectId: string, contentId: string) {
    await this.ready();
    let stored: Awaited<ReturnType<EchoPipelineReviewService['read']>>;
    try { stored = await this.read(contentId); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    const target = stored.review.documents[0]?.suggestedRelativePath;
    if (!target) fail('这份管线稿件没有知识页目标');
    await this.assertSaveTarget(projectId, contentId, target, 'create_only');
    return { targetPath: target, layer: stored.review.documents[0]!.layer, operation: 'create_only' as const };
  }
}
