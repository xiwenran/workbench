import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ResearchAccount } from './workspace.js';
import { readAuthorWorks, type AuthorWorksResponse } from './author-works.js';
import { AuthorWorksCache } from './author-works-cache.js';

export const topicPlatforms = ['douyin', 'xiaohongshu', 'bilibili', 'weibo'] as const;
export type TopicPlatform = typeof topicPlatforms[number];
export type CommentPlatform = 'douyin' | 'xiaohongshu';
export type CommentCursor = string | number;
export type TopicItem = { title: string; rank: number | null; hot: string | number | null; url: string | null };
type Board = { items: TopicItem[]; updatedAt: string | null; problem: string | null };
export type TopicsView = { boards: Record<TopicPlatform, Board>; refreshing: boolean; refreshProblem?: string };
export type CommentPage = {
  items: { text: string; author: string; likeCount: number | null; replyCount: number | null }[];
  nextCursor: CommentCursor | null; continuationUnknown: boolean;
};
type Trigger = 'user_initiated' | 'automated';
type Call = (args: string[], trigger: Trigger, signal: AbortSignal, timeoutMs?: number) => Promise<unknown>;
type Snapshot = { version: 1; lastSlot: string | null; boards: TopicsView['boards'] };
const run = promisify(execFile);
const unavailable = '易撰暂未返回可用数据，请稍后手动重试。';

function requestProblem(error: unknown): string {
  const failure = error as { code?: string; killed?: boolean; stderr?: string } | null;
  if (failure?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return '易撰返回的数据超过大小限制。';
  if (failure?.killed) return '易撰查询超时，请稍后重试。';
  if (failure?.code === 'ENOENT' || failure?.code === 'EACCES') return '本机运行环境无法启动易撰 CLI。';
  const detail = failure?.stderr?.trim() ?? '';
  if (/^(?:未找到配置文件|配置文件必须包含)/.test(detail))
    return '易撰配置缺失或无法读取，请在本机运行 yizhuan doctor 检查。';
  const status = /^请求失败 HTTP (\d{3})\b/.exec(detail)?.[1];
  if (status?.startsWith('5')) return `易撰服务暂时不可用（HTTP ${status}），请稍后重试。`;
  if (status) return `易撰查询失败（HTTP ${status}），请在本机运行 yizhuan doctor 检查。`;
  if (detail === 'fetch failed') return '暂时无法连接易撰，请检查网络后重试。';
  return unavailable;
}

export function localYizhuan(node: string): Call {
  return async (args, trigger, signal, timeoutMs = 15_000) => {
    signal.throwIfAborted();
    const root = path.join(homedir(), '.local', 'share', 'yizhuan-cli');
    const entry = await realpath(path.join(homedir(), '.local', 'bin', 'yizhuan')).catch(() => null);
    if (!entry || !/^\d+\.\d+\.\d+[\\/]src[\\/]index\.js$/.test(path.relative(root, entry)))
      throw new Error('本机易撰未就绪，请检查已安装的易撰 CLI。');
    try {
      const { stdout } = await run(node, [entry, ...args], {
        encoding: 'utf8', maxBuffer: 1_048_576, timeout: timeoutMs, killSignal: 'SIGKILL', signal,
        env: { ELECTRON_RUN_AS_NODE: '1', YIZHUAN_TRIGGER: trigger, YIZHUAN_TELEMETRY: '0' },
      });
      return JSON.parse(stdout);
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(requestProblem(error));
    }
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function label(value: unknown, limit: number): string {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}
function metric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}
function sourceUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2000) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}
function itemsOf(result: unknown) {
  const value = record(result);
  const data = record(value?.data);
  if (value?.status === 'unsupported') throw new Error('易撰当前未开放所选平台的这项数据。');
  if (value?.status === 'error') {
    const code = record(value.error)?.code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,48}$/.test(code))
      throw new Error(`易撰查询失败（${code}），请稍后重试。`);
    throw new Error(unavailable);
  }
  if (value?.status === 'empty' && (data?.items === undefined || Array.isArray(data.items) && !data.items.length))
    return { items: [] as unknown[], data };
  if (!Array.isArray(data?.items) || ![undefined, 'ok', 'success'].includes(value?.status as string | undefined))
    throw new Error(unavailable);
  return { items: data.items as unknown[], data };
}
function topicItems(items: unknown[]): TopicItem[] {
  return items.slice(0, 100).map(value => {
    const row = record(value);
    const title = label(row?.title ?? row?.name, 300);
    if (!title) throw new Error('易撰返回的榜单条目不完整。');
    return { title, rank: metric(row?.rank), hot: metric(row?.hot) ?? (label(row?.hot, 60) || null), url: sourceUrl(row?.url ?? row?.link) };
  });
}
function cursorValue(value: unknown): value is CommentCursor {
  return typeof value === 'string' && value.length > 0 && value.length <= 1000 ||
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function workId(platform: CommentPlatform, input: string): string {
  const isXhs = platform === 'xiaohongshu';
  const id = isXhs ? /^[a-f0-9]{24}$/i : /^\d{10,25}$/;
  const value = input.trim();
  if (id.test(value)) return isXhs ? value.toLowerCase() : value;
  const url = sourceUrl(value);
  if (url) {
    const { hostname, pathname, port } = new URL(url);
    const hosts = isXhs ? ['www.xiaohongshu.com', 'xiaohongshu.com'] : ['www.douyin.com', 'douyin.com', 'www.iesdouyin.com', 'iesdouyin.com'];
    const route = isXhs ? /^\/(?:explore|discovery\/item)\/([a-f0-9]{24})\/?$/i :
      /^\/(?:share\/)?(?:video|note|slides)\/(\d{10,25})\/?$/;
    const match = route.exec(pathname);
    if (hosts.includes(hostname) && !port && match) return match[1]!.toLowerCase();
  }
  throw new Error('请输入所选平台的作品编号，或带作品编号的完整链接。');
}

function emptySnapshot(): Snapshot {
  const board = (): Board => ({ items: [], updatedAt: null, problem: null });
  return { version: 1, lastSlot: null, boards: { douyin: board(), xiaohongshu: board(), bilibili: board(), weibo: board() } };
}

export class YizhuanTopics {
  private pending?: Promise<TopicsView>;
  private timer?: ReturnType<typeof setInterval>;
  private readonly shutdown = new AbortController();
  private lastTick?: string;
  private retryAfter = 0;
  private refreshProblem?: string;
  private readonly authorCache: AuthorWorksCache;
  private readonly authorRefreshes = new Map<string, Promise<AuthorWorksResponse>>();

  constructor(private readonly file: string, private readonly call: Call, private readonly now = Date.now) {
    this.authorCache = new AuthorWorksCache(path.join(path.dirname(file), 'content-radar-author-works'));
  }

  cachedAuthorWorks(account: ResearchAccount) {
    return this.authorCache.read(account);
  }

  refreshAuthorWorks(account: ResearchAccount): Promise<AuthorWorksResponse> {
    const key = this.authorCache.key(account);
    const inProgress = this.authorRefreshes.get(key);
    if (inProgress) return inProgress;
    const refresh = this.fetchAuthorWorks(account).finally(() => this.authorRefreshes.delete(key));
    this.authorRefreshes.set(key, refresh);
    return refresh;
  }

  private async fetchAuthorWorks(account: ResearchAccount): Promise<AuthorWorksResponse> {
    const timeout = AbortSignal.timeout(45_000);
    const signal = AbortSignal.any([this.shutdown.signal, timeout]);
    try {
      const monitorTimeout = AbortSignal.timeout(18_000);
      const monitorSignal = AbortSignal.any([signal, monitorTimeout]);
      let monitorNote = '易撰账号监控尚未返回该账号近 14 天的动态。';
      let monitorFailed = false;
      const monitored = await readAuthorWorks(account, this.now(), async query => {
        monitorSignal.throwIfAborted();
        const response = await this.call(['execute', '--ability', 'radar', '--params', JSON.stringify(query)], 'user_initiated', monitorSignal, 15_000);
        monitorSignal.throwIfAborted();
        const page = itemsOf(response);
        return { ...page, fetchedAt: page.data?.fetchedAt };
      }, 'monitor').catch(error => {
        signal.throwIfAborted();
        monitorFailed = true;
        monitorNote = '易撰账号监控读取失败。' + (monitorTimeout.aborted ? '查询超时。' : error instanceof Error ? error.message : unavailable);
        return null;
      });
      if (monitored?.items.length) return await this.authorCache.save(account, monitored);

      const works = await readAuthorWorks(account, this.now(), async query => {
        signal.throwIfAborted();
        const response = await this.call(['query', '--json', JSON.stringify({ ...query, forceRefresh: true })], 'user_initiated', signal, 25_000);
        signal.throwIfAborted();
        return { ...itemsOf(response), fetchedAt: record(response)?.fetchedAt };
      });
      signal.throwIfAborted();
      if (monitorFailed && !works.items.length) throw new Error(monitorNote);
      return await this.authorCache.save(account, { ...works, monitorNote });
    } catch (error) {
      if (timeout.aborted && signal.reason === timeout.reason) throw new Error('易撰读取近期作品超时，请刷新作品后重试。');
      throw error;
    }
  }

  private async load(): Promise<Snapshot> {
    const raw = await readFile(this.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw new Error('本机热点记录暂时无法读取。');
    });
    if (raw === null) return emptySnapshot();
    try {
      const saved = JSON.parse(raw) as Snapshot;
      if (saved.version !== 1 || saved.lastSlot !== null && !/^\d{4}-\d{2}-\d{2}T(?:08|20)$/.test(saved.lastSlot)) throw new Error();
      const result = emptySnapshot();
      result.lastSlot = saved.lastSlot;
      for (const platform of topicPlatforms) {
        const board = saved.boards[platform];
        if (!Array.isArray(board.items) || board.updatedAt !== null && !Number.isFinite(Date.parse(board.updatedAt))) throw new Error();
        result.boards[platform] = { items: topicItems(board.items), updatedAt: board.updatedAt, problem: label(board.problem, 150) || null };
      }
      return result;
    } catch { throw new Error('本机热点记录格式异常。'); }
  }

  private async save(snapshot: Snapshot) {
    const temporary = this.file + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify(snapshot), { flag: 'wx', mode: 0o600 });
      await rename(temporary, this.file);
    } catch {
      await unlink(temporary).catch(() => {});
      throw new Error('本机热点记录未能保存。');
    }
  }

  async view(): Promise<TopicsView> {
    return { boards: (await this.load()).boards, refreshing: !!this.pending, refreshProblem: this.refreshProblem };
  }

  refresh(slot?: string): Promise<TopicsView> {
    if (this.pending) return this.pending;
    this.pending = this.update(slot).then(view => {
      this.refreshProblem = undefined;
      return view;
    }, (error: unknown) => {
      if (!this.shutdown.signal.aborted) this.refreshProblem = error instanceof Error ? error.message : unavailable;
      throw error;
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async update(slot?: string): Promise<TopicsView> {
    const snapshot = await this.load();
    const signal = this.shutdown.signal;
    signal.throwIfAborted();
    if (slot && snapshot.lastSlot && snapshot.lastSlot >= slot) return { boards: snapshot.boards, refreshing: false };
    for (const platform of topicPlatforms) {
      signal.throwIfAborted();
      try {
        const query = { intent: 'hot_topics', scope: 'platform', platform, timeRange: 'today', ...(!slot ? { forceRefresh: true } : {}) };
        const result = await this.call(['query', '--json', JSON.stringify(query)], slot ? 'automated' : 'user_initiated', signal);
        const response = record(result);
        const fetchedAt = response?.fetchedAt;
        const updatedAt = typeof fetchedAt === 'string' && Number.isFinite(Date.parse(fetchedAt))
          ? new Date(fetchedAt).toISOString() : new Date(this.now()).toISOString();
        snapshot.boards[platform] = { items: topicItems(itemsOf(result).items), updatedAt, problem: null };
      } catch (error) {
        signal.throwIfAborted();
        snapshot.boards[platform].problem = error instanceof Error ? error.message : unavailable;
      }
    }
    signal.throwIfAborted();
    if (slot) snapshot.lastSlot = slot;
    await this.save(snapshot);
    return { boards: snapshot.boards, refreshing: false };
  }

  runDue(): Promise<TopicsView> | undefined {
    const china = new Date(this.now() + 8 * 60 * 60 * 1000);
    const hour = china.getUTCHours();
    if (this.shutdown.signal.aborted || hour < 8 || this.pending || this.now() < this.retryAfter) return;
    const slot = china.toISOString().slice(0, 11) + (hour < 20 ? '08' : '20');
    if (this.lastTick && this.lastTick >= slot) return;
    return this.refresh(slot).then(view => {
      this.lastTick = slot;
      return view;
    }, (error: unknown) => {
      this.retryAfter = this.now() + 5 * 60_000;
      throw error;
    });
  }

  startScheduler() {
    if (this.timer || this.shutdown.signal.aborted) return;
    const tick = () => {
      void this.runDue()?.catch((error: unknown) => {
        if (!this.shutdown.signal.aborted) console.warn('热点定时更新未完成。', error instanceof Error ? error.message : unavailable);
      });
    };
    tick();
    this.timer = setInterval(tick, 30_000);
    this.timer.unref();
  }

  dispose() {
    clearInterval(this.timer);
    this.shutdown.abort();
  }

  async comments(platform: CommentPlatform, input: string, cursor?: CommentCursor, requestSignal?: AbortSignal): Promise<CommentPage> {
    if ((platform !== 'douyin' && platform !== 'xiaohongshu') || typeof input !== 'string' || input.length > 2000 ||
      (cursor !== undefined && !cursorValue(cursor))) throw new Error('评论查询参数无效。');
    const params = { mode: 'comments', platform, workId: workId(platform, input), count: 20, cursor };
    const signal = requestSignal ? AbortSignal.any([requestSignal, this.shutdown.signal]) : this.shutdown.signal;
    signal.throwIfAborted();
    const result = await this.call(['execute', '--ability', 'works', '--params', JSON.stringify(params)], 'user_initiated', signal);
    signal.throwIfAborted();
    const { items, data } = itemsOf(result);
    const next = data?.cursor;
    const nextCursor = data?.hasMore === true && cursorValue(next) && String(next) !== String(cursor) ? next : null;
    return {
      items: items.slice(0, 50).map(item => {
        const row = record(item);
        const text = label(row?.text, 4000);
        if (!text) throw new Error('易撰返回的评论条目不完整。');
        return { text, author: label(record(row?.user)?.nickname ?? record(row?.user)?.name ?? row?.user, 100),
          likeCount: metric(row?.likeCount), replyCount: metric(row?.replyCount) };
      }),
      nextCursor, continuationUnknown: data?.hasMore === true && nextCursor === null,
    };
  }
}
