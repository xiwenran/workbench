import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface PublishingTask {
  schemaVersion: 1;
  taskId: string;
  platform: 'xiaohongshu' | 'x';
  channel: 'bitbrowser' | 'yixiaoer';
  profileId: string;
  accountId: string;
  title: string;
  content: string;
  images: string[];
}
export interface PublishingPreview {
  accountId: string; title: string; content: string; imageCount: number; targetId: string;
}
export type PublicationEvidence =
  | { status: 'published'; postId: string; url: string; accountId: string }
  | { status: 'unknown' | 'failed'; reason: string };
export interface PublishingAdapter {
  prepare(task: PublishingTask): Promise<PublishingPreview>;
  inspect(task: PublishingTask, preview: PublishingPreview): Promise<PublishingPreview>;
  submit(task: PublishingTask, preview: PublishingPreview): Promise<void>;
  verify(task: PublishingTask, preview: PublishingPreview): Promise<PublicationEvidence>;
}
export interface PublishingRecord {
  schemaVersion: 1; task: PublishingTask; digest: string; imageHashes: string[];
  status: 'preparing' | 'prepared' | 'submitting' | 'unknown' | 'failed' | 'published';
  preview?: PublishingPreview; evidence?: PublicationEvidence; updatedAt: string;
}
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const fields = ['schemaVersion', 'taskId', 'platform', 'channel', 'profileId', 'accountId', 'title', 'content', 'images'];
function taskId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value)) throw new Error('任务编号仅支持字母、数字、横线和下划线，最长 80 字符');
}
export function validatePublishingTask(input: unknown): PublishingTask {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('发布任务必须是 JSON 对象');
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some(key => !fields.includes(key))) throw new Error('发布任务包含未知字段，首版仅支持立即发布图文');
  taskId(value.taskId);
  if (value.schemaVersion !== 1) throw new Error('不支持该发布任务版本');
  if (value.platform !== 'xiaohongshu' || value.channel !== 'bitbrowser') throw new Error('该平台或发布渠道尚未接入');
  for (const key of ['profileId', 'accountId']) {
    if (typeof value[key] !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value[key] as string)) throw new Error('请提供明确的浏览器环境编号和小红书账号编号');
  }
  if (typeof value.title !== 'string' || !value.title.trim() || value.title.length > 20 || /[\r\n]/.test(value.title)) throw new Error('标题须为单行非空文字，首版保守限制为 20 个 UTF-16 字符');
  if (typeof value.content !== 'string' || !value.content.trim() || value.content.length > 1000) throw new Error('正文须为非空文字，首版保守限制为 1000 个 UTF-16 字符');
  if (!Array.isArray(value.images) || !value.images.length || value.images.length > 18 || value.images.some(image => typeof image !== 'string' || !path.isAbsolute(image) || !/\.(png|jpe?g|webp)$/i.test(image))) throw new Error('图片须为 1—18 个本地 PNG、JPEG 或 WebP 绝对路径');
  if (new Set(value.images).size !== value.images.length) throw new Error('同一任务内图片路径重复');
  // 固定字段顺序，调用方对象的插入顺序不影响确认摘要。
  return Object.fromEntries(fields.map(key => [key, key === 'images' ? [...value.images as string[]] : value[key]])) as unknown as PublishingTask;
}
async function inspectImages(task: PublishingTask) {
  return Promise.all(task.images.map(async file => {
    let info;
    try { info = await stat(file); }
    catch { throw new Error('图片文件无法读取，请核对本地路径和访问权限'); }
    if (!info.isFile() || info.size === 0 || info.size > 50 * 1024 * 1024) throw new Error('图片须为非空文件且单张不超过 50 MiB');
    const digest = createHash('sha256');
    let bytes = 0;
    try {
      for await (const chunk of createReadStream(file)) {
        bytes += chunk.length;
        if (bytes > 50 * 1024 * 1024) throw new Error('素材读取时已变化');
        digest.update(chunk);
      }
    } catch { throw new Error('图片文件无法读取或读取过程中发生变化，请重新核对素材'); }
    if (bytes !== info.size) throw new Error('素材读取时已变化，请重新核对素材');
    return { path: file, bytes, sha256: digest.digest('hex') };
  }));
}
/** 本地预检可由 Codex 或后续工作台表单调用，不连接浏览器或写发布记录。 */
export async function inspectPublishingTask(input: unknown) {
  const task = validatePublishingTask(input);
  const images = await inspectImages(task);
  const digest = hash(JSON.stringify({ task, imageHashes: images.map(image => image.sha256) }));
  return { task, images, digest };
}
function checkPreview(task: PublishingTask, preview: PublishingPreview) {
  const normal = (text: string) => text.replace(/\r\n/g, '\n').trim();
  if (preview.accountId !== task.accountId || preview.title !== task.title || normal(preview.content) !== normal(task.content) || preview.imageCount !== task.images.length || !preview.targetId) throw new Error('浏览器预览与任务的账号、内容或图片数量不一致，已停止');
}

/** 业务核心供 Codex 命令行与后续工作台服务共用，浏览器细节通过 adapter 注入。 */
export class BrowserPublishingService {
  constructor(readonly stateDir: string, private adapter: PublishingAdapter) {}
  private file(id: string) { taskId(id); return path.join(this.stateDir, `${id}.json`); }
  async read(id: string): Promise<PublishingRecord> {
    const record = JSON.parse(await readFile(this.file(id), 'utf8')) as PublishingRecord;
    validatePublishingTask(record.task);
    if (record.task.taskId !== id || record.schemaVersion !== 1 || !Array.isArray(record.imageHashes)) throw new Error('发布记录损坏或归属不符');
    const digest = hash(JSON.stringify({ task: record.task, imageHashes: record.imageHashes }));
    if (digest !== record.digest) throw new Error('发布记录内容与摘要不符');
    return record;
  }
  private async save(record: PublishingRecord) {
    record.updatedAt = new Date().toISOString();
    const file = this.file(record.task.taskId);
    const temporary = `${file}.${randomUUID()}.tmp`;
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(record, null, 2) + '\n'); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporary, file);
  }
  private async locked<T>(profileId: string, action: () => Promise<T>) {
    const root = path.join(tmpdir(), 'workbench-publishing-locks');
    await mkdir(root, { recursive: true, mode: 0o700 });
    const file = path.join(root, `${hash(profileId)}.lock`);
    let handle;
    try { handle = await open(file, 'wx', 0o600); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('该浏览器环境正被发布任务占用，或上次执行未正常退出；请先核对原任务'); throw error; }
    try { await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })); return await action(); }
    finally { await handle.close(); await unlink(file); }
  }
  async prepare(input: unknown) {
    const inspection = await inspectPublishingTask(input);
    const { task } = inspection;
    const hashes = inspection.images.map(image => image.sha256);
    return this.locked(task.profileId, async () => {
      await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
      // 先登记，崩溃后保留 preparing，而不是重开时重复上传。
      let handle;
      try { handle = await open(this.file(task.taskId), 'wx', 0o600); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('该任务已存在，请读取原记录，不重复填写'); throw error; }
      const record: PublishingRecord = { schemaVersion: 1, task, imageHashes: hashes,
        digest: hash(JSON.stringify({ task, imageHashes: hashes })), status: 'preparing', updatedAt: new Date().toISOString() };
      try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); } finally { await handle.close(); }
      const preview = await this.adapter.prepare(task);
      checkPreview(task, preview);
      record.preview = preview; record.status = 'prepared';
      await this.save(record);
      return record;
    });
  }
  async submit(id: string, confirmedDigest: string) {
    const initial = await this.read(id);
    return this.locked(initial.task.profileId, async () => {
      const record = await this.read(id);
      if (record.status !== 'prepared' || !record.preview) throw new Error('该任务不可再次提交，请先核验原发布结果');
      if (confirmedDigest !== record.digest) throw new Error('确认摘要不匹配，需先确认当前预览');
      if (JSON.stringify((await inspectImages(record.task)).map(image => image.sha256)) !== JSON.stringify(record.imageHashes)) throw new Error('素材字节已变化，请准备新的任务并重新确认');
      checkPreview(record.task, await this.adapter.inspect(record.task, record.preview));
      // 落盘后才能点击，断线或进程退出后也不会自动重发。
      record.status = 'submitting'; await this.save(record);
      try { await this.adapter.submit(record.task, record.preview); }
      catch { record.status = 'unknown'; record.evidence = { status: 'unknown', reason: '提交未取得可靠结果，请只执行核验，勿重复发布' }; await this.save(record); return record; }
      return this.verifyAndSave(record);
    });
  }
  private async verifyAndSave(record: PublishingRecord) {
    let evidence: PublicationEvidence;
    try { evidence = await this.adapter.verify(record.task, record.preview!); }
    catch { evidence = { status: 'unknown', reason: '本次无法核验结果，请稍后只执行核验' }; }
    if (evidence.status === 'published') {
      let url: URL | undefined;
      try { url = new URL(evidence.url); } catch { /* 无效链接不能作为发布证据。 */ }
      if (evidence.accountId !== record.task.accountId || !evidence.postId || url?.protocol !== 'https:' || url.hostname !== 'www.xiaohongshu.com' || url.pathname !== `/explore/${evidence.postId}` || url.search || url.hash) evidence = { status: 'unknown', reason: '作品证据缺失或账号不符' };
    }
    record.status = evidence.status; record.evidence = evidence;
    await this.save(record); return record;
  }
  async verify(id: string) {
    const initial = await this.read(id);
    return this.locked(initial.task.profileId, async () => {
      const record = await this.read(id);
      if (record.status === 'published') return record;
      if (!record.preview || !['submitting', 'unknown'].includes(record.status)) throw new Error('该任务尚未提交，不能核验为已发布');
      return this.verifyAndSave(record);
    });
  }
}
