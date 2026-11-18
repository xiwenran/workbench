import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { PublishingLedger, publicationContentKey } from './publishing-ledger.js';
import { reviewPublishingContent, PublishingSafetyStop, type PublishingReview } from './publishing-safety.js';
import { MAX_SUBMISSION_LOG_ENTRIES, PublishingBeforeClickError, normalizeSubmissionProgress, submissionFailureCode, submissionFailureMessage, type PublishingSubmissionProgress, type PublishingSubmissionLogEntry, type PublishingSubmissionFailure, type PublishingSubmissionStage } from './publishing-submission.js';
import {samePublishingImages,type PublishingImageIdentity} from './publishing-image-evidence.js';
import {publishingContentsEqual} from './publishing-text-evidence.js';
import { automaticPublicationIds, normalizeManualPublicationReference, snapshotAutomaticPublication, type ManualPublicationObservation, type ManualPublicationReceipt, type ManualPublicationEvidence } from './publishing-manual.js';
import { assertPublishingCleanupPlatform, executePublishingSnapshotCleanup, previewPublishingSnapshotCleanup, type PublishingSnapshotCleanupOptions, type PublishingSnapshotCleanupPlan, type PublishingSnapshotCleanupReceipt } from './publishing-snapshot-cleanup.js';
import {normalizePublishingDiagnostic,type PublishingDiagnostic,type PublishingDiagnosticCode} from './publishing-submission.js';
import type {CreatorPublicationObservation} from './publishing-creator-verification.js';
import type {MobilePublicationObservation} from './publishing-mobile-verification.js';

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
  review?: PublishingReview;
}
export interface PublishingPreview {
  accountId: string; title: string; content: string; imageCount: number; targetId: string; imageKeys: string[];
  media?: { key: string; size: number; width: number; height: number; format: string }[];
  topics?: {id:string;name:string}[];
  pageSettings?: import('./publishing-page-state.js').PublishingPageState;
  imageIdentities?: PublishingImageIdentity[];
  uploadSnapshot?: {directory:string;files:string[]};
}
export type PublishingSubmissionReceipt =
  { postId: string; requestId: string; source: 'observed-create-response' }
  | { taskId: string; source: 'yixiaoer-create-response' };
export type PublicationEvidence =
  | ManualPublicationEvidence
  | { status: 'published'; postId: string; url: string; accountId: string; title: string; content: string; imageCount: number; imageHashes: string[]; imageIdentities?: PublishingImageIdentity[]; source: 'public-note' }
  | { status: 'published'; taskId: string; accountId: string; source: 'yixiaoer-task'; providerStatus: 'allsuccessful' }
  | { status: 'published'; postId: string; accountId: string; source: 'creator-published-list'; checkedAt: string; publishedAt: string }
  | { status: 'pending'; taskId: string; source: 'yixiaoer-task' }
  | { status: 'pending'; taskId: string; accountId: string; source: 'xiaohongshu-create-response'; providerStatus: 'accepted' }
  | { status: 'unknown' | 'failed'; reason: string };
export interface PublishingAdapter {
  release?(task: PublishingTask, preview?: PublishingPreview): Promise<void>;
  prepare(task: PublishingTask, imageHashes?: readonly string[]): Promise<PublishingPreview>;
  inspect(task: PublishingTask, preview: PublishingPreview): Promise<PublishingPreview>;
  submit(task: PublishingTask, preview: PublishingPreview, onProgress?: (event: PublishingSubmissionProgress) => Promise<void>, onDiagnostic?: (code:PublishingDiagnosticCode)=>Promise<void>): Promise<PublishingSubmissionReceipt | void>;
  verify(task: PublishingTask, preview: PublishingPreview, receipt?: PublishingSubmissionReceipt): Promise<PublicationEvidence>;
  observeManualPublication?(task: PublishingTask, postId: string): Promise<ManualPublicationObservation>;
  observeCreatorPublication?(task:PublishingTask,submittedAt:string,expectedPostId?:string):Promise<CreatorPublicationObservation>;
  observePublicPublication?(task:PublishingTask,postId:string):Promise<PublicationEvidence>;
  observeMobilePublication?(task:PublishingTask,postId:string):Promise<MobilePublicationObservation>;
}
export interface PublishingRecord {
  schemaVersion: 1; task: PublishingTask; digest: string; imageHashes: string[];
  status: 'preparing' | 'prepared' | 'submitting' | 'unknown' | 'failed' | 'published';
  preview?: PublishingPreview; evidence?: PublicationEvidence; updatedAt: string;
  submissionReceipt?: PublishingSubmissionReceipt;
  submissionLog?: PublishingSubmissionLogEntry[];
  submissionFailure?: PublishingSubmissionFailure;
  submissionDiagnostics?: PublishingDiagnostic[];
  creatorVerification?: CreatorPublicationObservation;
  publicVerification?: {status:'verified'|'pending'|'mismatch'|'login-required';checkedAt:string;postId:string};
  mobileVerification?: MobilePublicationObservation;
  manualPublication?: ManualPublicationReceipt;
  snapshotCleanup?: PublishingSnapshotCleanupReceipt;
  attemptId?: string; contentKey?: string; reviewReport?: ReturnType<typeof reviewPublishingContent>;
}
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const fields = ['schemaVersion', 'taskId', 'platform', 'channel', 'profileId', 'accountId', 'title', 'content', 'images', 'review'];
function publicEvidenceMatches(record:PublishingRecord,evidence:PublicationEvidence,postId:string) {
  if(evidence.status!=='published'||evidence.source!=='public-note')return false;
  let url:URL;try{url=new URL(evidence.url);}catch{return false;}
  const hashes=(values:unknown):values is string[]=>Array.isArray(values)&&values.length===record.task.images.length&&values.every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v));
  const complete=hashes(record.imageHashes)&&hashes(evidence.imageHashes);
  const bytes=complete&&JSON.stringify(evidence.imageHashes)===JSON.stringify(record.imageHashes);
  const pixels=complete&&record.preview?.imageIdentities?.length===record.task.images.length&&JSON.stringify(record.preview.imageIdentities.map(i=>i.sha256))===JSON.stringify(record.imageHashes)&&evidence.imageIdentities?.length===record.task.images.length&&JSON.stringify(evidence.imageIdentities.map(i=>i.sha256))===JSON.stringify(evidence.imageHashes)&&samePublishingImages(record.preview.imageIdentities,evidence.imageIdentities);
  return Boolean((bytes||pixels)&&evidence.postId===postId&&/^[a-f0-9]{24}$/.test(postId)&&evidence.accountId===record.task.accountId&&evidence.title===record.task.title&&publishingContentsEqual(record.task.content,evidence.content)&&evidence.imageCount===record.task.images.length&&url.protocol==='https:'&&url.hostname==='www.xiaohongshu.com'&&url.pathname===`/explore/${postId}`&&!url.search&&!url.hash);
}
function taskId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value)) throw new Error('任务编号仅支持字母、数字、横线和下划线，最长 80 字符');
}
export function validatePublishingTask(input: unknown): PublishingTask {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('发布任务必须是 JSON 对象');
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some(key => !fields.includes(key))) throw new Error('发布任务包含未知字段，首版仅支持立即发布图文');
  taskId(value.taskId);
  if (value.schemaVersion !== 1) throw new Error('不支持该发布任务版本');
  if (value.platform !== 'xiaohongshu' || !['bitbrowser', 'yixiaoer'].includes(value.channel as string)) throw new Error('该平台或发布渠道尚未接入');
  for (const key of ['profileId', 'accountId']) {
    if (typeof value[key] !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value[key] as string)) throw new Error('请提供明确的浏览器环境编号和小红书账号编号');
  }
  if (typeof value.title !== 'string' || !value.title.trim() || value.title.length > 20 || /[\r\n]/.test(value.title)) throw new Error('标题须为单行非空文字，首版保守限制为 20 个 UTF-16 字符');
  if (typeof value.content !== 'string' || !value.content.trim() || value.content.length > 1000) throw new Error('正文须为非空文字，首版保守限制为 1000 个 UTF-16 字符');
  if (!Array.isArray(value.images) || !value.images.length || value.images.length > 18 || value.images.some(image => typeof image !== 'string' || !path.isAbsolute(image) || !/\.(png|jpe?g|webp)$/i.test(image))) throw new Error('图片须为 1—18 个本地 PNG、JPEG 或 WebP 绝对路径');
  if (new Set(value.images).size !== value.images.length) throw new Error('同一任务内图片路径重复');
  let canonicalReview: PublishingReview | undefined;
  if (value.review !== undefined) {
    const review = value.review as Record<string, unknown>;
    const keys = ['rightsConfirmed', 'factsConfirmed', 'platformRulesConfirmed', 'aiGenerated', 'commercial'];
    if (!review || typeof review !== 'object' || Object.keys(review).some(key => !keys.includes(key)) || keys.some(key => typeof review[key] !== 'boolean')) throw new Error('发布前确认须明确填写授权、事实、平台规则、AI 和商业性质');
    canonicalReview = Object.fromEntries(keys.map(key => [key, review[key]])) as unknown as PublishingReview;
  }
  // 固定字段顺序，调用方对象的插入顺序不影响确认摘要。
  return Object.fromEntries(fields.map(key => [key, key === 'images' ? [...value.images as string[]] : key === 'review' ? canonicalReview : value[key]])) as unknown as PublishingTask;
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
export async function inspectPublishingTask(input: unknown, imageFiles?: string[]) {
  const task = validatePublishingTask(input);
  if (imageFiles && imageFiles.length !== task.images.length) throw new Error('飞书附件张数与原任务不一致');
  const images = await inspectImages(imageFiles ? { ...task, images: imageFiles } : task);
  const digest = hash(JSON.stringify({ task, imageHashes: images.map(image => image.sha256) }));
  return { task, images, digest, contentKey: publicationContentKey({ ...task, imageHashes: images.map(image => image.sha256) }), reviewReport: reviewPublishingContent(task) };
}
function checkPreview(task: PublishingTask, preview: PublishingPreview, imageHashes: string[], baseline?: PublishingPreview) {
  const normal = (text: string) => text.replace(/\r\n/g, '\n');
  if (preview.accountId !== task.accountId || preview.title !== task.title || normal(preview.content) !== normal(task.content) || preview.imageCount !== task.images.length || !preview.targetId
    || !Array.isArray(preview.imageKeys) || preview.imageKeys.length !== task.images.length || preview.imageKeys.some(key => !/^[a-f0-9]{64}$/.test(key))
    || JSON.stringify(preview.imageKeys) !== JSON.stringify(imageHashes)
    || (preview.imageIdentities && (!samePublishingImages(preview.imageIdentities,preview.imageIdentities)||JSON.stringify(preview.imageIdentities.map(i=>i.sha256))!==JSON.stringify(imageHashes)))
    || (baseline && (preview.targetId !== baseline.targetId || JSON.stringify(preview.imageKeys) !== JSON.stringify(baseline.imageKeys) || JSON.stringify(preview.media) !== JSON.stringify(baseline.media) || JSON.stringify(preview.topics)!==JSON.stringify(baseline.topics)||JSON.stringify(preview.pageSettings)!==JSON.stringify(baseline.pageSettings)||JSON.stringify(preview.imageIdentities)!==JSON.stringify(baseline.imageIdentities)))) throw new Error('浏览器预览与任务的账号、内容或图片顺序不一致，已停止');
}

async function readPublishingRecord(file: string, id: string): Promise<PublishingRecord> {
  const record = JSON.parse(await readFile(file, 'utf8')) as PublishingRecord;
  validatePublishingTask(record.task);
  if (record.task.taskId !== id || record.schemaVersion !== 1 || !Array.isArray(record.imageHashes)) throw new Error('发布记录损坏或归属不符');
  if (hash(JSON.stringify({ task: record.task, imageHashes: record.imageHashes })) !== record.digest) throw new Error('发布记录内容与摘要不符');
  return record;
}
/** 排期只检查本地原记录；不创建适配器，也不打开网页。 */
export async function inspectPublishingSchedule(stateDir: string, task: PublishingTask, digest: string, ledger: PublishingLedger, fallback?: PublishingRecord) {
  taskId(task.taskId);
  const file = path.join(stateDir, `${task.taskId}.json`);
  let record: PublishingRecord | undefined;
  try { record = await readPublishingRecord(file, task.taskId); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const untouched = (value: PublishingRecord) => ['preparing','prepared','failed'].includes(value.status) && value.digest === digest
    && !value.submissionReceipt && !value.submissionLog?.length && !value.evidence && !value.manualPublication && !value.submissionFailure;
  if (fallback && !untouched(fallback)) throw new Error('原任务已有提交或未知结果，不能重新排期');
  if (record) {
    if (!untouched(record) || JSON.stringify(record.task) !== JSON.stringify(task)) throw new Error('原任务已有提交或内容已变化，不能重新排期');
    const attempt = await ledger.assertOwner({ platform: task.platform, accountId: task.accountId, attemptId: record.attemptId, stateFile: file, digest,
      contentKey: publicationContentKey({ ...task, imageHashes: record.imageHashes }) });
    if (!['prepared','failed'].includes(attempt.stage)) throw new Error('原任务仍在执行或结果未明，不能重新排期');
  } else {
    if (fallback && (fallback.status !== 'preparing' || fallback.attemptId || fallback.preview)) throw new Error('原发布记录缺失，保留现场，不能重新排期');
    const facts = await ledger.read(task.platform, task.accountId);
    if (facts.attempts.some(a => a.taskId === task.taskId || a.stateFile === file)) throw new Error('原发布记录缺失，保留账本事实，不能重新排期');
  }
  await ledger.assertAvailable(task.platform, task.accountId);
  return record;
}

/** 业务核心供 Codex 命令行与后续工作台服务共用，浏览器细节通过 adapter 注入。 */
export class BrowserPublishingService {
  constructor(readonly stateDir: string, private adapter: PublishingAdapter, readonly ledger = new PublishingLedger(), private cleanupOptions: PublishingSnapshotCleanupOptions = {}, private imageFiles?: string[]) {}
  private mediaTask(task: PublishingTask): PublishingTask {
    return this.imageFiles ? { ...task, images: this.imageFiles } : task;
  }
  private file(id: string) { taskId(id); return path.join(this.stateDir, `${id}.json`); }
  async read(id: string): Promise<PublishingRecord> {
    return readPublishingRecord(this.file(id), id);
  }
  private async save(record: PublishingRecord) {
    record.updatedAt = new Date().toISOString();
    const file = this.file(record.task.taskId);
    const temporary = `${file}.${randomUUID()}.tmp`;
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(record, null, 2) + '\n'); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporary, file);
    const directory = await open(this.stateDir, 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  }
  private requireReview(task: PublishingTask) {
    const review = reviewPublishingContent(task);
    if (review.issues.length) throw new Error('发布前检查未完成：' + review.issues.join('；'));
    return review;
  }
  private owner(record: PublishingRecord) {
    return this.ledger.assertOwner({ platform: record.task.platform, accountId: record.task.accountId,
      attemptId: record.attemptId, stateFile: this.file(record.task.taskId), digest: record.digest,
      contentKey: publicationContentKey({ ...record.task, imageHashes: record.imageHashes }) });
  }
  private async withRecord<T>(id: string, action: (record: PublishingRecord) => Promise<T>) {
    const initial = await this.read(id);
    return this.ledger.withAccount(initial.task.platform, initial.task.accountId, async () => {
      const record = await this.read(id);
      if (record.task.platform !== initial.task.platform || record.task.accountId !== initial.task.accountId) throw new Error('记录账号发生变化，已停止');
      return action(record);
    });
  }
  async prepare(input: unknown) {
    const inspection = await inspectPublishingTask(input, this.imageFiles);
    const { task } = inspection;
    const hashes = inspection.images.map(image => image.sha256);
    const reviewReport = this.requireReview(task);
    return this.ledger.withAccount(task.platform, task.accountId, async () => {
      await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
      try { await stat(this.file(task.taskId)); throw new Error('该任务已存在，请读取原记录，不重复填写'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const attempt = await this.ledger.reserve({ platform: task.platform, accountId: task.accountId, contentKey: inspection.contentKey,
        taskId: task.taskId, stateFile: this.file(task.taskId), digest: inspection.digest, channel: task.channel, profileId: task.profileId });
      const record: PublishingRecord = { schemaVersion: 1, task, imageHashes: hashes,
        digest: inspection.digest, status: 'preparing', updatedAt: new Date().toISOString(), attemptId: attempt.id,
        contentKey: inspection.contentKey, reviewReport };
      try {
        const handle = await open(this.file(task.taskId), 'wx', 0o600);
        try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); } finally { await handle.close(); }
        const preview = await this.adapter.prepare(this.mediaTask(task),[...hashes]);
        checkPreview(task, preview, hashes);
        record.preview = preview; record.status = 'prepared';
        await this.save(record);
        await this.ledger.update(task.platform, task.accountId, attempt.id, 'prepared');
        return record;
      } catch (error) {
        const reason = error instanceof PublishingSafetyStop ? error.message : '填写或本地记录异常，需人工检查原任务';
        await this.ledger.update(task.platform, task.accountId, attempt.id, 'failed', error instanceof PublishingSafetyStop && error.code === 'login' ? undefined : reason, error instanceof PublishingSafetyStop && ['identity', 'challenge', 'restricted'].includes(error.code) ? 'account' : 'attempt');
        throw error;
      }
    });
  }
  async submit(id: string, confirmedDigest: string) {
    return this.withRecord(id, async record => {
      if (record.status !== 'prepared' || !record.preview) throw new Error('该任务不可再次提交，请先核验原发布结果');
      const attempt = await this.owner(record);
      if (attempt.stage !== 'prepared') throw new Error('统一账本显示任务已经进入提交或异常状态，不能再次提交');
      await this.ledger.assertAvailable(record.task.platform, record.task.accountId);
      this.requireReview(record.task);
      if (confirmedDigest !== record.digest) throw new Error('确认摘要不匹配，需先确认当前预览');
      const taskWithMedia = this.mediaTask(record.task);
      if (JSON.stringify((await inspectImages(taskWithMedia)).map(image => image.sha256)) !== JSON.stringify(record.imageHashes)) throw new Error('素材字节已变化，请准备新的任务并重新确认');
      try { checkPreview(record.task, await this.adapter.inspect(taskWithMedia, record.preview), record.imageHashes, record.preview); }
      catch (error) {
        const code = error instanceof PublishingSafetyStop ? submissionFailureCode(error) : 'validation-failed';
        record.submissionFailure = { stage: 'not-started', code, at: new Date().toISOString(), noPointerInput: true };
        await this.ledger.update(record.task.platform, record.task.accountId, attempt.id, 'prepared', code === 'safety-login' ? undefined : submissionFailureMessage(code), ['safety-identity', 'safety-challenge', 'safety-restricted'].includes(code) ? 'account' : 'attempt');
        await this.save(record); throw new Error(submissionFailureMessage(code));
      }
      // 两份记录都先落盘，任何一步异常都不会进入点击。
      await this.ledger.update(record.task.platform, record.task.accountId, attempt.id, 'submitting');
      record.status = 'submitting'; delete record.submissionFailure; await this.save(record);
      const stages = new Set<PublishingSubmissionStage>();
      let progressQueue: Promise<void> = Promise.resolve(), progressFailed = false, acceptingProgress = true;
      let progressFailureCode: 'progress-invalid' | 'progress-save-failed' | undefined;
      let progressFailureStage: PublishingSubmissionStage | undefined;
      const onProgress = (event: PublishingSubmissionProgress): Promise<void> => {
        if (!acceptingProgress) {
          const closed = Promise.reject(new Error('本次提交记录已结束')); void closed.catch(() => undefined); return closed;
        }
        const job = progressQueue.then(async () => {
          let entry: PublishingSubmissionLogEntry;
          try {
            if ((record.submissionLog?.length ?? 0) >= MAX_SUBMISSION_LOG_ENTRIES) throw new Error('log capacity');
            entry = normalizeSubmissionProgress(event, stages, record.task.channel);
          } catch { progressFailureCode = 'progress-invalid'; throw new Error('提交阶段记录不符合约定'); }
          const previous = record.submissionLog;
          record.submissionLog = [...previous ?? [], entry];
          try { await this.save(record); }
          catch { record.submissionLog = previous; progressFailureCode = 'progress-save-failed'; progressFailureStage = entry.stage; throw new Error('提交阶段记录未能持久保存'); }
          stages.add(entry.stage);
        });
        progressQueue = job; void job.catch(() => { progressFailed = true; });
        return job;
      };
      try {
        const onDiagnostic = (code:PublishingDiagnosticCode) => {
          const job=progressQueue.then(async()=>{
            if(!acceptingProgress)throw new Error('本次提交记录已结束');
            const entry=normalizePublishingDiagnostic(code);
            if((record.submissionDiagnostics?.length??0)<32){record.submissionDiagnostics=[...record.submissionDiagnostics??[],entry];await this.save(record);}
          });
          progressQueue=job;void job.catch(()=>{progressFailed=true;});return job;
        };
        const receipt = await this.adapter.submit(taskWithMedia, record.preview, onProgress,onDiagnostic);
        await progressQueue;
        acceptingProgress = false;
        if (receipt) { record.submissionReceipt = receipt; await this.save(record); }
      }
      catch (error) {
        acceptingProgress = false;
        await progressQueue.catch(() => undefined);
        const beforePointer = error instanceof PublishingBeforeClickError && !progressFailed && !stages.has('pointer-intent') && !stages.has('pointer-released') && !stages.has('create-request-observed') && !stages.has('create-receipt-observed');
        const code = progressFailureCode ?? (error instanceof PublishingBeforeClickError && !beforePointer ? 'submission-unconfirmed' : submissionFailureCode(error));
        record.submissionFailure = { stage: progressFailureStage ?? [...stages].at(-1) ?? 'not-started', code, at: new Date().toISOString(), noPointerInput: beforePointer };
        record.status = beforePointer ? 'prepared' : 'unknown';
        record.evidence = { status: 'unknown', reason: submissionFailureMessage(code) };
        await this.ledger.update(record.task.platform, record.task.accountId, attempt.id, record.status, beforePointer && code === 'safety-login' ? undefined : record.evidence.reason, ['safety-identity', 'safety-challenge', 'safety-restricted'].includes(code) ? 'account' : 'attempt'); await this.save(record); return record;
      }
      return this.verifyAndSave(record);
    });
  }
  /** 仅重新准备尚未提交的原尝试；登录失效可在重新登录后重试，其他暂停仍须核对。 */
  async retryPreparation(id: string, confirmedDigest: string, existingPreview?: PublishingPreview) {
    const baseline = existingPreview ? structuredClone(existingPreview) : undefined;
    return this.withRecord(id, async record => {
      const attempt = await this.owner(record);
      if (!['preparing', 'failed', 'prepared'].includes(attempt.stage) || !['preparing', 'failed', 'prepared'].includes(record.status) || record.submissionReceipt) throw new Error('该任务已进入提交或结果未明，不能重新上传');
      if (confirmedDigest !== record.digest) throw new Error('重新准备的确认摘要不符');
      await this.ledger.assertAvailable(record.task.platform, record.task.accountId);
      this.requireReview(record.task);
      const taskWithMedia = this.mediaTask(record.task);
      if (JSON.stringify((await inspectImages(taskWithMedia)).map(image => image.sha256)) !== JSON.stringify(record.imageHashes)) throw new Error('原任务素材已变化，请保留原记录并建立新任务');
      if (baseline) checkPreview(record.task, baseline, record.imageHashes);
      await this.ledger.update(record.task.platform, record.task.accountId, attempt.id, 'preparing');
      record.status = 'preparing'; delete record.preview; await this.save(record);
      try {
        // 已经上传且经操作者核对的页面只读回验，不再次上传。
        const preview = baseline ? await this.adapter.inspect(taskWithMedia, baseline) : await this.adapter.prepare(taskWithMedia,[...record.imageHashes]);
        checkPreview(record.task, preview, record.imageHashes, baseline);
        record.preview = preview; record.status = 'prepared'; await this.save(record);
        await this.ledger.update(record.task.platform, record.task.accountId, attempt.id, 'prepared'); return record;
      } catch (error) {
        await this.ledger.update(record.task.platform, record.task.accountId, attempt.id, 'failed', error instanceof PublishingSafetyStop && error.code === 'login' ? undefined : error instanceof PublishingSafetyStop ? error.message : '重新准备失败，需人工检查原任务', error instanceof PublishingSafetyStop && ['identity', 'challenge', 'restricted'].includes(error.code) ? 'account' : 'attempt'); throw error;
      }
    });
  }
  private async verifyAndSave(record: PublishingRecord) {
    let evidence: PublicationEvidence;
    try {
      const receipt = record.submissionReceipt;
      evidence = (record.task.channel === 'bitbrowser' && receipt?.source === 'observed-create-response' && /^[a-f0-9]{24}$/.test(receipt.postId) && receipt.requestId)
        || (record.task.channel === 'yixiaoer' && receipt?.source === 'yixiaoer-create-response' && /^[A-Za-z0-9_-]{1,128}$/.test(receipt.taskId))
        ? await this.adapter.verify(record.task, record.preview!, receipt)
        : { status: 'unknown', reason: '未持久保存本次创建响应的作品编号，保留未知结果，请人工核验，勿重复发布' };
    }
    catch (error) { evidence = { status: 'unknown', reason: error instanceof PublishingSafetyStop ? error.message : '本次无法核验结果，请稍后只执行核验' }; }
    if (evidence.status === 'pending') {
      if (evidence.source === 'manual-user-confirmation') evidence = { status: 'unknown', reason: '人工确认结果须由独立登记流程核验' };
      else if(evidence.source==='xiaohongshu-create-response') {
        if(record.task.channel!=='bitbrowser'||record.submissionReceipt?.source!=='observed-create-response'||evidence.taskId!==record.submissionReceipt.postId||evidence.accountId!==record.task.accountId||evidence.providerStatus!=='accepted')evidence={status:'unknown',reason:'小红书受理回执与本次任务不符'};
      }else if (record.task.channel !== 'yixiaoer' || record.submissionReceipt?.source !== 'yixiaoer-create-response' || evidence.taskId !== record.submissionReceipt.taskId) evidence = { status: 'unknown', reason: '蚁小二等待中任务的创建回执不符' };
    } else if (evidence.status === 'published' && evidence.source === 'manual-user-confirmation') {
      evidence = { status: 'unknown', reason: '人工确认结果须由独立登记流程核验' };
    } else if (evidence.status === 'published' && evidence.source === 'yixiaoer-task') {
      if (record.task.channel !== 'yixiaoer' || record.submissionReceipt?.source !== 'yixiaoer-create-response' || evidence.taskId !== record.submissionReceipt.taskId || evidence.accountId !== record.task.accountId || evidence.providerStatus !== 'allsuccessful') evidence = { status: 'unknown', reason: '蚁小二任务归属或最终状态不符' };
    } else if (evidence.status === 'published') {
      if (record.task.channel !== 'bitbrowser' || record.submissionReceipt?.source !== 'observed-create-response' || !publicEvidenceMatches(record,evidence,record.submissionReceipt.postId)) evidence = { status: 'unknown', reason: '作品详情证据缺失，或账号、标题、正文、图片数量不符' };
    }
    record.status = evidence.status === 'pending' ? 'submitting' : evidence.status; record.evidence = evidence;
    // 比特已持久受理后仅隔离原篇；蚁小二继续沿用原等待流程。
    const ledgerStage = record.task.channel === 'bitbrowser' && evidence.status === 'pending' ? 'unknown' : record.status;
    await this.ledger.update(record.task.platform, record.task.accountId, record.attemptId!, ledgerStage, evidence.status === 'published' || evidence.status === 'pending' ? undefined : evidence.reason);
    await this.save(record); return record;
  }
  async verify(id: string) {
    return this.withRecord(id, async record => {
      const attempt = await this.owner(record);
      if (record.status === 'published') {
        if (record.evidence?.status === 'published' && record.evidence.source === 'creator-published-list' && attempt.stage !== 'published') {
          await this.ledger.update(record.task.platform, record.task.accountId, attempt.id, 'published');
        }
        return record;
      }
      if (record.manualPublication) return this.verifyManualAndSave(record);
      if (!record.preview || !['submitting', 'unknown'].includes(attempt.stage)) throw new Error('该任务尚未提交，不能核验为已发布');
      await this.verifyAndSave(record);
      let mobilePostId=record.submissionReceipt?.source==='observed-create-response'?record.submissionReceipt.postId:undefined;
      const savedCandidate=record.creatorVerification;
      if(!mobilePostId&&savedCandidate?.status==='published'&&savedCandidate.source==='creator-published-list'&&savedCandidate.accountId===record.task.accountId&&savedCandidate.title===record.task.title&&savedCandidate.postId&&/^[a-f0-9]{24}$/.test(savedCandidate.postId)&&Number.isFinite(Date.parse(savedCandidate.checkedAt)))mobilePostId=savedCandidate.postId;
      const submittedAt=record.submissionLog?.find(entry=>entry.stage==='pointer-intent')?.at;
      if (record.task.channel === 'bitbrowser' && mobilePostId && submittedAt && this.adapter.observeCreatorPublication
        && record.evidence?.status === 'pending' && record.evidence.source === 'xiaohongshu-create-response') {
        let observed: CreatorPublicationObservation;
        try { observed = await this.adapter.observeCreatorPublication(record.task, submittedAt, mobilePostId); }
        catch (error) {
          observed = { status: 'unresolved', source: 'creator-published-list', checkedAt: new Date().toISOString(), accountId: record.task.accountId,
            reason: error instanceof PublishingSafetyStop ? error.message : '暂时无法读取创作者中心，保留平台受理结果' };
        }
        if (observed.source === 'creator-published-list' && observed.accountId === record.task.accountId && Number.isFinite(Date.parse(observed.checkedAt))) {
          if (observed.status === 'unresolved') record.creatorVerification = observed;
          if (observed.status === 'published' && observed.postId === mobilePostId && observed.title === record.task.title
            && observed.publishedAt && Number.isFinite(Date.parse(observed.publishedAt))) {
            record.creatorVerification = observed;
            record.status = 'published';
            record.evidence = { status: 'published', source: observed.source, postId: mobilePostId, accountId: observed.accountId,
              checkedAt: observed.checkedAt, publishedAt: observed.publishedAt };
          }
          await this.save(record);
          if (record.status === 'published') await this.ledger.update(record.task.platform, record.task.accountId, attempt.id, 'published');
        }
        return record;
      }
      // 没有本次创建回执的旧记录只保存候选，保留原账本状态。
      if(record.task.channel==='bitbrowser'&&!mobilePostId&&!record.submissionReceipt&&submittedAt&&this.adapter.observeCreatorPublication){
        const observed=await this.adapter.observeCreatorPublication(record.task,submittedAt);
        if(observed.source!=='creator-published-list'||observed.accountId!==record.task.accountId||!Number.isFinite(Date.parse(observed.checkedAt)))throw new Error('后台补核证据归属无效');
        if(observed.status==='published'&&(!observed.postId||!/^[a-f0-9]{24}$/.test(observed.postId)||observed.title!==record.task.title))throw new Error('后台作品编号或标题与任务不符');
        record.creatorVerification=observed;
        await this.save(record);
        if(observed.status==='published')mobilePostId=observed.postId;
      }
      if(mobilePostId&&this.adapter.observeMobilePublication){
        await this.observeMobileAndSave(record,mobilePostId);
      }
      return record;
    });
  }
  private async observeMobileAndSave(record:PublishingRecord,postId:string){
    if(!this.adapter.observeMobilePublication)return;
    const mobile=await this.adapter.observeMobilePublication(record.task,postId);
    if(mobile.source!=='native-xhs'||mobile.requestedPostId!==postId||!['visible','blocked','failed'].includes(mobile.status)||!Number.isFinite(Date.parse(mobile.observedAt)))throw new Error('虚拟手机观察结果归属无效');
    record.mobileVerification=mobile;
    await this.save(record);
  }
  /** User-confirmed registration only. It never prepares, uploads, submits or clears an account pause. */
  async registerManualPublication(id: string, confirmedDigest: string, input: { reference: unknown; confirmed: true }) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).sort().join(',') !== 'confirmed,reference' || input.confirmed !== true) throw new Error('请先明确确认已在平台核对账号、正文、图片与公开范围');
    const postId = normalizeManualPublicationReference(input.reference);
    return this.withRecord(id, async record => {
      const attempt = await this.owner(record);
      if (confirmedDigest !== record.digest) throw new Error('人工登记确认摘要不匹配');
      if (record.task.channel !== 'bitbrowser' || !record.preview) throw new Error('人工登记仅适用于已保留预览的浏览器发布任务');
      if (record.manualPublication) {
        if (record.manualPublication.postId !== postId) throw new Error('人工登记已绑定作品编号，不能更换');
        return record;
      }
      if (!['prepared', 'unknown', 'submitting'].includes(record.status) || !['prepared', 'unknown', 'submitting'].includes(attempt.stage)) throw new Error('该任务状态不允许人工登记，已有发布事实保持不变');
      if (automaticPublicationIds(record).some(id => id !== postId)) throw new Error('人工作品编号与已保存的自动受理回执不一致');
      record.manualPublication = { postId, confirmedAt: new Date().toISOString(), confirmation: { account: true, content: true, images: true, visibility: true }, originalAutomatic: snapshotAutomaticPublication(record) };
      record.status = 'submitting';
      await this.ledger.update(record.task.platform, record.task.accountId, attempt.id, 'submitting');
      await this.save(record);
      return this.verifyManualAndSave(record);
    });
  }
  private async verifyManualAndSave(record: PublishingRecord) {
    const manual = record.manualPublication!;
    let evidence: PublicationEvidence;
    try {
      if (!this.adapter.observeManualPublication) throw new Error('manual observer unavailable');
      const observed = await this.adapter.observeManualPublication(record.task, manual.postId);
      if (!observed || observed.postId !== manual.postId) throw new Error('manual identity mismatch');
      if (observed.status === 'pending') evidence = { status: 'pending', taskId: manual.postId, source: 'manual-user-confirmation' };
      else if (observed.status === 'available' && normalizeManualPublicationReference(observed.url) === manual.postId
        && observed.accountId === record.task.accountId && observed.title === record.task.title
        && publishingContentsEqual(record.task.content, observed.content) && observed.imageCount === record.task.images.length) {
        evidence = { status: 'published', postId: manual.postId, url: `https://www.xiaohongshu.com/explore/${manual.postId}`, accountId: record.task.accountId, title: record.task.title, content: record.task.content, imageCount: record.task.images.length, source: 'manual-user-confirmation', imagesConfirmedByUser: true, visibilityConfirmedByUser: true };
      } else throw new Error('manual observation mismatch');
    } catch { evidence = { status: 'unknown', reason: '人工登记的公开作品尚未通过编号、账号、标题、完整正文与图片数量核验，请保留原任务并人工检查' }; }
    record.evidence = evidence; record.status = evidence.status === 'pending' ? 'submitting' : evidence.status;
    await this.ledger.update(record.task.platform, record.task.accountId, record.attemptId!, record.status, evidence.status === 'unknown' || evidence.status === 'failed' ? evidence.reason : undefined);
    await this.save(record);
    if(record.status!=='published')await this.observeMobileAndSave(record,manual.postId);
    return record;
  }
  async previewSnapshotCleanup(id: string): Promise<PublishingSnapshotCleanupPlan> {
    return this.withRecord(id, async record => {
      const attempt = await this.owner(record);
      if (attempt.stage !== 'published') throw new Error('统一账本尚未确认发布完成，不能清理上传副本');
      return previewPublishingSnapshotCleanup(record, this.cleanupOptions);
    });
  }
  async cleanupSnapshot(id: string, planDigest: string): Promise<PublishingSnapshotCleanupReceipt> {
    return this.withRecord(id, async record => {
      const attempt = await this.owner(record);
      if (attempt.stage !== 'published') throw new Error('统一账本尚未确认发布完成，不能清理上传副本');
      assertPublishingCleanupPlatform(this.cleanupOptions);
      const plan = await previewPublishingSnapshotCleanup(record, this.cleanupOptions);
      if (plan.digest !== planDigest) throw new Error('上传副本或清理计划已变化，请重新预览确认');
      const frozen = structuredClone(record);
      record.snapshotCleanup = { status: 'unknown', at: new Date().toISOString(), planDigest, bytes: plan.totalBytes, originalDirectory: plan.directory, code: 'cleanup-started' };
      // Persist before moving anything: a crash cannot turn an uncertain cleanup into an automatic retry.
      await this.save(record);
      record.snapshotCleanup = await executePublishingSnapshotCleanup(frozen, planDigest, {
        ...this.cleanupOptions,
        onQuarantine: async directory => {
          record.snapshotCleanup!.quarantineDirectory = directory;
          await this.save(record);
        }
      });
      await this.save(record); return record.snapshotCleanup;
    });
  }
}
