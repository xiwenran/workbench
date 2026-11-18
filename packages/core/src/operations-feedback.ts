import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { windowsSafeIO } from './windows-safe-io.js';
import { PublishingSafetyStop } from './publishing-safety.js';
import { feedbackAccountIds, platformTrendRange, waitForFeedback, type PlatformTrend, type PlatformTrendInput } from './operations-feedback-platform-trend.js';
import { needsFeedbackTopic, topicInputHash, validateFeedbackTopics, type FeedbackTopicClassification, type FeedbackTopicClassifier } from './operations-feedback-topics.js';
import { METRIC_KEYS, boundedText, timestamp, parseFeedbackImport, inspectFeedbackTable, feedbackDigest,
  type Metrics, type MetricKey, type FeedbackMapping, type FeedbackImportInput, type ParsedFeedbackImport } from './operations-feedback-import.js';

export type FeedbackPlatform = 'xhs' | 'douyin' | 'x';
export interface FeedbackAccount { id: string; name: string; platform: FeedbackPlatform; platformAccountId: string; createdAt: string }
export interface FeedbackPublication { id: string; accountId: string; platformPostId: string; title: string; url: string | null; publishedAt: string | null; topic: string; topicSource?: 'manual' | 'ai'; topicInputHash?: string; createdAt: string }
export interface FeedbackSnapshot { id: string; publicationId: string; observedAt: string; importedAt: string; basis: 'lifetime' | 'period'; periodStart: string | null; periodEnd: string | null; metrics: Metrics; source: { kind: 'file' | 'yixiaoer' | 'bitbrowser'; fileName: string; digest: string; coverage?: string; updatedAt?: string | null; metricColumns?: Partial<Record<MetricKey, string>> } }
interface State { version: 1; accounts: FeedbackAccount[]; publications: FeedbackPublication[]; snapshots: FeedbackSnapshot[]; imports: string[]; collectionPlans?: FeedbackCollectionPlan[] }
export interface FeedbackPreview extends ParsedFeedbackImport { token: string; accountId: string; expiresAt: string; duplicate: boolean }
export interface FeedbackCollectionPlan { accountId: string; enabled: boolean; intervalHours: 6 | 12 | 24; mapping: FeedbackMapping; nextRunAt: string | null; lastAttemptAt: string | null; lastSuccessAt: string | null; state: 'idle' | 'running' | 'success' | 'failed'; message: string; runId?: string; source?: 'yixiaoer' | 'bitbrowser'; bindingKey?: string }
export interface SourceBatch { text: string; observedAt: string; fileName: string; coverage: string; updatesByPostId?: Record<string,string | null>; bindingKey?: string }
type SourceKind = 'yixiaoer' | 'bitbrowser';
interface Pending { projectRoot: string; accountId: string; parsed: ParsedFeedbackImport; expires: number; source?: { kind: SourceKind; bindingKey?: string; coverage: string; bind: boolean; runId?: string; scheduled?: boolean; updatesByPostId?: Record<string,string | null> } }
interface RemotePending { projectRoot: string; accountId: string; kind: SourceKind; batch: SourceBatch; expires: number }
interface TrendFlight { work: Promise<PlatformTrend>; controller: AbortController; subscribers: number }
const SNAPSHOT_LIMIT = 20_000;
const TREND_TIMEOUT = 25_000;
const TOPIC_BATCH_SIZE = 40;
const platforms = ['xhs', 'douyin', 'x'];
const empty = (): State => ({ version: 1, accounts: [], publications: [], snapshots: [], imports: [] });
// Directory-relative opens keep IO bound to the opened project even if another
// process swaps a pathname. Standard-library Python provides openat on macOS.
const DIRECTORY_IO = String.raw`
import os,sys,json,hashlib,fcntl,stat,uuid
p=json.load(sys.stdin)
if os.name != 'posix': raise RuntimeError('当前系统的安全目录读写尚未接入')
parent=os.open(p['parent'],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
try:
 if p['operation']=='write':
  try: os.mkdir('operations-feedback',0o700,dir_fd=parent)
  except FileExistsError: pass
 try: directory=os.open('operations-feedback',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=parent)
 except FileNotFoundError:
  print(json.dumps({'found':False}));sys.exit(0)
 try:
  lock=None
  if p['operation']=='write':
   lock=os.open('.write.lock',os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600,dir_fd=directory)
   if os.fstat(lock).st_nlink!=1: raise RuntimeError('写入锁文件异常')
   fcntl.flock(lock,fcntl.LOCK_EX)
  try:
   content=None
   try:
    fd=os.open('state.json',os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=directory)
    with os.fdopen(fd,'rb') as source:
     st=os.fstat(source.fileno())
     if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1: raise RuntimeError('反馈记录文件异常')
     content=source.read(st.st_size+1)
     after=os.fstat(source.fileno())
     if len(content)!=st.st_size or after.st_mtime_ns!=st.st_mtime_ns or after.st_ctime_ns!=st.st_ctime_ns: raise RuntimeError('反馈记录读取期间已变化')
   except FileNotFoundError: pass
   digest=hashlib.sha256(content).hexdigest() if content is not None else None
   if p['operation']=='read': print(json.dumps({'found':content is not None,'content':content.decode('utf-8') if content is not None else None,'digest':digest},ensure_ascii=False))
   else:
    if digest!=p.get('expected'): raise RuntimeError('记录已被另一处更新，请刷新后重试')
    encoded=p['content'].encode('utf-8')
    name='state-'+str(uuid.uuid4())+'.next'
    fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=directory)
    with os.fdopen(fd,'wb') as dest: dest.write(encoded);dest.flush();os.fsync(dest.fileno())
    os.replace(name,'state.json',src_dir_fd=directory,dst_dir_fd=directory)
    print(json.dumps({'written':True}))
  finally:
   if lock is not None: os.close(lock)
 finally: os.close(directory)
finally: os.close(parent)
`;
async function directoryIO(root: string, operation: 'read' | 'write', content?: string, expected?: string | null, python?: string | null): Promise<{ found?: boolean; content?: string; digest?: string | null; written?: boolean }> {
  const executable = python === undefined ? '/usr/bin/python3' : python;
  if (!executable || !path.isAbsolute(executable)) throw new Error('反馈安全读写运行资源不可用，请更新工作台');
  if (process.platform === 'win32') return windowsSafeIO(executable, { operation: 'feedback', parent: path.dirname(root), action: operation, content, expected }, { maxOutput: Infinity });
  return new Promise((resolve,reject) => {
    const child = spawn(executable,['-I','-B','-c',DIRECTORY_IO],{ stdio:['pipe','pipe','pipe'], env:{ PATH:'/usr/bin:/bin',LANG:'C.UTF-8' } });
    const output: string[] = [];
    let failure = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    const timer = setTimeout(()=>child.kill(),15_000);
    child.on('error',()=>{ clearTimeout(timer);reject(new Error('安全目录读写环境不可用，请检查本机 Python 运行资源')); });
    child.stdout.on('data',(part:string)=>{ output.push(part); });
    child.stderr.on('data',(part:string)=>{ if(failure.length<4000)failure+=part; });
    child.on('close',code=>{ clearTimeout(timer);if(code!==0){reject(new Error(failure.includes('记录已被另一处更新')?'记录已被另一处更新，请刷新后重试':'当前项目目录或反馈文件无法安全读写'));return;}try{resolve(JSON.parse(output.join('')));}catch{reject(new Error('安全目录读写未返回有效结果'));} });
    child.stdin.on('error',()=>{ child.kill();reject(new Error('安全目录读写输入未完成')); });
    child.stdin.end(JSON.stringify({ parent:path.dirname(root),operation,content,expected }));
  });
}
function checkUrl(platform: FeedbackPlatform, value: string | null, postId: string): string | null {
  if (!value) return null;
  let url: URL; try { url = new URL(value); } catch { throw new Error('作品链接格式无效'); }
  const hosts = { xhs: ['www.xiaohongshu.com', 'xiaohongshu.com'], douyin: ['www.douyin.com', 'douyin.com'], x: ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'] };
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !hosts[platform].includes(url.hostname)) throw new Error('作品链接不属于该平台，请提供原帖完整链接');
  const match = platform === 'x' ? url.pathname.match(/\/status\/(\d+)(?:\/|$)/) : platform === 'xhs' ? url.pathname.match(/\/(?:explore|discovery\/item)\/([\w-]+)(?:\/|$)/) : url.pathname.match(/\/(?:video|note)\/(\d+)(?:\/|$)/);
  if (!match || match[1] !== postId) throw new Error('作品编号与平台链接不一致');
  return `https://${hosts[platform][0]}${url.pathname.replace(/\/+$/, '')}`;
}
export class OperationsFeedbackService {
  private locks = new Map<string, Promise<unknown>>();
  private pending = new Map<string, Pending>();
  private remotePending = new Map<string, RemotePending>();
  private collections = new Map<string, Promise<{ duplicate: boolean; imported: number }>>();
  private controllers = new Map<string, AbortController>();
  private reads = new Map<string, Promise<{state:State;digest:string|null}>>();
  private readCache = new Map<string, {identity:string;expires:number;value:{state:State;digest:string|null}}>();
  private sourceFlights = new Map<string, Promise<SourceBatch>>();
  private trendFlights = new Map<string, TrendFlight>();
  private topicStates = new Map<string, Omit<FeedbackTopicClassification, 'pendingCount'>>();
  private sourceTails = new Map<string, Promise<unknown>>();
  private sourceActive = 0;
  private sourceWaiters: Array<() => void> = [];
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private shutdown = new AbortController();
  constructor(private options: {
    projectPath(id: string): Promise<string>;
    projectIds?(): Promise<string[]>;
    /** Trusted bundled interpreter; null means packaged resources unavailable. */
    storagePython?: string | null;
    prepareStorage?: () => Promise<void>;
    canRunScheduled?: () => boolean;
    classifyTopics?: FeedbackTopicClassifier;
    yixiaoer?: { fetchContents(input: { platform: 'xhs' | 'douyin'; platformAccountId: string; signal?: AbortSignal }): Promise<SourceBatch>; fetchIncrements?(input: PlatformTrendInput): Promise<PlatformTrend> };
    bitbrowser?: { fetchContents(input: { projectId: string; platform:'xhs'; platformAccountId: string; expectedBindingKey?:string; signal?:AbortSignal }): Promise<SourceBatch> };
  }) {}
  private async root(project: string, create = false) {
    boundedText(project, '项目', 128);
    const owner = await realpath(await this.options.projectPath(project));
    const dir = path.join(owner, 'operations-feedback');
    try { const stat = await lstat(dir); if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(dir) !== dir) throw new Error('反馈目录不是当前项目中的普通目录'); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    return dir;
  }
  private async stateIdentity(root: string): Promise<string> {
    try {
      const directory=await lstat(root);
      if(!directory.isDirectory()||directory.isSymbolicLink()||await realpath(root)!==root)throw new Error('反馈目录不是当前项目中的普通目录');
      const info = await lstat(path.join(root,'state.json'));
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('反馈记录文件异常');
      return JSON.stringify([directory.dev,directory.ino,info.dev,info.ino,info.size,info.mtimeMs,info.ctimeMs,info.mode]);
    } catch(error) { if((error as NodeJS.ErrnoException).code==='ENOENT')return 'missing';throw error; }
  }
  private async readState(root: string): Promise<{ state: State; digest: string | null }> {
    const running = this.reads.get(root);
    if(running)return structuredClone(await running);
    const work = this.readCurrentState(root);
    this.reads.set(root,work);
    try { return structuredClone(await work); }
    catch(error){this.readCache.delete(root);throw error;}
    finally { if(this.reads.get(root)===work)this.reads.delete(root); }
  }
  private async readCurrentState(root: string): Promise<{ state: State; digest: string | null }> {
      await this.options.prepareStorage?.();
      const identity=await this.stateIdentity(root), cached=this.readCache.get(root);
      if(cached?.identity===identity&&cached.expires>Date.now())return cached.value;
      const result = await directoryIO(root,'read',undefined,undefined,this.options.storagePython);
      const state = result.found ? JSON.parse(result.content!) as State : empty();
      if (state.version !== 1 || ![state.accounts, state.publications, state.snapshots, state.imports].every(Array.isArray)) throw new Error('反馈记录格式无效');
      const accounts=new Set(state.accounts.map(a=>a?.id)), publications=new Set(state.publications.map(p=>p?.id));
      if (state.accounts.some(a => !a || !platforms.includes(a.platform) || typeof a.id !== 'string') || state.publications.some(p => !p || !accounts.has(p.accountId)) || state.snapshots.some(s => !s || !s.metrics || !publications.has(s.publicationId))) throw new Error('反馈记录归属损坏');
      if (state.collectionPlans !== undefined && (!Array.isArray(state.collectionPlans) || state.collectionPlans.some(p => !p || !accounts.has(p.accountId) || typeof p.enabled !== 'boolean' || ![6,12,24].includes(p.intervalHours) || !p.mapping || typeof p.mapping !== 'object' || p.source!==undefined&&!['yixiaoer','bitbrowser'].includes(p.source) || p.source==='bitbrowser'&&(typeof p.bindingKey!=='string'||!p.bindingKey.trim()) || (p.nextRunAt !== null && !Number.isFinite(Date.parse(p.nextRunAt)))))) throw new Error('定时回收设置格式无效');
      const value={state,digest:result.found?result.digest!:null};
      if(identity===await this.stateIdentity(root)) {
        if(this.readCache.size>=32)this.readCache.delete(this.readCache.keys().next().value!);
        this.readCache.set(root,{identity,expires:Date.now()+250,value});
      }
      return value;
  }
  private async load(root: string): Promise<State> { return (await this.readState(root)).state; }
  private async change<T>(project: string, action: (state: State, root: string) => T | Promise<T>): Promise<T> {
    const root = await this.root(project, true), previous = this.locks.get(root) ?? Promise.resolve();
    const work = previous.catch(() => undefined).then(async () => {
      await this.root(project, true);
      const loaded = await this.readState(root), state = loaded.state, result = await action(state, root);
      const json = JSON.stringify(state, null, 2);
      try { await directoryIO(root,'write',json,loaded.digest,this.options.storagePython); }
      finally { this.readCache.delete(root); }
      return result;
    });
    this.locks.set(root, work); try { return await work; } finally { if (this.locks.get(root) === work) this.locks.delete(root); }
  }
  async addAccount(project: string, input: { platform: FeedbackPlatform; name: string; platformAccountId: string }) {
    if (!platforms.includes(input.platform)) throw new Error('平台无效');
    const name = boundedText(input.name, '账号名称', 80), platformAccountId = boundedText(input.platformAccountId, '平台账号编号', 150);
    return this.change(project, state => {
      const existing = state.accounts.find(a => a.platform === input.platform && a.platformAccountId === platformAccountId);
      if (existing) return existing;
      if (state.accounts.length >= 100) throw new Error('当前项目账号数量已达上限');
      const account = { id: randomUUID(), name, platform: input.platform, platformAccountId, createdAt: new Date().toISOString() };
      state.accounts.push(account); return account;
    });
  }
  async addPublication(project: string, input: { accountId: string; platformPostId: string; title: string; url?: string; publishedAt?: string; topic?: string }) {
    const title = boundedText(input.title, '标题', 500), postId = boundedText(input.platformPostId, '作品编号', 200);
    if (!/^[\w-]+$/.test(postId)) throw new Error('作品编号无效');
    return this.change(project, state => {
      const account = state.accounts.find(a => a.id === input.accountId); if (!account) throw new Error('账号不属于当前项目');
      const url = checkUrl(account.platform, input.url || null, postId), existing = state.publications.find(p => p.accountId === account.id && p.platformPostId === postId);
      if (existing) return existing;
      const publication: FeedbackPublication = { id: randomUUID(), accountId: account.id, platformPostId: postId, title, url,
        publishedAt: input.publishedAt ? timestamp(input.publishedAt, '发布时间') : null, topic: input.topic ? boundedText(input.topic, '选题', 100) : '',
        ...(input.topic === undefined ? {} : { topicSource: 'manual' }), createdAt: new Date().toISOString() };
      state.publications.push(publication); return publication;
    });
  }
  async inspect(project: string, input: { text: string; format: 'csv' | 'json' }) {
    await this.root(project); const table = inspectFeedbackTable(input);
    return { columns: table.columns, suggestedMapping: table.suggestedMapping, rowCount: table.rows.length };
  }
  async updatePublication(project: string, publicationId: string, input: {topic?: string; publishedAt?: string | null}) {
    boundedText(publicationId,'作品',128);
    if (input.topic === undefined && input.publishedAt === undefined) throw new Error('请填写需要修改的选题或发布时间');
    let topic: string | undefined;
    if (input.topic !== undefined) {
      if (typeof input.topic !== 'string') throw new Error('选题无效');
      topic = input.topic.trim() ? boundedText(input.topic,'选题',100) : '';
    }
    const publishedAt = input.publishedAt === undefined ? undefined : input.publishedAt === null ? null : timestamp(input.publishedAt,'发布时间');
    return this.change(project,state => {
      const item=state.publications.find(p=>p.id===publicationId);
      if(!item)throw new Error('作品不属于当前项目');
      if(topic!==undefined){item.topic=topic;item.topicSource='manual';delete item.topicInputHash;}
      if(publishedAt!==undefined)item.publishedAt=publishedAt;
      return structuredClone(item);
    });
  }
  async previewImport(project: string, input: FeedbackImportInput & { accountId: string }): Promise<FeedbackPreview> {
    const root = await this.root(project), state = await this.load(root), account = state.accounts.find(a => a.id === input.accountId);
    if (!account) throw new Error('账号不属于当前项目');
    const parsed = parseFeedbackImport(input);
    for (const row of parsed.rows) row.url = checkUrl(account.platform, row.url, row.platformPostId);
    parsed.digest = feedbackDigest(parsed);
    for (const [key, pending] of this.pending) if (pending.expires < Date.now()) this.pending.delete(key);
    if (this.pending.size >= 30) throw new Error('待确认导入较多，请先完成或等待旧预览过期');
    const token = randomUUID(), expires = Date.now() + 10 * 60_000;
    this.pending.set(token, { projectRoot: root, accountId: account.id, parsed, expires });
    return { ...parsed, token, accountId: account.id, expiresAt: new Date(expires).toISOString(), duplicate: state.imports.includes(`${account.id}:${parsed.digest}`) };
  }
  async confirmImport(project: string, token: string) {
    if (this.stopped) throw new Error('反馈服务正在关闭');
    const root = await this.root(project), pending = this.pending.get(token);
    if (!pending || pending.expires < Date.now() || pending.projectRoot !== root) throw new Error('导入预览已过期或不属于当前项目，请重新预览');
    const result = await this.change(project, state => {
      const account = state.accounts.find(a => a.id === pending.accountId); if (!account) throw new Error('账号不存在');
      const batchKey = `${account.id}:${pending.parsed.digest}`;
      if (pending.source?.runId) {
        const plan = state.collectionPlans?.find(p => p.accountId === account.id);
        if (!plan || plan.runId !== pending.source.runId || (plan.source??'yixiaoer')!==pending.source.kind || plan.bindingKey!==pending.source.bindingKey || JSON.stringify(plan.mapping) !== JSON.stringify(pending.parsed.mapping) || (pending.source.scheduled && !plan.enabled) || this.stopped) throw new Error('回收设置已变化，本次未保存');
      }
      if (pending.source?.bind) {
        state.collectionPlans ??= [];
        const plan: FeedbackCollectionPlan = { accountId: account.id, enabled: false, intervalHours: 24, mapping: pending.parsed.mapping, nextRunAt: null, lastAttemptAt: null, lastSuccessAt: pending.parsed.observedAt, state: 'idle', message: '已确认取数字段，可以设置定时回收。', source:pending.source.kind,...(pending.source.bindingKey?{bindingKey:pending.source.bindingKey}:{}) };
        const index = state.collectionPlans.findIndex(p => p.accountId === account.id);
        if (index < 0) state.collectionPlans.push(plan); else state.collectionPlans[index] = plan;
      }
      if (state.imports.includes(batchKey)) return { duplicate: true, imported: 0 };
      if (state.snapshots.length + pending.parsed.rows.length > SNAPSHOT_LIMIT) throw new Error('当前项目最多保存两万条反馈记录，已有历史保留');
      const metricColumns = Object.fromEntries(METRIC_KEYS.filter(key => pending.parsed.mapping[key]).map(key => [key, pending.parsed.mapping[key]]));
      const latestByPublication = new Map<string, FeedbackSnapshot>();
      for (const snapshot of state.snapshots) {
        if (snapshot.basis !== 'lifetime') continue;
        const latest = latestByPublication.get(snapshot.publicationId);
        if (!latest || snapshot.observedAt >= latest.observedAt) latestByPublication.set(snapshot.publicationId, snapshot);
      }
      const existingPublications = new Map(state.publications.filter(p => p.accountId === account.id).map(p => [p.platformPostId, p]));
      for (const row of pending.parsed.rows) {
        let publication = existingPublications.get(row.platformPostId);
        if (!publication) { publication = { id: randomUUID(), accountId: account.id, platformPostId: row.platformPostId, title: row.title, url: row.url, publishedAt: row.publishedAt, topic: '', createdAt: new Date().toISOString() }; state.publications.push(publication); existingPublications.set(row.platformPostId, publication); }
        else if (pending.parsed.basis === 'lifetime' && row.title !== `作品 ${row.platformPostId}`) {
          const latest = latestByPublication.get(publication.id);
          const updatedAt = pending.source?.updatesByPostId?.[row.platformPostId];
          const previousUpdatedAt = latest?.source.updatedAt;
          if ((!latest || pending.parsed.observedAt > latest.observedAt) &&
            (!previousUpdatedAt || latest?.source.kind !== pending.source?.kind || (updatedAt && updatedAt > previousUpdatedAt))) publication.title = row.title;
        }
        state.snapshots.push({ id: randomUUID(), publicationId: publication.id, observedAt: pending.parsed.observedAt, importedAt: new Date().toISOString(),
          basis: pending.parsed.basis, periodStart: pending.parsed.periodStart, periodEnd: pending.parsed.periodEnd, metrics: row.metrics,
          source: { kind: pending.source?.kind ?? 'file', fileName: pending.parsed.fileName, digest: pending.parsed.digest, metricColumns, ...(pending.source ? { coverage: pending.source.coverage,updatedAt:pending.source.updatesByPostId?.[row.platformPostId] ?? null } : {}) } });
      }
      state.imports.push(batchKey); return { duplicate: false, imported: pending.parsed.rows.length };
    });
    this.pending.delete(token); return result;
  }
  private async sourceSlot<T>(action:()=>Promise<T>):Promise<T> {
    if(this.sourceActive<2)this.sourceActive++;else await new Promise<void>(resolve=>this.sourceWaiters.push(resolve));
    try { if(this.stopped)throw new Error('反馈服务正在关闭');return await action(); }
    finally { const next=this.sourceWaiters.shift();if(next)next();else this.sourceActive--; }
  }
  private async sourceBatch(project: string, accountId: string, signal?: AbortSignal, kind:SourceKind='yixiaoer', expectedBindingKey?:string):Promise<SourceBatch> {
    if (this.stopped) throw new Error('反馈服务正在关闭');
    const root=await this.root(project), state = await this.load(root);
    const account = state.accounts.find(a => a.id === accountId);
    if (!account) throw new Error('账号不属于当前项目');
    if (account.platform === 'x') throw new Error('X 数据连接后续接入');
    if(kind==='bitbrowser'&&account.platform!=='xhs')throw new Error('比特取数目前仅支持小红书账号');
    if(kind==='yixiaoer'&&!this.options.yixiaoer)throw new Error('请在设置 → 知发中配置蚁小二连接');
    if(kind==='bitbrowser'&&!this.options.bitbrowser)throw new Error('当前工作台尚未提供比特数据连接');
    const combined = signal ? AbortSignal.any([signal,this.shutdown.signal]) : this.shutdown.signal;
    const accountKey=JSON.stringify([account.platform,account.platformAccountId]), key=JSON.stringify([root,accountId,kind,expectedBindingKey??null]);
    const running=this.sourceFlights.get(key);if(running)return structuredClone(await running);
    const previous=this.sourceTails.get(accountKey)??Promise.resolve();
    const work=previous.catch(()=>undefined).then(()=>this.sourceSlot(async()=>{
      if(combined.aborted)throw new Error('回收已停止');
      const result=kind==='bitbrowser'
        ?await this.options.bitbrowser!.fetchContents({projectId:project,platform:'xhs',platformAccountId:account.platformAccountId,expectedBindingKey,signal:combined})
        :await this.options.yixiaoer!.fetchContents({platform:account.platform as 'xhs'|'douyin',platformAccountId:account.platformAccountId,signal:combined});
      if(combined.aborted||this.stopped)throw new Error('回收已停止');
      if(kind==='bitbrowser') {
        boundedText(result.bindingKey,'比特账号绑定',512);
        if(expectedBindingKey&&result.bindingKey!==expectedBindingKey)throw Object.assign(new Error('发布账号绑定已变化，请重新取数确认'),{code:'BINDING_CHANGED'});
      }
      return result;
    }));
    this.sourceFlights.set(key,work);this.sourceTails.set(accountKey,work);
    try{return structuredClone(await work);}finally{if(this.sourceFlights.get(key)===work)this.sourceFlights.delete(key);if(this.sourceTails.get(accountKey)===work)this.sourceTails.delete(accountKey);}
  }
  async fetchYixiaoer(project: string, accountId: string) {
    return this.fetchSource(project,accountId,'yixiaoer');
  }
  async fetchBitbrowser(project:string,accountId:string) { return this.fetchSource(project,accountId,'bitbrowser'); }
  private async fetchSource(project:string,accountId:string,kind:SourceKind) {
    boundedText(accountId, '账号', 128);
    const root = await this.root(project), batch = await this.sourceBatch(project, accountId,undefined,kind);
    if (batch.text.trim() === '[]') throw new Error(`${kind==='bitbrowser'?'比特':'蚁小二'}本次没有返回作品，已有历史保持不变`);
    const table = inspectFeedbackTable({ text: batch.text, format: 'json' });
    for (const [key, item] of this.remotePending) if (item.expires < Date.now()) this.remotePending.delete(key);
    if (this.remotePending.size >= 20) throw new Error('待核对的取数较多，请先完成现有预览');
    const token = randomUUID();
    this.remotePending.set(token, { projectRoot: root, accountId, kind, batch, expires: Date.now() + 10 * 60_000 });
    return { token, columns: table.columns, suggestedMapping: table.suggestedMapping, rowCount: table.rows.length, sampleRows: table.rows.slice(0,3), coverage: batch.coverage, observedAt: batch.observedAt,source:kind };
  }
  async previewYixiaoer(project: string, input: { token: string; mapping: FeedbackMapping; basis: 'lifetime'; confirmedCumulative: boolean }) {
    return this.previewSource(project,input,'yixiaoer');
  }
  async previewBitbrowser(project:string,input:{token:string;mapping:FeedbackMapping;basis:'lifetime';confirmedCumulative:boolean}) { return this.previewSource(project,input,'bitbrowser'); }
  private async previewSource(project:string,input:{token:string;mapping:FeedbackMapping;basis:'lifetime';confirmedCumulative:boolean},kind:SourceKind) {
    const item = this.remotePending.get(input.token), root = await this.root(project);
    if (!item || item.projectRoot !== root || item.expires < Date.now() || item.kind!==kind) throw new Error('取数预览已过期、不属于当前项目或来源不符');
    if (input.basis !== 'lifetime' || input.confirmedCumulative !== true) throw new Error('请先核对这些字段确实是作品累计指标');
    const preview = await this.previewImport(project, { ...item.batch, format: 'json', mapping: input.mapping, basis: 'lifetime', accountId: item.accountId });
    this.pending.get(preview.token)!.source = { kind, bindingKey:item.batch.bindingKey, coverage: item.batch.coverage, bind: true, updatesByPostId:item.batch.updatesByPostId };
    return {...preview,source:kind};
  }
  async setSchedule(project: string, input: { accountId: string; enabled: boolean; intervalHours: 6 | 12 | 24 }) {
    if (typeof input.enabled !== 'boolean' || ![6,12,24].includes(input.intervalHours)) throw new Error('定时设置无效');
    const result = await this.change(project, state => {
      const plan = state.collectionPlans?.find(p => p.accountId === input.accountId);
      if (!plan) throw new Error('请先取得一次数据并确认字段，再设置定时回收');
      plan.enabled = input.enabled; plan.intervalHours = input.intervalHours;
      if (!input.enabled) { delete plan.runId; plan.state = 'idle'; }
      plan.nextRunAt = input.enabled ? new Date(Date.now() + input.intervalHours * 3_600_000).toISOString() : null;
      plan.message = input.enabled ? '工作台运行时按设置间隔回收。' : '定时回收已关闭。';
      return structuredClone(plan);
    });
    if (!input.enabled) this.controllers.get(`${await this.root(project)}:${input.accountId}`)?.abort();
    return result;
  }
  async collectNow(project: string, accountId: string, scheduled = false): Promise<{ duplicate: boolean; imported: number }> {
    const key = `${await this.root(project)}:${accountId}`;
    const running = this.collections.get(key); if (running) return running;
    if (this.stopped) throw new Error('反馈服务正在关闭');
    const controller = new AbortController(); this.controllers.set(key,controller);
    const work = this.performCollection(project, accountId, controller.signal, scheduled);
    this.collections.set(key,work);
    try {
      const result = await work;
      if (this.options.classifyTopics && !this.stopped) void this.classifyTopics(project).catch(() => {
        console.warn('发布反馈选题归类未能启动，请在我的数据中查看项目状态。');
      });
      return result;
    } finally { this.collections.delete(key); this.controllers.delete(key); }
  }
  private async performCollection(project: string, accountId: string, signal: AbortSignal, scheduled: boolean) {
    const runId = randomUUID();
    const plan = await this.change(project, state => {
      const value = state.collectionPlans?.find(p => p.accountId === accountId);
      if (!value) throw new Error('请先取得一次数据并确认字段');
      if (scheduled && !value.enabled) throw new Error('定时回收已关闭');
      if (value.state === 'running' && value.lastAttemptAt && Date.now() - Date.parse(value.lastAttemptAt) < 6 * 60_000) throw new Error('该账号正在回收，请稍后查看');
      value.state = 'running'; value.runId = runId; value.lastAttemptAt = new Date().toISOString();
      value.nextRunAt = value.enabled ? new Date(Date.now() + value.intervalHours * 3_600_000).toISOString() : null;
      value.message = `正在读取${value.source==='bitbrowser'?'比特':'蚁小二'}已提供的作品数据。`;
      return structuredClone(value);
    });
    try {
      const batch = await this.sourceBatch(project, accountId, signal,plan.source??'yixiaoer',plan.bindingKey);
      if (signal.aborted || this.stopped) throw new Error('回收已停止');
      const current = (await this.load(await this.root(project))).collectionPlans?.find(p => p.accountId === accountId);
      if (!current || current.runId !== runId || (current.source??'yixiaoer')!==(plan.source??'yixiaoer') || current.bindingKey!==plan.bindingKey || JSON.stringify(current.mapping) !== JSON.stringify(plan.mapping) || (scheduled && !current.enabled)) throw new Error('回收设置已变化，本次未保存');
      let result = { duplicate: false, imported: 0 };
      if (batch.text.trim() !== '[]') {
        const preview = await this.previewImport(project, { ...batch, accountId, format:'json', basis:'lifetime', mapping:plan.mapping });
        this.pending.get(preview.token)!.source = { kind:plan.source??'yixiaoer',bindingKey:plan.bindingKey,coverage:batch.coverage, bind:false, runId, scheduled,updatesByPostId:batch.updatesByPostId };
        if (signal.aborted || this.stopped) { this.pending.delete(preview.token); throw new Error('回收已停止'); }
        result = await this.confirmImport(project,preview.token);
      }
      await this.change(project,state => {
        const current = state.collectionPlans?.find(p => p.accountId === accountId);
        if (current?.runId === runId) { current.state = 'success'; current.lastSuccessAt = batch.observedAt; current.message = `${result.imported} 条反馈已保存。${batch.coverage}`; }
      });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0,240) : '本次回收未完成，请检查连接和字段';
      await this.change(project,state => {
        const current = state.collectionPlans?.find(p => p.accountId === accountId);
        if (current?.runId === runId) { current.state = 'failed'; current.message = message;if(current.source==='bitbrowser'&&(error instanceof PublishingSafetyStop||(error as {code?:string})?.code==='BINDING_CHANGED')){current.enabled=false;current.nextRunAt=null;} }
      });
      throw error;
    }
  }
  async runDue() {
    if (this.stopped || !this.options.projectIds) return;
    if (this.options.canRunScheduled && !this.options.canRunScheduled()) return { state: 'waiting-runtime' as const };
    for (const project of await this.options.projectIds()) {
      if (this.stopped) break;
      try {
        const plans = (await this.load(await this.root(project))).collectionPlans ?? [];
        await Promise.all(plans.filter(plan=>!this.stopped&&plan.enabled&&plan.nextRunAt&&Date.parse(plan.nextRunAt)<=Date.now()).map(async plan=>{
          try { await this.collectNow(project,plan.accountId,true); } catch { /* 失败已保存到该账号状态，不重试风暴。 */ }
        }));
      } catch { console.warn('发布反馈定时检查未完成，请在我的数据中检查项目状态。'); }
    }
  }
  startScheduler() {
    if (this.timer || this.stopped || !this.options.projectIds) return;
    const tick = async () => {
      try { await this.runDue(); } catch { console.warn('发布反馈项目列表读取失败，稍后重试。'); }
      if (!this.stopped) { this.timer = setTimeout(tick,60_000); this.timer.unref?.(); }
    };
    this.timer = setTimeout(tick,1000); this.timer.unref?.();
  }
  dispose() {
    this.stopped = true; if (this.timer) clearTimeout(this.timer);
    this.shutdown.abort();
    for (const controller of this.controllers.values()) controller.abort();
    this.remotePending.clear(); this.pending.clear();
  }
  private topicStatus(root: string, state: State): FeedbackTopicClassification {
    const pendingCount = state.publications.filter(needsFeedbackTopic).length;
    const status = this.topicStates.get(root);
    if (status && (status.state !== 'success' || !pendingCount)) return { ...status, pendingCount };
    return { state: 'idle', pendingCount, message: '', updatedAt: null };
  }
  async classifyTopics(project: string, input: { retry?: boolean } = {}): Promise<FeedbackTopicClassification> {
    if (input.retry !== undefined && typeof input.retry !== 'boolean') throw new Error('选题归类参数无效');
    const root = await this.root(project);
    const state = await this.load(root);
    if (this.stopped) throw new Error('反馈服务正在关闭');
    const status = this.topicStatus(root, state);
    if (status.state === 'running' || (status.state === 'failed' && (!input.retry || status.retryBlocked))) return status;
    const candidates = state.publications.filter(needsFeedbackTopic).map(item => item.id);
    if (!candidates.length) return status;
    const classifier = this.options.classifyTopics;
    const updatedAt = new Date().toISOString();
    if (!classifier) {
      const unavailable = { state: 'failed' as const, updatedAt, message: '工作台未接入 AI 选题服务' };
      this.topicStates.set(root, unavailable);
      return { ...unavailable, pendingCount: candidates.length };
    }
    const running = { state: 'running' as const, updatedAt, message: '正在归类作品选题' };
    this.topicStates.set(root, running);
    void this.runTopicClassification(project, root, candidates, classifier);
    return { ...running, pendingCount: candidates.length };
  }
  private async runTopicClassification(project: string, root: string, candidates: string[], classifier: FeedbackTopicClassifier) {
    const shutdown = this.shutdown.signal;
    let failure: string | undefined;
    let retryBlocked = false;
    try {
      for (let offset = 0; offset < candidates.length; offset += TOPIC_BATCH_SIZE) {
        shutdown.throwIfAborted();
        if (await this.root(project) !== root) throw new Error('项目目录已变化，请刷新后重试');
        const ids = new Set(candidates.slice(offset, offset + TOPIC_BATCH_SIZE));
        const state = await this.load(root);
        const items = state.publications.filter(item => ids.has(item.id) && needsFeedbackTopic(item)).map(({ id, title }) => ({ id, title }));
        if (!items.length) continue;
        const existingTopics = [...new Set(state.publications.map(item => item.topic.trim()).filter(Boolean))].slice(0, 100);
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), 120_000);
        timer.unref?.();
        const signal = AbortSignal.any([shutdown, deadline.signal]);
        const stopping = () => this.topicStates.set(root, { state:'running', message: shutdown.aborted ? '正在停止 AI 选题归类' : 'AI 选题归类超时，正在停止上次归类', updatedAt:new Date().toISOString() });
        signal.addEventListener('abort', stopping, { once:true });
        const interruptedMessage = () => shutdown.aborted ? 'AI 选题归类已停止' : 'AI 选题归类超时，请重试';
        let output: unknown;
        try {
          if (!signal.aborted) output = await classifier({ items, existingTopics, signal });
        } catch (error) {
          retryBlocked = (error as {code?:unknown} | null)?.code === 'BACKGROUND_STOP_UNCONFIRMED';
          throw new Error(retryBlocked ? 'AI 选题归类停止状态未确认，请重新打开工作台后再试' : signal.aborted ? interruptedMessage() : 'AI 未能完成选题归类，请检查 AI 连接后重试');
        } finally {
          clearTimeout(timer);
          signal.removeEventListener('abort', stopping);
        }
        if (signal.aborted) throw new Error(interruptedMessage());
        const topics = validateFeedbackTopics(items, output);
        const titles = new Map(items.map(item => [item.id, item.title]));
        await this.change(project, (current, currentRoot) => {
          shutdown.throwIfAborted();
          if (currentRoot !== root) throw new Error('项目目录已变化，请刷新后重试');
          for (const item of current.publications) {
            if (titles.get(item.id) !== item.title || !needsFeedbackTopic(item)) continue;
            item.topic = topics.get(item.id)!;
            item.topicSource = 'ai';
            item.topicInputHash = topicInputHash(item.title);
          }
        });
      }
    } catch (error) {
      failure = shutdown.aborted && !retryBlocked ? 'AI 选题归类已停止' : error instanceof Error ? error.message : 'AI 选题归类未完成，请重试';
    }
    this.topicStates.set(root, { state: failure ? 'failed' : 'success', message: failure ?? 'AI 选题归类完成', updatedAt: new Date().toISOString(), ...(retryBlocked ? {retryBlocked:true} : {}) });
  }
  async view(project: string) {
    const root = await this.root(project), state = await this.load(root);
    const historyByPublication=new Map<string,FeedbackSnapshot[]>();
    for(const snapshot of state.snapshots){const history=historyByPublication.get(snapshot.publicationId)??[];history.push(snapshot);historyByPublication.set(snapshot.publicationId,history);}
    const publications = state.publications.map(p => {
      const history = (historyByPublication.get(p.id)??[]).sort((a,b) => a.observedAt.localeCompare(b.observedAt) || a.importedAt.localeCompare(b.importedAt));
      return { ...p, history, latest: history.filter(s => s.basis === 'lifetime').at(-1) ?? null };
    });
    const publicationsByAccount=new Map<string,typeof publications>();
    for(const publication of publications){const items=publicationsByAccount.get(publication.accountId)??[];items.push(publication);publicationsByAccount.set(publication.accountId,items);}
    const summaries = state.accounts.map(account => {
      const items = publicationsByAccount.get(account.id)??[];
      const metrics = Object.fromEntries(METRIC_KEYS.filter(k => k !== 'avgWatchSeconds').map(key => {
        const values = items.map(p => p.latest?.metrics[key]).filter((m): m is NonNullable<typeof m> => !!m && m.value !== null);
        return [key, { value: values.length ? values.reduce((sum,m) => sum + m.value!,0) : null, known: values.length, total: items.length, exact: values.every(m => m.exact) }];
      })) as Record<Exclude<MetricKey, 'avgWatchSeconds'>, { value: number | null; known: number; total: number; exact: boolean }>;
      return { account, publicationCount: items.length, latestObservedAt: items.flatMap(p => p.history.map(s => s.observedAt)).sort().at(-1) ?? null, metrics };
    });
    const snapshotCount = state.snapshots.length;
    return { accounts: state.accounts, publications, summaries, snapshotCount, collectionPlans: state.collectionPlans ?? [],
      storage: { snapshotCount, snapshotLimit: SNAPSHOT_LIMIT, nearLimit: snapshotCount >= SNAPSHOT_LIMIT * .9 },
      topicClassification: this.topicStatus(root, state) };
  }
  async platformTrend(project: string, input: Omit<PlatformTrendInput, 'accountName' | 'signal'> & { accountId?: string; accountIds?: string[] }, requestSignal?: AbortSignal) {
    const startedAt = Date.now();
    const cancelled = new Error('平台趋势查询已取消');
    const timeout = new Error('平台趋势读取超时，请缩小日期或账号范围后重试');
    const deadline = new AbortController();
    const requestTimer = setTimeout(() => deadline.abort(timeout), TREND_TIMEOUT);
    requestTimer.unref?.();
    const requestAbort = () => deadline.abort(cancelled);
    requestSignal?.addEventListener('abort', requestAbort, { once: true });
    if (requestSignal?.aborted) requestAbort();
    const signal = AbortSignal.any([deadline.signal, this.shutdown.signal]);
    try {
      signal.throwIfAborted();
      const query = { platform: input.platform, startDate: input.startDate, endDate: input.endDate };
      platformTrendRange(query);
      const ids = new Set(feedbackAccountIds(input));
      const root = await waitForFeedback(this.root(project), signal);
      const state = await waitForFeedback(this.load(root), signal);
      const accounts = state.accounts.filter(account => account.platform === input.platform && (!ids.size || ids.has(account.id)));
      if (!accounts.length || (ids.size && ids.size !== accounts.length)) throw new Error('所选平台或账号不属于当前项目');
      signal.throwIfAborted();
      const key = JSON.stringify([project, root, query, accounts.map(account => account.id).sort()]);
      let flight = this.trendFlights.get(key);
      if (!flight) {
        const controller = new AbortController();
        const remaining = Math.max(0, TREND_TIMEOUT - (Date.now() - startedAt));
        const timer = setTimeout(() => controller.abort(timeout), remaining);
        timer.unref?.();
        const shared = AbortSignal.any([controller.signal, this.shutdown.signal]);
        const work = waitForFeedback(this.readPlatformTrend(query, accounts, shared), shared).catch(error => {
          controller.abort(cancelled);
          throw error;
        }).finally(() => {
          clearTimeout(timer);
          if (this.trendFlights.get(key)?.controller === controller) this.trendFlights.delete(key);
        });
        flight = { controller, work, subscribers: 0 };
        this.trendFlights.set(key, flight);
      }
      flight.subscribers++;
      try { return await waitForFeedback(flight.work, signal); }
      finally {
        if (--flight.subscribers === 0 && this.trendFlights.get(key) === flight) {
          this.trendFlights.delete(key);
          flight.controller.abort(cancelled);
        }
      }
    } catch (error) {
      if (this.shutdown.signal.aborted) throw new Error('平台趋势查询已停止');
      throw error;
    } finally {
      clearTimeout(requestTimer);
      requestSignal?.removeEventListener('abort', requestAbort);
    }
  }
  private async readPlatformTrend(query: PlatformTrendInput, accounts: FeedbackAccount[], signal: AbortSignal) {
    const source=this.options.yixiaoer;
    if(!source?.fetchIncrements)throw new Error('当前服务尚未接入平台历史，请更新工作台');
    const request = (accountName?: string) => this.sourceSlot(async () => {
      signal.throwIfAborted();
      return source.fetchIncrements!({ ...query, ...(accountName === undefined ? {} : { accountName }), signal });
    });
    // Resolve current platform names by stable ID; local names are only display aliases.
    const overview=await request();
    const byId=new Map(overview.accounts.map(a=>[a.id,a]));
    if(byId.size!==overview.accounts.length)throw new Error('平台返回了重复账号，无法确认统计范围');
    const selected=accounts.map(account=>{
      const remote=byId.get(account.platformAccountId);
      if(!remote)throw new Error('平台未返回所选账号，请检查账号标识、平台状态或日期范围');
      return remote;
    });
    if(selected.length===overview.accounts.length)return overview;
    const results:PlatformTrend[]=[];
    // The upstream endpoint only accepts a name search. Check each result's ID
    // before summing a project subset; never subtract unrelated account totals.
    for(let offset=0;offset<selected.length;offset+=2){
      const batch=await Promise.all(selected.slice(offset,offset+2).map(async account=>{
        const result=await request(account.name);
        if(result.accounts.length!==1||result.accounts[0]!.id!==account.id)throw new Error('平台名称查询存在同名或范围不符，无法确认账号归属');
        return result;
      }));
      results.push(...batch);
    }
    const dates=[...new Set(results.flatMap(r=>r.points.map(p=>p.date)))].sort();
    const series=results.map(r=>new Map(r.points.map(p=>[p.date,p])));
    const points=dates.map(date=>{
      const sum=(key:Exclude<keyof PlatformTrend['points'][number],'date'>)=>{
        const values=series.map(s=>s.get(date)?.[key]);
        return values.some(v=>v===null||v===undefined)?null:(values as number[]).reduce((a,b)=>a+b,0);
      };
      return {date,views:sum('views'),likes:sum('likes'),saves:sum('saves'),comments:sum('comments'),followers:sum('followers'),publications:sum('publications')};
    });
    return {startDate:query.startDate,endDate:query.endDate,observedAt:new Date().toISOString(),accounts:selected,points};
  }
}
type CurrentFeedbackView = Awaited<ReturnType<OperationsFeedbackService['view']>>;
type FeedbackViewStatus = Pick<CurrentFeedbackView, 'storage' | 'topicClassification'>;
export type FeedbackView = Omit<CurrentFeedbackView, keyof FeedbackViewStatus> & Partial<FeedbackViewStatus>;
