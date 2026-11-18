import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, open, rename, lstat, realpath, unlink, stat } from 'node:fs/promises';
import path from 'node:path';
import { BrowserPublishingService, inspectPublishingSchedule, inspectPublishingTask, type PublishingTask, type PublishingAdapter, type PublishingRecord } from './browser-publishing.js';
import { PublishingLedger } from './publishing-ledger.js';
import type { PublishingAccountCadence } from './publishing-account-cadence.js';
import { localEndpoint } from './publishing-bitbrowser.js';
import { PublishingSafetyStop } from './publishing-safety.js';
import {PublishingBeforeClickError,submissionFailureMessage} from './publishing-submission.js';

import { FeishuPublicationMismatch, type FeishuPublicationLink, type FeishuScheduleUpdate } from './feishu-publishing-bridge.js';
import { ensurePublishAccountAuthorized, isPublishAccountAllowed, publishAuthorizationRejectionMessage } from './publishing-authorization.js';

export interface PublishingBinding {
  id: string; name: string; platform: 'xiaohongshu'; channel: 'bitbrowser' | 'yixiaoer';
  accountId: string; connectionId: string; enabled: boolean; verifiedAt?: string;
}
export interface WorkspacePublication {
  attemptStats?: PublishingAttemptStats;
  feishu?: FeishuPublicationLink;
  feishuApprovalPending?: boolean;
  feishuReviewRequired?: boolean;
  nextFeishuOutcomeCheckAt?: number;
  id: string; bindingId: string; task: PublishingTask; digest: string; scheduledAt: string;
  status: 'draft' | 'preparing' | 'prepared' | 'queued' | 'submitting' | 'unknown' | 'published' | 'failed' | 'cancelled';
  approvedDigest?: string; record?: PublishingRecord; message?: string; requiredAction?: 'login'; updatedAt: string;
}
export interface PublishingAttemptStats {
  since: string; coverage: 'complete' | 'partial';
  preparationBeforeTracking: number | null; submissionBeforeTracking: number | null;
  preparationAttempts: number; preparationFailures: number;
  submissionAttempts: number; submissionFailures: number; unconfirmedSubmissions: number;
  previousOutcome?: { status: WorkspacePublication['status']; at: string; reason?: string };
  lastFailure?: { phase: 'preparation' | 'submission'; at: string; reason?: string };
  last?: { phase: 'preparation' | 'submission' | 'preflight'; outcome: string; at: string; reason?: string };
}
export interface PublishingWorkspaceState {
  version: 1; projectId: string; projectRoot: string; revision: number;
  bindings: PublishingBinding[]; tasks: WorkspacePublication[];
}
export interface PublishingWorkspaceOptions {
  bitbrowserPublishing?: boolean;
  accountCadence?: PublishingAccountCadence;
  assertRegisteredReference?(projectId: string, sourceId: string, files: string[]): Promise<void>;
  beforeSubmit?(projectId: string, item: WorkspacePublication & { scheduleScan?: object }): Promise<boolean | FeishuScheduleUpdate>;
  feishuImages?(projectId: string, item: WorkspacePublication): Promise<{ images: string[]; release(): Promise<void> }>;
  afterOutcome?(projectId: string, item: WorkspacePublication): Promise<void>;
  projectRoot(id: string): Promise<string>;
  adapter(binding: PublishingBinding, connection?: { address: string; apiKey?: string }, existingPreparationTarget?: string): PublishingAdapter & { account(profile: string): Promise<{ id: string; name: string }>; close(): void };
  ledger?: PublishingLedger;
  now?: () => number;
}
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const feishuOutcomeWarning = '飞书状态回写未完成；请核对原任务，勿重复提交';
class PublishingWorkspaceBusy extends Error {
  constructor() { super('项目正在处理另一项发布操作，请稍后再试'); }
}
const message = (error: unknown) => error instanceof Error && !['TypeError', 'SyntaxError'].includes(error.name) ? error.message : '发布操作未完成，请核对任务和运行环境';
const manualMessage = (record: PublishingRecord) => record.status === 'published' ? '人工发布已确认。' : record.evidence?.status === 'pending' ? '人工提交，待公开核验。请稍后手动核验，不会自动打开网页或再次提交。' : `人工登记结果待核对：${record.evidence && 'reason' in record.evidence ? record.evidence.reason : '请检查已登记作品与本次内容是否一致。'}`;

/** 账号、任务与排期真相源；界面和命令行使用相同入口。启动不会自动发布。 */
export class PublishingWorkspaceService {
  readonly ledger: PublishingLedger;
  private running = new Map<string, { generation: string; feishuOnly?: boolean; taskIds?: Set<string>; scopeDigests?:Map<string,string>; timer?: ReturnType<typeof setInterval> }>();
  private flights = new Map<string, Promise<unknown>>();
  private operations = new Map<string, Promise<unknown>>();
  private connections = new Map<string, { address: string; apiKey?: string }>();
  private schedulerErrors = new Map<string, string>();
  private closed = false;
  constructor(private options: PublishingWorkspaceOptions) { this.ledger = options.ledger || new PublishingLedger(); }
  private now() { return this.options.now?.() ?? Date.now(); }
  private canPublish(channel: PublishingBinding['channel']) {
    return channel !== 'bitbrowser' || this.options.bitbrowserPublishing !== false;
  }
  private assertPublishChannel(channel: PublishingBinding['channel']) {
    if (!this.canPublish(channel)) throw new Error('比特浏览器发布已停用，请使用蚁小二。旧任务可继续查询和核验。');
  }
  private canCatchUp(projectId: string, item: WorkspacePublication) {
    return Boolean(this.options.accountCadence && this.running.get(projectId)?.feishuOnly && item.feishu && item.task.channel === 'bitbrowser');
  }
  /** Shared whitelist for 蚁小二 and 比特浏览器; fail-closed when the authorization file is missing or corrupt. */
  private async requireAutoPublishAllowed(state: PublishingWorkspaceState, binding: PublishingBinding) {
    const check = await isPublishAccountAllowed(state.projectRoot, binding.platform, binding.name);
    if (!check.allowed) throw new Error(publishAuthorizationRejectionMessage(binding.name, check.reason));
  }
  private async context(projectId: string) {
    if (!idPattern.test(projectId)) throw new Error('项目编号无效');
    const root = await realpath(await this.options.projectRoot(projectId));
    const dir = path.join(root, '.publishing');
    try { await mkdir(dir, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    return { root, dir };
  }
  private async directory(projectId: string) {
    const context = await this.context(projectId), info = await lstat(context.dir);
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(context.dir) !== context.dir) throw new Error('发布数据目录包含异常链接');
    return context;
  }
  private async load(projectId: string): Promise<PublishingWorkspaceState> {
    const { root, dir } = await this.directory(projectId), file = path.join(dir, 'workspace.json');
    try {
      if ((await lstat(file)).isSymbolicLink()) throw new Error('发布记录包含异常链接');
      const state = JSON.parse(await readFile(file, 'utf8')) as PublishingWorkspaceState;
      if (state.version !== 1 || state.projectId !== projectId || state.projectRoot !== root || !Number.isSafeInteger(state.revision) || !Array.isArray(state.bindings) || !Array.isArray(state.tasks)) throw new Error('发布记录损坏或项目归属不符');
      for (const item of state.tasks) if (item.attemptStats) {
        const stats=item.attemptStats;
        if (!['complete','partial'].includes(stats.coverage) || !Number.isFinite(Date.parse(stats.since))
          || [stats.preparationAttempts,stats.preparationFailures,stats.submissionAttempts,stats.submissionFailures,stats.unconfirmedSubmissions].some(n=>!Number.isSafeInteger(n)||n<0)
          || [stats.preparationBeforeTracking,stats.submissionBeforeTracking].some(n=>n!==null&&(!Number.isSafeInteger(n)||n<0))
          || stats.preparationFailures>stats.preparationAttempts || stats.submissionFailures+stats.unconfirmedSubmissions>stats.submissionAttempts) throw Error('发布尝试次数损坏，保留原记录并停止');
      }
      return state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, projectId, projectRoot: root, revision: 0, bindings: [], tasks: [] };
      if (error instanceof SyntaxError) throw new Error('发布记录损坏，已停止操作');
      throw error;
    }
  }
  private async save(state: PublishingWorkspaceState) {
    const { dir } = await this.directory(state.projectId), file = path.join(dir, 'workspace.json');
    const temp = `${file}.${randomUUID()}.tmp`, handle = await open(temp, 'wx', 0o600);
    state.revision++;
    try { await handle.writeFile(JSON.stringify(state, null, 2)); await handle.sync(); } finally { await handle.close(); }
    await rename(temp, file);
    const directory = await open(dir, 'r'); try { await directory.sync(); } finally { await directory.close(); }
  }
  private locked<T>(projectId: string, revision: number | undefined, action: (state: PublishingWorkspaceState) => Promise<T>): Promise<T> {
    if (this.operations.has(projectId)) return Promise.reject(new PublishingWorkspaceBusy());
    const operation = this.lockedOperation(projectId, revision, action).finally(() => this.operations.delete(projectId));
    this.operations.set(projectId, operation);
    return operation;
  }
  private async lockedOperation<T>(projectId: string, revision: number | undefined, action: (state: PublishingWorkspaceState) => Promise<T>) {
    if (this.closed) throw new Error('发布服务正在关闭');
    const { dir } = await this.directory(projectId), file = path.join(dir, 'workspace.lock');
    try { await stat(path.join(dir, 'workspace.recovery')); throw new Error('项目正在恢复占用'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    let lock;
    try { lock = await open(file, 'wx', 0o600); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('项目发布操作被占用；如进程曾退出，请先恢复项目占用'); throw error; }
    try {
      await lock.writeFile(JSON.stringify({ pid: process.pid })); await lock.sync();
      const state = await this.load(projectId);
      if (revision !== undefined && revision !== state.revision) throw new Error('发布数据已变化，请刷新后重新确认');
      return await action(state);
    } finally { await lock.close(); await unlink(file); }
  }
  private binding(state: PublishingWorkspaceState, id: string) {
    const value = state.bindings.find(item => item.id === id);
    if (!value) throw new Error('发布账号不存在');
    if (!value.enabled) throw new Error('发布账号已停用');
    return value;
  }
  private task(state: PublishingWorkspaceState, id: string) {
    const value = state.tasks.find(item => item.id === id);
    if (!value) throw new Error('发布任务不存在');
    return value;
  }
  private newAttemptStats(): PublishingAttemptStats {
    return {since:new Date(this.now()).toISOString(),coverage:'complete',preparationBeforeTracking:0,submissionBeforeTracking:0,preparationAttempts:0,preparationFailures:0,submissionAttempts:0,submissionFailures:0,unconfirmedSubmissions:0};
  }
  private async beginAttempt(item: WorkspacePublication, phase: 'preparation' | 'submission',prior?:{neverSubmitted:boolean;previousOutcome:NonNullable<PublishingAttemptStats['previousOutcome']>}) {
    if (!item.attemptStats) {
      const ledger=await this.ledger.read(item.task.platform,item.task.accountId);
      const neverSubmitted=prior?.neverSubmitted??(!ledger.attempts.some(a=>a.taskId===item.id) && !item.record?.attemptId && !item.record?.submissionReceipt && !item.record?.submissionFailure && !item.record?.submissionLog?.length);
      item.attemptStats={...this.newAttemptStats(),coverage:'partial',preparationBeforeTracking:null,submissionBeforeTracking:neverSubmitted?0:null,
        previousOutcome:prior?.previousOutcome??{status:item.status,at:item.updatedAt,...(item.message?{reason:item.message}:{})}};
    }
    const stats=item.attemptStats,key=phase==='preparation'?'preparationAttempts':'submissionAttempts';
    if(stats[key]>=Number.MAX_SAFE_INTEGER)throw Error('发布尝试次数超出可记录范围，保留原任务');
    stats[key]++;stats.last={phase,outcome:'started',at:new Date(this.now()).toISOString()};
  }
  private finishAttempt(item:WorkspacePublication,phase:'preparation'|'submission') {
    const stats=item.attemptStats!;
    const failed=item.status==='failed'||phase==='submission'&&item.status==='prepared';
    if(failed)stats[phase==='preparation'?'preparationFailures':'submissionFailures']++;
    if(phase==='submission'&&item.status==='unknown')stats.unconfirmedSubmissions++;
    stats.last={phase,outcome:failed?'failed':item.status,at:new Date(this.now()).toISOString(),...(item.message?{reason:item.message}:{})};
    if(failed)stats.lastFailure={phase,at:stats.last.at,...(item.message?{reason:item.message}:{})};
  }
  private async core(state: PublishingWorkspaceState, binding: PublishingBinding, existingPreparationTarget?: string,recordPreparationFor?:WorkspacePublication,beforeAdapterSubmit?:()=>Promise<void>,afterSubmissionProgress?:()=>void,imageFiles?:string[]) {
    const dir = path.join(state.projectRoot, '.publishing', 'attempts');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (await realpath(dir) !== dir) throw new Error('发布尝试目录包含异常链接');
    const adapter = this.options.adapter(binding, this.connections.get(state.projectId), existingPreparationTarget);
    const priorLedger=recordPreparationFor&&!recordPreparationFor.attemptStats?await this.ledger.read(binding.platform,binding.accountId):undefined;
    const prior=priorLedger&&recordPreparationFor?{neverSubmitted:!priorLedger.attempts.some(a=>a.taskId===recordPreparationFor.id)&&!recordPreparationFor.record?.attemptId&&!recordPreparationFor.record?.submissionReceipt&&!recordPreparationFor.record?.submissionFailure&&!recordPreparationFor.record?.submissionLog?.length,
      previousOutcome:{status:recordPreparationFor.status,at:recordPreparationFor.updatedAt,...(recordPreparationFor.message?{reason:recordPreparationFor.message}:{})}}:undefined;
    // 只有核心完成只读检查、真正进入适配器准备流程时才计数；保留类方法原来的 this。
    const thisService=this;
    const recordingAdapter=recordPreparationFor||beforeAdapterSubmit?new Proxy(adapter,{get(target,key){
      if(key==='submit'&&beforeAdapterSubmit)return async (...args:Parameters<PublishingAdapter['submit']>)=>{
        await beforeAdapterSubmit();
        const [task,preview,onProgress,onDiagnostic]=args;
        return target.submit(task,preview,async event=>{
          if(event.stage==='validated'||event.stage==='pointer-intent')await beforeAdapterSubmit();
          await onProgress?.(event);
          afterSubmissionProgress?.();
        },onDiagnostic);
      };
      if(key==='prepare'&&recordPreparationFor)return async (...args:Parameters<PublishingAdapter['prepare']>)=>{
        if(recordPreparationFor.feishu?.sourceId && JSON.stringify(args[1])!==JSON.stringify(recordPreparationFor.record?.imageHashes)) {
          throw new Error('原笔记图片在准备发布时已变化，请重新核对');
        }
        await thisService.beginAttempt(recordPreparationFor,'preparation',prior);await thisService.save(state);return target.prepare(...args);
      };
      const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
    }}):adapter;
    return { adapter, service: new BrowserPublishingService(dir, recordingAdapter, this.ledger, {}, imageFiles) };
  }
  private async snapshot(state: PublishingWorkspaceState, task: PublishingTask, feishu?: FeishuPublicationLink) {
    if (feishu?.sourceId) {
      const check = this.options.assertRegisteredReference;
      if (!check) throw new Error('无法核对已登记的原笔记目录');
      await check(state.projectId, feishu.sourceId, task.images);
      const inspection = await inspectPublishingTask(task);
      await check(state.projectId, feishu.sourceId, task.images);
      return inspection;
    }
    const inspection = await inspectPublishingTask(task);
    for (const image of inspection.images) {
      const actual = await realpath(image.path), relative = path.relative(state.projectRoot, actual);
      if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) throw new Error('发布图片须位于当前项目内，外部素材请先导入项目');
    }
    return inspection;
  }
  async view(projectId: string) {
    const state = await this.load(projectId);
    const connection = this.connections.get(projectId);
    return { ...state, connection: { address: connection?.address || 'http://127.0.0.1:54345', apiKeyConfigured: Boolean(connection?.apiKey), sessionOnly: true as const }, schedulerRunning: this.running.has(projectId), schedulerError: this.schedulerErrors.get(projectId), accountStates: await Promise.all(state.bindings.map(async binding => ({ bindingId: binding.id, ...await this.ledger.status(binding.platform, binding.accountId) }))) };
  }
  /** 按原任务汇总；扫描不计次数，旧数据缺失不按零补齐。 */
  async publicationSummary(projectId:string) {
    const state=await this.view(projectId);
    const availability=await Promise.all(state.bindings.map(async b=>{
      if (!this.canPublish(b.channel)) return { bindingId: b.id, name: b.name, available: false, reason: '比特浏览器发布已停用' };
      try{await this.ledger.assertAvailable(b.platform,b.accountId);return {bindingId:b.id,name:b.name,available:b.enabled,reason:b.enabled?undefined:'账号绑定已停用'};}
      catch(error){return {bindingId:b.id,name:b.name,available:false,reason:message(error)};}
    }));
    return {projectId:state.projectId,revision:state.revision,schedulerRunning:state.schedulerRunning,noteCount:state.tasks.length,accounts:availability,
      tasks:state.tasks.map(item=>{
        const stats=item.attemptStats,account=availability.find(a=>a.bindingId===item.bindingId)!;
        const facts=state.accountStates.find(a=>a.bindingId===item.bindingId)?.attempts??[];
        const neverSubmitted=!facts.some(a=>a.taskId===item.id)&&!item.record?.attemptId&&!item.record?.submissionReceipt&&!item.record?.submissionFailure&&!item.record?.submissionLog?.length;
        const historicalBlock=item.status==='failed'&&neverSubmitted&&item.message?.includes('该账号已暂停')&&(account.available||/未持久保存本次创建响应的作品编号|旧任务/.test(item.message));
        const currentFailure=item.status==='failed'||item.status==='unknown'?item.message??(item.record?.evidence&&'reason' in item.record.evidence?item.record.evidence.reason:undefined):undefined;
        const total=(before:number|null,recorded:number)=>before===null?null:before+recorded;
        return {id:item.id,title:item.task.title,account:account.name,scheduledAt:item.scheduledAt,digest:item.digest,status:item.status,updatedAt:item.updatedAt,
          description:historicalBlock?'被历史任务误拦截，尚未发送':undefined,
          lastFailureReason:historicalBlock?'当时被另一篇历史任务的防重状态误拦截，本篇尚未发送'+(account.available?'；当前账号检查已通过':'；当前账号状态另见本次检查'):currentFailure??stats?.lastFailure?.reason??stats?.previousOutcome?.reason,
          historicalFailureDetail:historicalBlock?item.message:undefined,
          lastFailureAt:currentFailure?item.updatedAt:stats?.lastFailure?.at??stats?.previousOutcome?.at??item.updatedAt,
          feishuWritebackWarning:item.message?.includes('飞书状态回写未完成')?'飞书状态回写未完成，原本地结果保留':undefined,
          reasonIsHistorical:!!historicalBlock||item.status!=='failed'&&item.status!=='unknown',currentAccountAvailable:account.available,currentAccountReason:account.reason,requiredAction:item.requiredAction,
          attemptCounts:{preparation:stats?total(stats.preparationBeforeTracking,stats.preparationAttempts):null,
            submission:stats?total(stats.submissionBeforeTracking,stats.submissionAttempts):neverSubmitted?0:null,
            preparationFailures:stats?.coverage==='complete'?stats.preparationFailures:null,
            submissionFailures:stats?stats.submissionBeforeTracking===0?stats.submissionFailures:null:neverSubmitted?0:null,
            recordedPreparationFailures:stats?.preparationFailures??0,recordedSubmissionFailures:stats?.submissionFailures??0,unconfirmedSubmissions:stats?.unconfirmedSubmissions??0,
            recordedPreparation:stats?.preparationAttempts??0,recordedSubmission:stats?.submissionAttempts??0,
            coverage:stats?.coverage??'unrecorded',since:stats?.since??null,last:stats?.last,previousOutcome:stats?.previousOutcome}};
      })};
  }
  /** Host-only connection for read-only feedback; credentials never enter the HTTP view. */
  async feedbackBinding(projectId:string,accountId:string) {
    if(!/^[a-f0-9]{24}$/.test(accountId))throw Error('小红书账号编号无效');
    const state=await this.load(projectId),bindings=state.bindings.filter(b=>b.enabled&&b.platform==='xiaohongshu'&&b.channel==='bitbrowser'&&b.accountId===accountId);
    if(bindings.length!==1)throw Error('该账号没有可用的既有比特取数绑定，请在「数据更新」中选择蚁小二');
    const binding=bindings[0]!,connection=this.connections.get(projectId);
    const address=connection?.address||'http://127.0.0.1:54345';localEndpoint(address,'http:');
    return {profileId:binding.connectionId,bindingKey:sha(JSON.stringify([projectId,accountId,binding.id,binding.connectionId,address])),connection:{address,apiKey:connection?.apiKey}};
  }
  async media(projectId: string, taskId: string, index: number) {
    const state = await this.load(projectId), item = this.task(state, taskId), file = item.task.images[index];
    if (!Number.isSafeInteger(index) || index < 0 || !file) throw new Error('图片编号无效');
    const actual = await realpath(file), relative = path.relative(state.projectRoot, actual);
    if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) throw new Error('图片不属于当前项目');
    const info = await stat(actual);
    if (!info.isFile() || info.size > 50 * 1024 * 1024) throw new Error('图片大小无效');
    const bytes = await readFile(actual);
    if (bytes.length > 50 * 1024 * 1024 || createHash('sha256').update(bytes).digest('hex') !== item.record?.imageHashes[index]) throw new Error('图片已变化，不能作为当前任务预览');
    return { bytes, contentType: path.extname(actual).toLowerCase() === '.png' ? 'image/png' : path.extname(actual).toLowerCase() === '.webp' ? 'image/webp' : 'image/jpeg' };
  }
  async setConnection(projectId: string, revision: number, input: { address: string; apiKey: string | null }) {
    return this.locked(projectId, revision, async state => {
      const address = localEndpoint(input.address, 'http:').toString();
      if (input.apiKey !== null && (typeof input.apiKey !== 'string' || input.apiKey.length > 2000 || /[\r\n]/.test(input.apiKey))) throw new Error('比特接口密钥格式无效');
      for (const binding of state.bindings) if (binding.channel === 'bitbrowser') delete binding.verifiedAt;
      await this.save(state);
      this.connections.set(projectId, { address, apiKey: input.apiKey || undefined });
      return this.view(projectId);
    });
  }
  async addBinding(projectId: string, revision: number, input: { name: string; channel: PublishingBinding['channel']; accountId: string; connectionId: string }) {
    return this.locked(projectId, revision, async state => {
      if (!input || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 100 || !['bitbrowser', 'yixiaoer'].includes(input.channel) || !idPattern.test(input.accountId) || !idPattern.test(input.connectionId)) throw new Error('请填写账号名称、平台账号编号和渠道环境编号');
      this.assertPublishChannel(input.channel);
      if (state.bindings.some(item => item.channel === input.channel && (item.accountId === input.accountId || item.connectionId === input.connectionId))) throw new Error('该账号或渠道环境已登记，请使用原绑定');
      const name = input.name.trim();
      state.bindings.push({ id: randomUUID(), name, platform: 'xiaohongshu', channel: input.channel, accountId: input.accountId, connectionId: input.connectionId, enabled: true });
      // 登记发布账号时自动加入共用白名单；移除仍由人工确认。
      await ensurePublishAccountAuthorized(state.projectRoot, 'xiaohongshu', name);
      await this.save(state); return this.view(projectId);
    });
  }
  async verifyBinding(projectId: string, revision: number, bindingId: string) {
    return this.locked(projectId, revision, async state => {
      const binding = this.binding(state, bindingId), adapter = this.options.adapter(binding, this.connections.get(state.projectId));
      delete binding.verifiedAt;
      try {
        return await this.ledger.withAccount(binding.platform, binding.accountId, async () => {
          try {
            const observed = await adapter.account(binding.connectionId);
            if (observed.id !== binding.accountId) throw new PublishingSafetyStop('identity');
            binding.verifiedAt = new Date(this.now()).toISOString();
            await this.save(state); return this.view(projectId);
          } catch (error) {
            await this.ledger.pause(binding.platform, binding.accountId, error instanceof PublishingSafetyStop ? error.message : '账号核对未完成，需人工检查登录状态');
            throw error;
          }
        });
      } catch (error) { await this.save(state); throw error; } finally { adapter.close(); }
    });
  }
  async setBindingEnabled(projectId: string, revision: number, bindingId: string, enabled: boolean) {
    return this.locked(projectId, revision, async state => {
      const binding = state.bindings.find(item => item.id === bindingId);
      if (!binding || typeof enabled !== 'boolean') throw new Error('账号状态无效');
      binding.enabled = enabled; if (!enabled) delete binding.verifiedAt;
      await this.save(state); return this.view(projectId);
    });
  }
  async createTask(projectId: string, revision: number, input: { bindingId: string; title: string; content: string; images: string[]; scheduledAt: string; review: PublishingTask['review'] }) {
    return this.createTaskEntry(projectId,revision,input);
  }
  async importFeishuTask(projectId: string, input: Parameters<PublishingWorkspaceService['createTask']>[2], link: FeishuPublicationLink, referenceHashes?: string[]): Promise<string> {
    const state=await this.createTaskEntry(projectId,undefined,input,link,referenceHashes);
    const item=state.tasks.find(item=>item.feishu?.recordId===link.recordId);
    if(!item)throw Error('飞书关联任务未保存');
    return item.id;
  }
  private async createTaskEntry(projectId: string, revision: number | undefined, input: Parameters<PublishingWorkspaceService['createTask']>[2], feishu?: FeishuPublicationLink, referenceHashes?: string[]) {
    return this.locked(projectId, revision, async state => {
      const binding = this.binding(state, input.bindingId), id = randomUUID();
      this.assertPublishChannel(binding.channel);
      if (typeof input.scheduledAt !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(input.scheduledAt) || !Number.isFinite(Date.parse(input.scheduledAt))) throw new Error('排期须包含明确时区');
      const task: PublishingTask = { schemaVersion: 1, taskId: id, platform: binding.platform, channel: binding.channel, accountId: binding.accountId, profileId: binding.connectionId, title: input.title, content: input.content, images: input.images, review: input.review };
      if(feishu) {
        if(binding.channel!=='bitbrowser'||binding.id!==feishu.bindingId||!/^rec[A-Za-z0-9_-]+$/.test(feishu.recordId)||!/^[a-f0-9]{64}$/.test(feishu.expected)||!/^[a-f0-9]{64}$/.test(feishu.fingerprint))throw Error('飞书关联身份无效');
      }
      const inspected = await this.snapshot(state, task, feishu);
      const imageHashes = inspected.images.map(image => image.sha256);
      if (feishu?.sourceId && JSON.stringify(referenceHashes) !== JSON.stringify(imageHashes)) throw new Error('原笔记图片在建档后已变化，请重新核对');
      if(feishu) {
        const previous=state.tasks.find(item=>item.feishu?.recordId===feishu.recordId);
        if(previous) {
          if(JSON.stringify(previous.feishu)!==JSON.stringify(feishu)||previous.bindingId!==binding.id||previous.task.title!==input.title||previous.task.content!==input.content||Date.parse(previous.scheduledAt)!==Date.parse(input.scheduledAt)||JSON.stringify(previous.record?.imageHashes)!==JSON.stringify(imageHashes))throw Error('既有飞书任务内容已变化，未覆盖');
          return this.view(projectId);
        }
      }
      if (inspected.reviewReport.issues.length) throw new Error(inspected.reviewReport.issues.join('；'));
      // 内容指纹不含随机任务编号，列表和全局账本采用相同定义。
      const { publicationContentKey } = await import('./publishing-ledger.js');
      for (const existing of state.tasks.filter(item => item.status !== 'cancelled')) {
        if (existing.record && publicationContentKey({ ...existing.task, imageHashes: existing.record.imageHashes }) === inspected.contentKey) throw new Error('相同内容已在任务列表中');
      }
      const record: PublishingRecord = { schemaVersion: 1, task: inspected.task, digest: inspected.digest, imageHashes, status: 'preparing', updatedAt: new Date(this.now()).toISOString() };
      state.tasks.push({ ...(feishu ? {feishu: structuredClone(feishu)} : {}), id, bindingId: binding.id, task: inspected.task, digest: inspected.digest, scheduledAt: new Date(input.scheduledAt).toISOString(), status: 'draft', record, updatedAt: record.updatedAt,attemptStats:this.newAttemptStats() });
      await this.save(state); return this.view(projectId);
    });
  }
  async prepare(projectId: string, revision: number, taskId: string, feishuApprovalPending=false) {
    return this.locked(projectId, revision, async state => {
      const item = this.task(state, taskId), binding = this.binding(state, item.bindingId);
      this.assertPublishChannel(item.task.channel);
      if (item.status !== 'draft') throw new Error('该任务已开始准备，请核对原记录，不重复上传');
      const snapshot = await this.snapshot(state, item.task, item.feishu);
      if (snapshot.digest !== item.digest) throw new Error('素材已变化，请取消任务后重新建立');
      const beforeAttempts=item.attemptStats?.preparationAttempts??0;
      const { adapter, service } = await this.core(state, binding,undefined,item);
      if(feishuApprovalPending){if(!item.feishu || item.feishuReviewRequired)throw Error('飞书任务需先核对');item.feishuApprovalPending=true;}
      item.status = 'preparing'; await this.save(state);
      try { item.record = await service.prepare(item.task); item.status = 'prepared'; }
      catch (error) { item.status = 'failed'; this.preparationFailure(item, error); }
      finally { adapter.close(); }
      if((item.attemptStats?.preparationAttempts??0)>beforeAttempts)this.finishAttempt(item,'preparation');
      else if(item.status==='failed'&&item.attemptStats)item.attemptStats.last={phase:'preflight',outcome:'blocked',at:new Date(this.now()).toISOString(),reason:item.message};
      item.updatedAt = new Date(this.now()).toISOString(); await this.save(state);
      if (item.status === 'failed') await this.syncFeishuOutcome(projectId,state,item);
      return this.view(projectId);
    });
  }
  private async scheduleRecord(state:PublishingWorkspaceState,item:WorkspacePublication) {
    const digest = item.feishu && this.options.feishuImages
      ? sha(JSON.stringify({ task: item.task, imageHashes: item.record?.imageHashes }))
      : (await this.snapshot(state,item.task,item.feishu)).digest;
    if (digest !== item.digest) throw new Error('原任务素材已变化，请保留原记录');
    return inspectPublishingSchedule(path.join(state.projectRoot,'.publishing','attempts'),item.task,item.digest,this.ledger,item.record);
  }
  async approve(projectId: string, revision: number, taskId: string, digest: string, feishuScan?: { generation: string; change?: FeishuScheduleUpdate }) {
    return this.locked(projectId, revision, async state => {
      const item = this.task(state, taskId);
      this.assertPublishChannel(item.task.channel);
      const binding = this.binding(state, item.bindingId);
      if (digest !== item.digest || !(feishuScan ? item.feishu && item.task.channel === 'bitbrowser' && ['draft', 'queued'].includes(item.status)
        : ['draft', 'failed', 'prepared'].includes(item.status))) throw new Error('任务或预览已变化，请重新检查');
      try { await this.requireAutoPublishAllowed(state, binding); }
      catch (error) {
        if (!feishuScan) throw error;
        const reason = message(error);
        if (item.message === reason && item.status === 'draft') return this.view(projectId);
        item.status = item.status === 'queued' ? 'draft' : item.status;
        delete item.approvedDigest;
        item.message = reason;
        await this.save(state);
        return this.view(projectId);
      }
      if (item.task.channel === 'bitbrowser') {
        try { await this.scheduleRecord(state, item); }
        catch (error) {
          if (!feishuScan) throw error;
          const reason = message(error);
          if (item.feishuReviewRequired && item.message === reason) return this.view(projectId);
          item.feishuReviewRequired = true;
          delete item.approvedDigest;
          item.message = reason;
          await this.save(state);
          return this.view(projectId);
        }
      }
      else if (item.status !== 'prepared' || item.record?.digest !== digest) throw new Error('任务或预览已变化，请重新检查');
      if (feishuScan) {
        if (this.running.get(projectId)?.generation !== feishuScan.generation) return this.view(projectId);
        if (feishuScan.change) {
          if (!this.canCatchUp(projectId, item) && Date.parse(feishuScan.change.scheduledAt) <= this.now()) return this.view(projectId);
          item.scheduledAt = feishuScan.change.scheduledAt;
          item.feishu!.expected = feishuScan.change.expected;
        }
        delete item.feishuReviewRequired;
        delete item.message;
      }
      item.approvedDigest = sha(JSON.stringify({ digest, scheduledAt: item.scheduledAt })); item.status = 'queued'; delete item.feishuApprovalPending;
      await this.save(state); return this.view(projectId);
    });
  }
  async retryPreparation(projectId: string, revision: number, taskId: string, digest: string, target?: string) {
    return this.locked(projectId, revision, async state => {
      const item = this.task(state, taskId), binding = this.binding(state, item.bindingId);
      this.assertPublishChannel(item.task.channel);
      if (item.record?.manualPublication) throw new Error('人工提交记录只能核验，不能重新准备或自动发布');
      if (item.status !== 'failed' || digest !== item.digest) throw new Error('仅准备失败的原任务可重新准备');
      if (target !== undefined && (typeof target !== 'string' || !/^[A-Fa-f0-9]{32}$/.test(target) || binding.channel !== 'bitbrowser' || item.task.channel !== 'bitbrowser')) throw new Error('原准备页编号无效，且仅限比特任务恢复');
      const beforeAttempts=item.attemptStats?.preparationAttempts??0;
      const { adapter, service } = await this.core(state, binding, target,item);
      try {
        let original: PublishingRecord | undefined;
        try { original = await service.read(item.id); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        if (item.feishu?.sourceId && (await this.snapshot(state,item.task,item.feishu)).digest !== digest) throw new Error('原任务素材已变化，请保留原记录');
        if (!original) {
          const record = item.record;
          if (record && (record.status !== 'preparing' || record.attemptId || record.preview || record.submissionReceipt || record.submissionLog?.length || record.evidence || record.manualPublication || record.digest !== digest)) throw new Error('原发布记录缺失，保留现场，不能重新上传');
          if (!item.feishu?.sourceId && (await this.snapshot(state, item.task)).digest !== digest) throw new Error('原任务素材已变化，请保留原记录');
          // reserve 前被拦的原任务尚无尝试；仍用原编号，并由统一账本原子检查历史。
          item.record = await service.prepare(item.task);
        } else item.record = await service.retryPreparation(item.id, digest);
        item.status = 'prepared'; item.message = item.feishu ? '原任务已准备完成。飞书已记为「发布失败」时，将原记录改回「待发布」，再按当前内容与排期继续。' : undefined; delete item.requiredAction;
      }
      catch (error) { this.preparationFailure(item, error); }
      finally { adapter.close(); }
      if((item.attemptStats?.preparationAttempts??0)>beforeAttempts)this.finishAttempt(item,'preparation');
      else if(item.status==='failed'&&item.attemptStats)item.attemptStats.last={phase:'preflight',outcome:'blocked',at:new Date(this.now()).toISOString(),reason:item.message};
      item.updatedAt = new Date(this.now()).toISOString();
      await this.save(state); if (item.status === 'failed') await this.syncFeishuOutcome(projectId,state,item);
      return this.view(projectId);
    });
  }
  async cancel(projectId: string, revision: number, taskId: string) {
    return this.locked(projectId, revision, async state => {
      const item = this.task(state, taskId);
      if (!['draft', 'prepared', 'queued'].includes(item.status)) throw new Error('任务已开始执行或结果未明，不能取消事实记录');
      item.status = 'cancelled'; delete item.approvedDigest; await this.save(state); return this.view(projectId);
    });
  }
  async reschedule(projectId: string, revision: number, taskId: string, scheduledAt: string) {
    return this.locked(projectId, revision, async state => {
      const item = this.task(state, taskId);
      this.assertPublishChannel(item.task.channel);
      if (!['draft', 'prepared', 'queued'].includes(item.status) || !/(Z|[+-]\d\d:\d\d)$/.test(scheduledAt) || !Number.isFinite(Date.parse(scheduledAt))) throw new Error('当前状态或排期无效，提交后的任务不能改排期');
      item.scheduledAt = new Date(scheduledAt).toISOString(); delete item.approvedDigest; delete item.feishuApprovalPending; delete item.feishuReviewRequired;
      if (item.status === 'queued') item.status = 'prepared';
      item.updatedAt = new Date(this.now()).toISOString(); await this.save(state); return this.view(projectId);
    });
  }
  async run(projectId: string, revision: number | undefined, taskId: string, generation?: string) {
    return this.locked(projectId, revision, async state => {
      const item = this.task(state, taskId), binding = this.binding(state, item.bindingId);
      this.assertPublishChannel(item.task.channel);
      if (item.record?.manualPublication) throw new Error('人工提交记录只能核验，不能自动发布');
      if (generation && this.running.get(projectId)?.generation !== generation) return this.view(projectId);
      const scope=generation?this.running.get(projectId)?.scopeDigests:undefined;
      if(scope&&scope.get(item.id)!==this.scopeDigest(item)){
        const reason='本篇内容、排期或授权已变化，不在本次启动范围内，未发送';
        if(item.message!==reason){item.message=reason;await this.save(state);}return this.view(projectId);
      }
      if (item.status !== 'queued' || item.approvedDigest !== sha(JSON.stringify({ digest: item.digest, scheduledAt: item.scheduledAt }))) throw new Error('任务尚未获得当前内容与排期的明确发布授权');
      const due = Date.parse(item.scheduledAt);
      if (due > this.now()) throw new Error('尚未到排期时间');
      if (generation && !this.canCatchUp(projectId, item) && this.now() - due > 15 * 60_000) { item.status = 'prepared'; delete item.approvedDigest; item.message = '已错过排期超过 15 分钟，需人工重新确认后执行'; await this.save(state); return this.view(projectId); }
      try { await this.requireAutoPublishAllowed(state, binding); }
      catch (error) {
        item.status = 'draft'; delete item.approvedDigest; item.message = message(error);
        await this.save(state); return this.view(projectId);
      }
      if(item.feishu) {
        if(!this.options.beforeSubmit)throw Error('飞书发布核对入口不可用');
        if(await this.options.beforeSubmit(projectId,structuredClone(item)) !== true) {
          const pending='飞书尚未确认待发布，本轮未发送';
          if(item.message!==pending){item.message=pending;await this.save(state);}
          return this.view(projectId);
        }
      }
      try { await this.ledger.assertAvailable(binding.platform, binding.accountId); }
      catch (error) {
        item.status = 'failed'; delete item.approvedDigest; item.message = message(error);
        item.updatedAt = new Date(this.now()).toISOString(); await this.save(state);
        await this.syncFeishuOutcome(projectId,state,item); return this.view(projectId);
      }
      const lazy = item.task.channel === 'bitbrowser';
      let original: PublishingRecord | undefined;
      if(lazy) {
        try { original=await this.scheduleRecord(state,item); }
        catch(error) {
          item.status='failed';delete item.approvedDigest;item.message=message(error);
          await this.save(state);await this.syncFeishuOutcome(projectId,state,item);return this.view(projectId);
        }
      }
      const active=()=>!generation||this.running.get(projectId)?.generation===generation;
      let media: Awaited<ReturnType<NonNullable<PublishingWorkspaceOptions['feishuImages']>>> | undefined;
      if (lazy && item.feishu && this.options.feishuImages) {
        try {
          media = await this.options.feishuImages(projectId, item);
          if ((await inspectPublishingTask(item.task, media.images)).digest !== item.digest) throw new Error('飞书附件与原任务不一致');
        } catch (error) {
          await media?.release();
          item.message = message(error); await this.save(state);
          return this.view(projectId);
        }
      }
      const beforeAdapterSubmit=lazy?async()=>{
        if(!active())throw new PublishingBeforeClickError();
        if(item.feishu?.sourceId && !media) {
          try {
            if ((await this.snapshot(state,item.task,item.feishu)).digest!==item.digest) throw new Error('原笔记图片已变化');
          } catch { throw new PublishingBeforeClickError('source-changed'); }
        }
        if(item.feishu && await this.options.beforeSubmit?.(projectId,structuredClone(item)) !== true)throw new PublishingBeforeClickError();
        if(!active())throw new PublishingBeforeClickError();
      }:undefined;
      const { adapter, service } = await this.core(state,binding,undefined,lazy?item:undefined,beforeAdapterSubmit,()=>{if(!active())throw new PublishingBeforeClickError();},media?.images).catch(async error => {
        await media?.release();
        throw error;
      });
      let durable=false;
      try {
        if(!active()){durable=true;return this.view(projectId);}
        if(lazy) {
          const beforeAttempts=item.attemptStats?.preparationAttempts??0;
          item.status='preparing';await this.save(state);
          try {
            item.record=original?await service.retryPreparation(item.id,item.digest):await service.prepare(item.task);
            item.status='prepared';delete item.message;delete item.requiredAction;
          } catch(error) {
            item.status='failed';delete item.approvedDigest;this.preparationFailure(item,error);
            try{item.record=await service.read(item.id);}catch(readError){if((readError as NodeJS.ErrnoException).code!=='ENOENT')throw readError;}
          }
          if((item.attemptStats?.preparationAttempts??0)>beforeAttempts)this.finishAttempt(item,'preparation');
          item.updatedAt=new Date(this.now()).toISOString();await this.save(state);durable=true;
          if(item.status==='failed'){await this.syncFeishuOutcome(projectId,state,item);durable=true;return this.view(projectId);}
          // 停止、飞书撤回发生在上传期间时，保留原排期数据并释放本篇页面。
          const allowed=active()&&(!item.feishu || await this.options.beforeSubmit?.(projectId,structuredClone(item)) === true);
          if(!active()||!allowed){item.status='queued';item.message='本轮已停止或飞书尚未确认待发布，本篇未发送';await this.save(state);durable=true;return this.view(projectId);}
        }
        if(!active()){durable=true;return this.view(projectId);}
        durable=false;await this.beginAttempt(item,'submission');item.status='submitting';await this.save(state);
        if(!active()){
          item.attemptStats!.submissionAttempts--;item.attemptStats!.last={phase:'preflight',outcome:'cancelled',at:new Date(this.now()).toISOString()};
          item.status='queued';await this.save(state);durable=true;return this.view(projectId);
        }
        try {
          item.record=await service.submit(item.id,item.digest);item.status=item.record.status as WorkspacePublication['status'];
          item.message=item.record.evidence?.status==='pending'&&item.record.evidence.source==='xiaohongshu-create-response'?'平台已受理，公开结果尚未核验。系统不会重复提交本篇，其他笔记继续按排期执行。':item.record.submissionFailure?submissionFailureMessage(item.record.submissionFailure.code):undefined;
          if(item.record.creatorVerification)item.message=undefined;
          if(item.status==='prepared')delete item.approvedDigest;
        } catch(error) {
          item.status='unknown';item.message=message(error);
          const current=await service.read(item.id);item.record=current;
          if(current.status==='prepared'&&current.submissionFailure?.noPointerInput===true&&!current.submissionReceipt){item.status='prepared';delete item.approvedDigest;item.message=submissionFailureMessage(current.submissionFailure.code);}
        }
        if(item.status==='prepared'&&item.record?.submissionFailure?.code==='safety-login'&&item.record.submissionFailure.noPointerInput&&!item.record.submissionReceipt){
          item.requiredAction='login';item.message='小红书页面当前要求登录，本篇尚未发出。请登录后重新确认原任务。'+(item.feishu?'飞书已记为「发布失败」时，将原记录改回「待发布」。':'');
        }else delete item.requiredAction;
        this.finishAttempt(item,'submission');item.updatedAt=new Date(this.now()).toISOString();
        if (item.feishu && item.task.channel === 'bitbrowser' && item.record?.evidence?.status === 'pending'
          && item.record.evidence.source === 'xiaohongshu-create-response' && item.record.submissionLog?.some(entry => entry.stage === 'pointer-intent')) {
          item.nextFeishuOutcomeCheckAt = this.now() + 5 * 60_000;
        }
        await this.save(state);await this.syncFeishuOutcome(projectId,state,item);durable=true;
      } finally {
        try {
          // 先保存事实，再关闭本次拥有的页面和环境；关闭失败不改变发布结果。
          if(lazy&&durable&&adapter.release) {
            try{await adapter.release(item.task,item.record?.preview);}
            catch(error){item.message=[item.message,'本次发布窗口未确认关闭：'+message(error)].filter(Boolean).join('；');await this.save(state);}
          }
        } finally {
          try { adapter.close(); } finally {
            try { await media?.release(); }
            catch (error) {
              item.message = [item.message, '本次飞书下载副本清理失败：' + message(error)].filter(Boolean).join('；');
              await this.save(state);
            }
          }
        }
      }
      return this.view(projectId);
    });
  }
  private preparationFailure(item:WorkspacePublication,error:unknown) {
    if (error instanceof PublishingSafetyStop && error.code === 'login') {
      item.requiredAction = 'login'; item.message = '小红书页面当前要求登录，本篇尚未发出。请登录后重新准备原任务。' + (item.feishu ? '飞书已记为「发布失败」时，将原记录改回「待发布」。' : '');
    } else { delete item.requiredAction; item.message = message(error); }
  }
  private async syncFeishuOutcome(projectId:string,state:PublishingWorkspaceState,item:WorkspacePublication) {
    if(!item.feishu)return;
    try {
      if(!this.options.afterOutcome)throw Error('飞书回写入口不可用');
      await this.options.afterOutcome(projectId,structuredClone(item));
      if (item.status === 'published' && item.nextFeishuOutcomeCheckAt !== undefined) {
        delete item.nextFeishuOutcomeCheckAt;
        if (item.message === feishuOutcomeWarning) delete item.message;
        await this.save(state);
      }
    } catch {
      if (!item.message?.includes(feishuOutcomeWarning)) item.message=[item.message,feishuOutcomeWarning].filter(Boolean).join('；');
      await this.save(state);
    }
  }
  async verify(projectId: string, revision: number | undefined, taskId: string, generation?: string) {
    return this.locked(projectId, revision, async state => {
      const item = this.task(state, taskId);
      if (generation) {
        if (this.running.get(projectId)?.generation !== generation || !this.feishuOutcomeDue(state, item)) return this.view(projectId);
        item.nextFeishuOutcomeCheckAt = this.now() + 30 * 60_000;
        await this.save(state);
        if (item.status === 'published') {
          await this.syncFeishuOutcome(projectId, state, item);
          return this.view(projectId);
        }
      }
      const binding = this.binding(state, item.bindingId);
      if (!['submitting', 'unknown', 'published'].includes(item.status)) throw new Error('该任务没有待核验的提交');
      const { adapter, service } = await this.core(state, binding);
      const checkCreator = item.record?.evidence?.status === 'pending' && item.record.evidence.source === 'xiaohongshu-create-response';
      try {
        item.record = await service.verify(item.id);
        item.status = item.record.status as WorkspacePublication['status'];
        item.message = item.record.manualPublication ? manualMessage(item.record)
          : item.record.evidence?.status === 'pending' && item.record.evidence.source === 'xiaohongshu-create-response'
            ? item.nextFeishuOutcomeCheckAt !== undefined ? '平台已受理，等待创作者中心确认已发布。' : '平台已受理，可手动核验原作品。'
            : undefined;
      } finally {
        try {
          if (checkCreator) await adapter.release?.(item.task);
        } catch (error) {
          item.message = [item.message, '核验窗口未确认关闭：' + message(error)].filter(Boolean).join('；');
        } finally { adapter.close(); }
      }
      await this.save(state); await this.syncFeishuOutcome(projectId,state,item); return this.view(projectId);
    });
  }
  private feishuOutcomeDue(state: PublishingWorkspaceState, item: WorkspacePublication) {
    const now = this.now();
    return item.nextFeishuOutcomeCheckAt !== undefined && item.nextFeishuOutcomeCheckAt <= now
      && now - Date.parse(item.updatedAt) <= 24 * 60 * 60_000
      && Boolean(item.feishu) && item.task.channel === 'bitbrowser'
      && (item.status === 'published' || item.status === 'submitting' && state.bindings.some(binding => binding.id === item.bindingId && binding.enabled));
  }
  async registerManual(projectId: string, revision: number, taskId: string, digest: string, input: { reference: string; confirmed: true }) {
    return this.locked(projectId, revision, async state => {
      const item = this.task(state, taskId), binding = this.binding(state, item.bindingId);
      if (binding.channel !== 'bitbrowser' || item.task.channel !== 'bitbrowser' || !['prepared', 'unknown', 'submitting'].includes(item.status) || !item.record?.preview || item.digest !== digest || item.record.digest !== digest) throw new Error('仅当前已准备或待核验的比特任务可登记人工提交，请重新核对任务');
      if (!input || typeof input.reference !== 'string' || input.confirmed !== true) throw new Error('请明确确认已在平台核对并由本人手动提交');
      const { adapter, service } = await this.core(state, binding);
      try {
        item.record = await service.registerManualPublication(item.id, digest, input);
        item.status = item.record.status as WorkspacePublication['status'];
        item.message = manualMessage(item.record);
        delete item.approvedDigest;
      } finally { adapter.close(); }
      item.updatedAt = new Date(this.now()).toISOString(); await this.save(state); return this.view(projectId);
    });
  }
  async previewSnapshotCleanup(projectId: string, revision: number, taskId: string) {
    return this.locked(projectId, revision, async state => {
      const item = this.task(state, taskId), binding = state.bindings.find(value => value.id === item.bindingId);
      if (!binding || item.status !== 'published' || item.record?.status !== 'published' || item.record.digest !== item.digest || !item.record.preview?.uploadSnapshot || item.record.snapshotCleanup) throw new Error('仅已确认发布且尚未清理的上传副本可以预览清理计划');
      const { adapter, service } = await this.core(state, binding);
      try {
        const plan = await service.previewSnapshotCleanup(item.id);
        if (plan.taskId !== item.id || plan.taskDigest !== item.digest) throw new Error('任务或上传副本已变化，请重新核对');
        return plan;
      } finally { adapter.close(); }
    });
  }
  async cleanupSnapshot(projectId: string, revision: number, taskId: string, planDigest: string) {
    return this.locked(projectId, revision, async state => {
      const item = this.task(state, taskId), binding = state.bindings.find(value => value.id === item.bindingId);
      if (!binding || item.status !== 'published' || item.record?.status !== 'published' || item.record.digest !== item.digest || !item.record.preview?.uploadSnapshot || item.record.snapshotCleanup) throw new Error('当前上传副本不可清理，已有清理回执或结果未明时不再重试');
      if (typeof planDigest !== 'string' || !/^[a-f0-9]{64}$/.test(planDigest)) throw new Error('请先预览并明确确认当前清理计划');
      const { adapter, service } = await this.core(state, binding);
      try {
        const receipt = await service.cleanupSnapshot(item.id, planDigest);
        item.record.snapshotCleanup = receipt;
        item.message = receipt.status === 'trashed' ? '已将本次上传副本移入废纸篓，原素材保留。' : '上传副本清理结果未明，请保留现场，不再重试；原素材不在本次清理范围内。';
      } finally { adapter.close(); }
      item.updatedAt = new Date(this.now()).toISOString(); await this.save(state); return this.view(projectId);
    });
  }
  async recoverProject(projectId: string) {
    if (this.flights.has(projectId)) throw new Error('发布操作仍在进行，不能回收占用');
    const { dir } = await this.directory(projectId), file = path.join(dir, 'workspace.lock'), gate = path.join(dir, 'workspace.recovery');
    let handle;
    try { handle = await open(gate, 'wx', 0o600); } catch { throw new Error('已有项目恢复操作'); }
    try {
      const lock = JSON.parse(await readFile(file, 'utf8'));
      if (!Number.isSafeInteger(lock.pid) || lock.pid < 1) throw new Error('原进程信息无效，请保留现场');
      try { process.kill(lock.pid, 0); throw new Error('原进程仍存在，不能恢复项目占用'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      await unlink(file);
    } finally { await handle.close(); await unlink(gate); }
    return this.locked(projectId, undefined, async state => {
      for (const item of state.tasks) if (['preparing', 'submitting'].includes(item.status)) { item.status = 'unknown'; item.message = '原进程退出，需核验原任务，不能重新发送'; }
      await this.save(state); return this.view(projectId);
    });
  }
  async startControlled(projectId:string,revision:number,taskIds:string[]) {
    if(!Number.isSafeInteger(revision)||revision<0||!Array.isArray(taskIds)||!taskIds.length||taskIds.length>1000||new Set(taskIds).size!==taskIds.length||taskIds.some(id=>typeof id!=='string'||!idPattern.test(id)))throw Error('请明确原任务清单和最新版本');
    return this.locked(projectId,revision,async state=>{
      for(const id of taskIds){
        const item=this.task(state,id);this.binding(state,item.bindingId);
        this.assertPublishChannel(item.task.channel);
        if(item.status!=='queued'||item.feishuReviewRequired||item.record?.manualPublication||(item.task.channel!=='bitbrowser'&&(item.record?.status!=='prepared'||item.record.digest!==item.digest))||item.approvedDigest!==sha(JSON.stringify({digest:item.digest,scheduledAt:item.scheduledAt}))||!Number.isFinite(Date.parse(item.scheduledAt))||Date.parse(item.scheduledAt)<=this.now())throw Error('仅允许按已确认的未来排期启动原已批准任务');
        if(item.task.channel==='bitbrowser')await this.scheduleRecord(state,item);
      }
      const owner=this.running.get(projectId);
      if(owner){if(owner.taskIds?.size===taskIds.length&&taskIds.every(id=>owner.taskIds!.has(id)&&owner.scopeDigests?.get(id)===this.scopeDigest(this.task(state,id))))return this.view(projectId);throw Error('已有其他排期执行器运行，未替换其范围');}
      return this.start(projectId,false,taskIds,new Map(taskIds.map(id=>[id,this.scopeDigest(this.task(state,id))])));
    });
  }
  private scopeDigest(item:WorkspacePublication){return sha(JSON.stringify({digest:item.digest,scheduledAt:item.scheduledAt,approvedDigest:item.approvedDigest??null}));}
  async start(projectId: string, feishuOnly=false,taskIds?:string[],scopeDigests?:Map<string,string>) {
    if (this.closed) throw new Error('发布服务正在关闭');
    await this.load(projectId);
    if (this.running.has(projectId)) throw new Error('当前项目执行器已运行');
    const generation = randomUUID(), owner = { generation, feishuOnly,taskIds:taskIds?new Set(taskIds):undefined,scopeDigests, timer: undefined as ReturnType<typeof setInterval> | undefined };
    this.schedulerErrors.delete(projectId);
    this.running.set(projectId, owner);
    owner.timer = setInterval(() => { void this.tick(projectId).catch(error => { this.schedulerErrors.set(projectId, message(error)); this.stop(projectId); }); }, 15_000); owner.timer.unref();
    return this.view(projectId);
  }
  stop(projectId: string) { const owner = this.running.get(projectId); if (owner?.timer) clearInterval(owner.timer); this.running.delete(projectId); }
  async tick(projectId: string) {
    const owner = this.running.get(projectId);
    if (!owner || this.flights.has(projectId)) return;
    const flight = (async () => {
      let state = await this.load(projectId);
      const selected=(item:WorkspacePublication)=>this.canPublish(item.task.channel)&&(!owner.taskIds||owner.taskIds.has(item.id));
      const sameScope=(item:WorkspacePublication)=>selected(item)&&(!owner.scopeDigests||owner.scopeDigests.get(item.id)===this.scopeDigest(item));
      const scheduleScan = {};
      let feishuScanUnavailable = false;
      const heldByFeishu = new Set<string>();
      const followsFeishu = (item: WorkspacePublication) => !owner.scopeDigests && item.task.channel === 'bitbrowser'
        && (item.status === 'draft' || item.status === 'queued');
      const awaitingApproval = (item: WorkspacePublication) => !item.feishuReviewRequired
        && (item.status === 'draft' || item.status === 'prepared' && item.feishuApprovalPending);
      const candidates=state.tasks.filter(item=>sameScope(item) && item.feishu && (followsFeishu(item) || awaitingApproval(item))).map(item=>item.id);
      for(const id of candidates) {
        if(this.running.get(projectId)?.generation!==owner.generation)return;
        if(!this.options.beforeSubmit)throw Error('飞书发布核对入口不可用');
        state=await this.load(projectId);
        const item=state.tasks.find(task=>task.id===id);
        if(!item || !(followsFeishu(item) || awaitingApproval(item)))continue;
        try {
          const request = structuredClone(item);
          const followSchedule = followsFeishu(item);
          const check = await this.options.beforeSubmit(projectId, followSchedule ? { ...request, scheduleScan } : request).catch(error => {
            if (!followSchedule || error instanceof FeishuPublicationMismatch) throw error;
            this.schedulerErrors.set(projectId, '暂时无法同步飞书排期，下轮重试：' + message(error));
            return undefined;
          });
          if (check === undefined) { feishuScanUnavailable = true; break; }
          if (followSchedule) this.schedulerErrors.delete(projectId);
          if (!check) { heldByFeishu.add(id); continue; }
          if(this.running.get(projectId)?.generation!==owner.generation)return;
          state=await this.load(projectId);
          const current=state.tasks.find(task=>task.id===id);
          if(!current || current.digest!==item.digest || current.scheduledAt!==item.scheduledAt || current.status!==item.status)continue;
          if (followsFeishu(current)) {
            if (current.status === 'queued' && check === true && !current.feishuReviewRequired) continue;
            if (check !== true && !this.canCatchUp(projectId, current) && Date.parse(check.scheduledAt) <= this.now()) continue;
            state = await this.approve(projectId, state.revision, id, current.digest, {
              generation: owner.generation, change: check === true ? undefined : check,
            });
            continue;
          }
          if (!awaitingApproval(current) || check !== true) continue;
          // 扫描只确认本地内容和排期；浏览器在到点执行这一篇时才连接。
          if(current.task.channel==='bitbrowser')state=await this.approve(projectId,state.revision,id,current.digest);
          else {
            if(current.status==='draft')state=await this.prepare(projectId,state.revision,id,true);
            if(this.running.get(projectId)?.generation!==owner.generation)return;
            const prepared=state.tasks.find(task=>task.id===id)!;
            if(prepared.status!=='prepared'||!prepared.feishuApprovalPending)continue;
            if(await this.options.beforeSubmit(projectId,structuredClone(prepared)) !== true)continue;
            if(this.running.get(projectId)?.generation!==owner.generation)return;
            state=await this.load(projectId);
            const latest=state.tasks.find(task=>task.id===id);
            if(!latest||latest.status!=='prepared'||!latest.feishuApprovalPending||latest.digest!==prepared.digest||latest.scheduledAt!==prepared.scheduledAt)continue;
            state=await this.approve(projectId,state.revision,id,latest.digest);
          }
        } catch(error) {
          if(error instanceof Error && error.message==='发布数据已变化，请刷新后重新确认'){state=await this.load(projectId);continue;}
          if(!(error instanceof FeishuPublicationMismatch))throw error;
          state=await this.locked(projectId,undefined,async fresh=>{
            const current=fresh.tasks.find(task=>task.id===id);
            if(current && current.status===item.status && current.digest===item.digest && current.scheduledAt===item.scheduledAt
              && (!current.feishuReviewRequired || current.approvedDigest)){
              current.feishuReviewRequired=true;delete current.approvedDigest;
              current.message='飞书记录已变化，本条暂停待核对，其他任务继续';await this.save(fresh);
            }
            return this.view(projectId);
          });
        }
      }
      state=await this.load(projectId);
      for (const item of state.tasks.filter(item => sameScope(item)&&(!owner.feishuOnly || item.feishu) && item.task.channel === 'yixiaoer' && item.status === 'submitting' && item.record?.evidence?.status === 'pending')) {
        if (this.running.get(projectId)?.generation !== owner.generation) return;
        state = await this.verify(projectId, undefined, item.id);
      }
      const blocked = new Set(state.tasks.filter(item => {
        if (item.status === 'preparing') return this.canPublish(item.task.channel);
        // 停用渠道时，结果未明的旧提交仍参与同账号的防重保护。
        return item.status === 'submitting' && !(item.task.channel === 'bitbrowser' &&
          item.record?.submissionReceipt?.source === 'observed-create-response' && item.record.evidence?.status === 'pending');
      }).map(item => item.task.accountId));
      const due = state.tasks.filter(item => selected(item) && (!owner.feishuOnly || item.feishu) && (!feishuScanUnavailable || !item.feishu)
        && !heldByFeishu.has(item.id)
        && item.status === 'queued' && !item.feishuReviewRequired && !blocked.has(item.task.accountId)
        && Date.parse(item.scheduledAt) <= this.now()).sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
      for (const item of due) {
        if (this.running.get(projectId)?.generation !== owner.generation) break;
        const cadence = item.feishu ? this.options.accountCadence : undefined;
        const reservation = cadence ? await cadence.acquire(this.binding(state, item.bindingId).name).catch(() => undefined) : undefined;
        if (cadence && !reservation) {
          this.schedulerErrors.set(projectId, '账号发布间隔记录暂不可用，本条留待下轮');
          continue;
        }
        if (reservation && !reservation.allowed) {
          if (reservation.retryAt) {
            const retryAt = new Date(reservation.retryAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
            const reason = '同账号达到自动发布间隔，' + retryAt + ' 后继续';
            await this.locked(projectId, undefined, async current => {
              const task = this.task(current, item.id);
              if (task.status === 'queued' && task.scheduledAt === item.scheduledAt && task.message !== reason) {
                task.message = reason;
                await this.save(current);
              }
            });
          }
          continue;
        }
        let result;
        let mayHaveSubmitted = true;
        try {
          result = await this.run(projectId, undefined, item.id, owner.generation);
          const record = result.tasks.find(task => task.id === item.id)?.record;
          mayHaveSubmitted = Boolean(record?.submissionReceipt || record?.submissionLog?.some(entry => entry.stage === 'pointer-intent'));
        }
        catch(error) {
          if (error instanceof PublishingWorkspaceBusy) {
            mayHaveSubmitted = false;
            throw error;
          }
          if(!(error instanceof FeishuPublicationMismatch))throw error;
          mayHaveSubmitted = false;
          await this.locked(projectId,undefined,async current=>{
            const task=this.task(current,item.id);task.feishuReviewRequired=true;delete task.approvedDigest;
            task.message='飞书记录已变化，本条暂停待核对，其他任务继续';await this.save(current);
          });
          continue;
        } finally {
          if (reservation?.allowed) {
            try { await reservation.finish(mayHaveSubmitted); }
            catch { this.schedulerErrors.set(projectId, '账号发布间隔暂未保存，保留原提交事实并等待下轮'); }
          }
        }
        const outcome = result.tasks.find(task => task.id === item.id)?.status;
        if (outcome === 'submitting' && item.task.channel !== 'bitbrowser') break;
      }
      state = await this.load(projectId);
      const outcome = state.tasks.filter(item => sameScope(item) && this.feishuOutcomeDue(state, item))
        .sort((a, b) => a.nextFeishuOutcomeCheckAt! - b.nextFeishuOutcomeCheckAt!)[0];
      if (outcome && this.running.get(projectId)?.generation === owner.generation) {
        await this.verify(projectId, undefined, outcome.id, owner.generation);
      }
    })();
    this.flights.set(projectId, flight);
    try { await flight; }
    catch (error) {
      // 当前进程的写操作会自行释放；磁盘残留锁仍按原流程报告。
      if (!(error instanceof PublishingWorkspaceBusy)) throw error;
    } finally { this.flights.delete(projectId); }
  }
  async dispose() { this.closed = true; for (const id of this.running.keys()) this.stop(id); await Promise.allSettled([...this.flights.values(), ...this.operations.values()]); }
}
