import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { publicationClaimConflict } from './publishing-attempt-policy.js';

export type PublishingPlatform = 'xiaohongshu' | 'x';
export type PublishingChannel = 'bitbrowser' | 'yixiaoer';
export type LedgerStage = 'preparing' | 'prepared' | 'submitting' | 'unknown' | 'failed' | 'published';
export interface LedgerAttempt {
  id: string; contentKey: string; taskId: string; stateFile: string; digest: string;
  channel: PublishingChannel; profileId: string; stage: LedgerStage; updatedAt: string;
}
interface AccountLedger {
  version: 1; platform: PublishingPlatform; accountId: string; attempts: LedgerAttempt[];
  stop?: { reason: string; at: string; scope?: 'account' | 'attempt'; attemptId?: string };
  acknowledgements: { reason: string; at: string; priorDigest: string; attemptIds: string[] }[];
}
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();
// 固定到当前用户，而非源码副本或工作目录；工作台必须复用这一位置。
export const defaultPublishingLedgerDir = path.join(homedir(), '.local', 'share', 'content-workbench', 'publishing');
export function publicationContentKey(input: { platform: PublishingPlatform; accountId: string; title: string; content: string; imageHashes: string[] }) {
  const normalize = (value: string) => value.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/gu, ' ').trim();
  // 不含任务编号、目录、渠道、环境和声明字段。相同图片集合换顺序也视为重复。
  return sha(JSON.stringify({ platform: input.platform, accountId: input.accountId, title: normalize(input.title), content: normalize(input.content), images: [...input.imageHashes].sort() }));
}
export class PublishingLedger {
  constructor(readonly root = defaultPublishingLedgerDir) {}
  private key(platform: PublishingPlatform, accountId: string) {
    if (!['xiaohongshu', 'x'].includes(platform) || !/^[A-Za-z0-9_-]{1,128}$/.test(accountId)) throw new Error('发布账本账号无效');
    return sha(`${platform}:${accountId}`);
  }
  private file(platform: PublishingPlatform, accountId: string) { return path.join(this.root, `${this.key(platform, accountId)}.json`); }
  async read(platform: PublishingPlatform, accountId: string): Promise<AccountLedger> {
    let raw: string;
    try { raw = await readFile(this.file(platform, accountId), 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, platform, accountId, attempts: [], acknowledgements: [] };
      throw new Error('发布账本不可读取，已停止发布');
    }
    let data: AccountLedger;
    try { data = JSON.parse(raw); } catch { throw new Error('发布账本损坏，已停止发布'); }
    if (data?.version !== 1 || data.platform !== platform || data.accountId !== accountId || !Array.isArray(data.attempts) || !Array.isArray(data.acknowledgements)
      || data.attempts.some(a => !a || !/^[a-f0-9]{64}$/.test(a.contentKey) || !a.id || !path.isAbsolute(a.stateFile) || !['preparing','prepared','submitting','unknown','failed','published'].includes(a.stage))) throw new Error('发布账本结构或账号不符，已停止发布');
    return data;
  }
  private async save(data: AccountLedger) {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const file = this.file(data.platform, data.accountId), temp = `${file}.${randomUUID()}.tmp`;
    const handle = await open(temp, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(data, null, 2) + '\n'); await handle.sync(); } finally { await handle.close(); }
    await rename(temp, file);
    const directory = await open(this.root, 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  }
  /** 锁覆盖逻辑账号，同一账号的不同渠道、环境和记录目录都共用。 */
  async withAccount<T>(platform: PublishingPlatform, accountId: string, action: () => Promise<T>) {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const key = this.key(platform, accountId);
    const recovering = path.join(this.root, `${key}.recovery`);
    try { await stat(recovering); throw new Error('该账号正在恢复，请稍后读取状态'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const file = path.join(this.root, `${key}.lock`);
    let handle;
    try { handle = await open(file, 'wx', 0o600); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('该账号正被其他任务占用，或上次进程异常退出；请先读取账号状态并恢复'); throw error; }
    try { await handle.writeFile(JSON.stringify({ pid: process.pid })); await handle.sync(); return await action(); }
    finally { await handle.close(); await unlink(file); }
  }
  async assertAvailable(platform: PublishingPlatform, accountId: string) {
    const data = await this.read(platform, accountId);
    if (this.blocksAccount(data)) throw new Error(`该账号已暂停：${data.stop!.reason}。请人工核对后明确确认恢复`);
    const acknowledged = new Set(data.acknowledgements.flatMap(item => item.attemptIds));
    if (data.attempts.some(item => ['preparing', 'submitting'].includes(item.stage) && !acknowledged.has(item.id))) throw new Error('该账号有准备中或提交中的任务，请等待原任务结束；原进程退出时先恢复占用');
    return data;
  }
  private blocksAccount(data: AccountLedger) {
    if (!data.stop || data.stop.scope === 'attempt') return false;
    // 只识别旧版可明确归属到单篇的缺失回执；不把未分类的账号异常默认放行。
    const legacyReceipt = !data.stop.scope && data.stop.reason === '未持久保存本次创建响应的作品编号，保留未知结果，请人工核验，勿重复发布'
      && data.attempts.some(a => a.stage === 'unknown' && Date.parse(data.stop!.at) >= Date.parse(a.updatedAt) && Date.parse(data.stop!.at) - Date.parse(a.updatedAt) <= 1000);
    return !legacyReceipt;
  }
  async reserve(input: Omit<LedgerAttempt, 'id' | 'stage' | 'updatedAt'> & { platform: PublishingPlatform; accountId: string }) {
    const data = await this.assertAvailable(input.platform, input.accountId);
    const sameTask = (a: LedgerAttempt) => a.taskId === input.taskId || a.stateFile === path.resolve(input.stateFile);
    // 本地 failed 只说明准备/核验中断，不能冒充渠道的明确拒收；原篇走 retryPreparation。
    const fact = (a: LedgerAttempt) => ({ state: ({ preparing: 'claimed', prepared: 'claimed', submitting: 'submitting', unknown: 'unknown', failed: 'unknown', published: 'published' })[a.stage], snapshot: { accountId: input.accountId, accountName: input.accountId, contentHash: a.contentKey } });
    const conflict = publicationClaimConflict({ current: data.attempts.filter(sameTask).map(fact), others: data.attempts.filter(a => !sameTask(a)).map(fact), snapshot: { accountId: input.accountId, accountName: input.accountId, contentHash: input.contentKey } });
    if (conflict) throw new Error(conflict.message);
    const attempt: LedgerAttempt = { id: randomUUID(), contentKey: input.contentKey, taskId: input.taskId, stateFile: path.resolve(input.stateFile), digest: input.digest, channel: input.channel, profileId: input.profileId, stage: 'preparing', updatedAt: now() };
    data.attempts.push(attempt); await this.save(data); return attempt;
  }
  async assertOwner(input: { platform: PublishingPlatform; accountId: string; attemptId?: string; stateFile: string; digest: string; contentKey: string }) {
    const data = await this.read(input.platform, input.accountId);
    const attempt = data.attempts.find(item => item.id === input.attemptId);
    if (!attempt || attempt.stateFile !== path.resolve(input.stateFile) || attempt.digest !== input.digest || attempt.contentKey !== input.contentKey) throw new Error('发布记录未登记到统一账本或归属不符，禁止提交；旧记录需先人工核对');
    return attempt;
  }
  async update(platform: PublishingPlatform, accountId: string, id: string, stage: LedgerStage, stopReason?: string, scope: 'account' | 'attempt' = 'attempt') {
    const data = await this.read(platform, accountId);
    const attempt = data.attempts.find(item => item.id === id);
    if (!attempt) throw new Error('统一账本中没有该发布任务');
    if (attempt.stage === 'published' && stage !== 'published') throw new Error('不能覆盖已有的发布成功事实');
    attempt.stage = stage; attempt.updatedAt = now();
    if (stopReason && (scope === 'account' || !this.blocksAccount(data))) data.stop = { reason: stopReason, at: now(), scope, attemptId: id };
    await this.save(data);
  }
  /** 调用方持账号锁；没有提交尝试的身份检查也必须跨渠道停机。 */
  async pause(platform: PublishingPlatform, accountId: string, reason: string) {
    const data = await this.read(platform, accountId);
    data.stop = { reason, at: now(), scope: 'account' }; await this.save(data);
  }
  async status(platform: PublishingPlatform, accountId: string) {
    const data = await this.read(platform, accountId);
    const digest = sha(JSON.stringify(data));
    const key = this.key(platform, accountId);
    let locked = false;
    try { await stat(path.join(this.root, `${key}.lock`)); locked = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    return { ...data, digest, locked };
  }
  /** 只回收已死亡进程的锁，未决原任务转为未知，不恢复原篇发送。 */
  async recover(platform: PublishingPlatform, accountId: string) {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const key = this.key(platform, accountId), gate = path.join(this.root, `${key}.recovery`), file = path.join(this.root, `${key}.lock`);
    let handle;
    try { handle = await open(gate, 'wx', 0o600); } catch { throw new Error('已有账号恢复操作，不能同时恢复'); }
    try {
      let lock: { pid: number };
      try { lock = JSON.parse(await readFile(file, 'utf8')); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.status(platform, accountId); throw new Error('占用标记不可核对，保留现场并停止'); }
      if (!Number.isSafeInteger(lock.pid) || lock.pid < 1) throw new Error('占用进程信息无效，保留现场并停止');
      try { process.kill(lock.pid, 0); throw new Error('原发布进程仍存在，不能回收占用'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      const data = await this.read(platform, accountId);
      for (const attempt of data.attempts) if (['preparing', 'submitting'].includes(attempt.stage)) { attempt.stage = 'unknown'; attempt.updatedAt = now(); }
      if (!this.blocksAccount(data)) data.stop = { reason: '原进程异常退出，原任务结果需人工核验', at: now(), scope: 'attempt' };
      await this.save(data); await unlink(file);
      return this.status(platform, accountId);
    } finally { await handle.close(); await unlink(gate); }
  }
  async acknowledge(platform: PublishingPlatform, accountId: string, digest: string, reason: string) {
    if (!reason.trim() || reason.length > 500) throw new Error('恢复账号须记录人工核对原因');
    return this.withAccount(platform, accountId, async () => {
      const current = await this.status(platform, accountId);
      // locked 字段不参与摘要，锁的取得不改变内容确认。
      if (current.digest !== digest) throw new Error('账号状态已变化，请重新核对确认摘要');
      const data = await this.read(platform, accountId);
      data.acknowledgements.push({ reason, at: now(), priorDigest: digest, attemptIds: data.attempts.filter(a => ['preparing', 'submitting', 'unknown'].includes(a.stage)).map(a => a.id) });
      delete data.stop; await this.save(data);
      return { ...await this.status(platform, accountId), locked: false };
    });
  }
}
