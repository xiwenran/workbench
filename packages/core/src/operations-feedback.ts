import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { METRIC_KEYS, boundedText, timestamp, parseFeedbackImport, inspectFeedbackTable, feedbackDigest,
  type Metrics, type MetricKey, type FeedbackImportInput, type ParsedFeedbackImport } from './operations-feedback-import.js';

export type FeedbackPlatform = 'xhs' | 'douyin' | 'x';
export interface FeedbackAccount { id: string; name: string; platform: FeedbackPlatform; platformAccountId: string; createdAt: string }
export interface FeedbackPublication { id: string; accountId: string; platformPostId: string; title: string; url: string | null; publishedAt: string | null; topic: string; createdAt: string }
export interface FeedbackSnapshot { id: string; publicationId: string; observedAt: string; importedAt: string; basis: 'lifetime' | 'period'; periodStart: string | null; periodEnd: string | null; metrics: Metrics; source: { kind: 'file'; fileName: string; digest: string } }
interface State { version: 1; accounts: FeedbackAccount[]; publications: FeedbackPublication[]; snapshots: FeedbackSnapshot[]; imports: string[] }
export interface FeedbackPreview extends ParsedFeedbackImport { token: string; accountId: string; expiresAt: string; duplicate: boolean }
interface Pending { projectRoot: string; accountId: string; parsed: ParsedFeedbackImport; expires: number }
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
    fd=os.open('state.json',os.O_RDONLY|os.O_NOFOLLOW,dir_fd=directory)
    with os.fdopen(fd,'rb') as source:
     st=os.fstat(source.fileno())
     if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_size>30000000: raise RuntimeError('反馈记录文件异常')
     content=source.read(30000001)
     if len(content)>30000000: raise RuntimeError('反馈记录超过容量限制')
   except FileNotFoundError: pass
   digest=hashlib.sha256(content).hexdigest() if content is not None else None
   if p['operation']=='read': print(json.dumps({'found':content is not None,'content':content.decode('utf-8') if content is not None else None,'digest':digest},ensure_ascii=False))
   else:
    if digest!=p.get('expected'): raise RuntimeError('记录已被另一处更新，请刷新后重试')
    encoded=p['content'].encode('utf-8')
    if len(encoded)>30000000: raise RuntimeError('反馈记录超过容量限制')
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
async function directoryIO(root: string, operation: 'read' | 'write', content?: string, expected?: string | null): Promise<{ found?: boolean; content?: string; digest?: string | null; written?: boolean }> {
  if (process.platform === 'win32') throw new Error('Windows 的反馈安全目录读写尚未验收，请暂用已验证的 macOS 环境');
  return new Promise((resolve,reject) => {
    const child = spawn('/usr/bin/python3',['-I','-c',DIRECTORY_IO],{ stdio:['pipe','pipe','pipe'], env:{ PATH:'/usr/bin:/bin',LANG:'C.UTF-8' } });
    let output = '', failure = '', bytes = 0;
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    const timer = setTimeout(()=>child.kill(),15_000);
    child.on('error',()=>{ clearTimeout(timer);reject(new Error('安全目录读写环境不可用，请检查本机 Python 运行资源')); });
    child.stdout.on('data',(part:string)=>{ bytes+=Buffer.byteLength(part);if(bytes>65_000_000)child.kill();else output+=part; });
    child.stderr.on('data',(part:string)=>{ if(failure.length<4000)failure+=part; });
    child.on('close',code=>{ clearTimeout(timer);if(code!==0){reject(new Error(failure.includes('记录已被另一处更新')?'记录已被另一处更新，请刷新后重试':'当前项目目录或反馈文件无法安全读写'));return;}try{resolve(JSON.parse(output));}catch{reject(new Error('安全目录读写未返回有效结果'));} });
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
  constructor(private options: { projectPath(id: string): Promise<string> }) {}
  private async root(project: string, create = false) {
    boundedText(project, '项目', 128);
    const owner = await realpath(await this.options.projectPath(project));
    const dir = path.join(owner, 'operations-feedback');
    try { const stat = await lstat(dir); if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(dir) !== dir) throw new Error('反馈目录不是当前项目中的普通目录'); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    return dir;
  }
  private async readState(root: string): Promise<{ state: State; digest: string | null }> {
      const result = await directoryIO(root,'read');
      if (!result.found) return { state:empty(),digest:null };
      const state = JSON.parse(result.content!) as State;
      if (state.version !== 1 || ![state.accounts, state.publications, state.snapshots, state.imports].every(Array.isArray)) throw new Error('反馈记录格式无效');
      if (state.accounts.some(a => !a || !platforms.includes(a.platform) || typeof a.id !== 'string') || state.publications.some(p => !p || !state.accounts.some(a => a.id === p.accountId)) || state.snapshots.some(s => !s || !s.metrics || !state.publications.some(p => p.id === s.publicationId))) throw new Error('反馈记录归属损坏');
      return {state,digest:result.digest!};
  }
  private async load(root: string): Promise<State> { return (await this.readState(root)).state; }
  private async change<T>(project: string, action: (state: State, root: string) => T | Promise<T>): Promise<T> {
    const root = await this.root(project, true), previous = this.locks.get(root) ?? Promise.resolve();
    const work = previous.catch(() => undefined).then(async () => {
      await this.root(project, true);
      const loaded = await this.readState(root), state = loaded.state, result = await action(state, root);
      const json = JSON.stringify(state, null, 2);
      if (Buffer.byteLength(json) > 30_000_000) throw new Error('当前项目反馈记录已达容量上限');
      await directoryIO(root,'write',json,loaded.digest);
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
      const publication = { id: randomUUID(), accountId: account.id, platformPostId: postId, title, url,
        publishedAt: input.publishedAt ? timestamp(input.publishedAt, '发布时间') : null, topic: input.topic ? boundedText(input.topic, '选题', 100) : '', createdAt: new Date().toISOString() };
      state.publications.push(publication); return publication;
    });
  }
  async inspect(project: string, input: { text: string; format: 'csv' | 'json' }) {
    await this.root(project); const table = inspectFeedbackTable(input);
    return { columns: table.columns, suggestedMapping: table.suggestedMapping, rowCount: table.rows.length };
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
    const root = await this.root(project), pending = this.pending.get(token);
    if (!pending || pending.expires < Date.now() || pending.projectRoot !== root) throw new Error('导入预览已过期或不属于当前项目，请重新预览');
    const result = await this.change(project, state => {
      const account = state.accounts.find(a => a.id === pending.accountId); if (!account) throw new Error('账号不存在');
      const batchKey = `${account.id}:${pending.parsed.digest}`;
      if (state.imports.includes(batchKey)) return { duplicate: true, imported: 0 };
      if (state.snapshots.length + pending.parsed.rows.length > 20_000) throw new Error('当前项目最多保存两万条反馈记录');
      for (const row of pending.parsed.rows) {
        let publication = state.publications.find(p => p.accountId === account.id && p.platformPostId === row.platformPostId);
        if (!publication) { publication = { id: randomUUID(), accountId: account.id, platformPostId: row.platformPostId, title: row.title, url: row.url, publishedAt: row.publishedAt, topic: '', createdAt: new Date().toISOString() }; state.publications.push(publication); }
        state.snapshots.push({ id: randomUUID(), publicationId: publication.id, observedAt: pending.parsed.observedAt, importedAt: new Date().toISOString(),
          basis: pending.parsed.basis, periodStart: pending.parsed.periodStart, periodEnd: pending.parsed.periodEnd, metrics: row.metrics,
          source: { kind: 'file', fileName: pending.parsed.fileName, digest: pending.parsed.digest } });
      }
      state.imports.push(batchKey); return { duplicate: false, imported: pending.parsed.rows.length };
    });
    this.pending.delete(token); return result;
  }
  async view(project: string) {
    const state = await this.load(await this.root(project));
    const publications = state.publications.map(p => {
      const history = state.snapshots.filter(s => s.publicationId === p.id).sort((a,b) => a.observedAt.localeCompare(b.observedAt) || a.importedAt.localeCompare(b.importedAt));
      return { ...p, history, latest: history.filter(s => s.basis === 'lifetime').at(-1) ?? null };
    });
    const summaries = state.accounts.map(account => {
      const items = publications.filter(p => p.accountId === account.id);
      const metrics = Object.fromEntries(METRIC_KEYS.filter(k => k !== 'avgWatchSeconds').map(key => {
        const values = items.map(p => p.latest?.metrics[key]).filter((m): m is NonNullable<typeof m> => !!m && m.value !== null);
        return [key, { value: values.length ? values.reduce((sum,m) => sum + m.value!,0) : null, known: values.length, total: items.length, exact: values.every(m => m.exact) }];
      })) as Record<Exclude<MetricKey, 'avgWatchSeconds'>, { value: number | null; known: number; total: number; exact: boolean }>;
      return { account, publicationCount: items.length, latestObservedAt: items.flatMap(p => p.history.map(s => s.observedAt)).sort().at(-1) ?? null, metrics };
    });
    return { accounts: state.accounts, publications, summaries, snapshotCount: state.snapshots.length };
  }
}
export type FeedbackView = Awaited<ReturnType<OperationsFeedbackService['view']>>;
