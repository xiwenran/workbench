import { randomUUID } from 'node:crypto';
import { mkdir, lstat, realpath, readFile, writeFile, rename, readdir } from 'node:fs/promises';
import path from 'node:path';
import { saveObservation, productTarget } from './research.js';
import { resolveAccountUrl, type NativeOptions, type NativePlatform } from './native.js';
import { compareNativeSamples } from './native-compare.js';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { downloadMedia, maxVideoBytes, maxBatchBytes, downloadLinks, youtubeVideoId, youtubeVideoUrl, youtubeIdPattern, type DownloadResult } from './downloads.js';
import { youtubeReservation, youtubeFileTypes, type YoutubeDownload } from './youtube-download.js';
import { collectDownload } from './download-sources.js';
import { ResearchRuntimeError, withoutMediaAddresses, type ResearchCollector, type CollectorState } from './open-source.js';

export type ResearchSource = 'link' | 'downloads' | NativePlatform;
export const RESEARCH_CONVERSATION_OPERATIONS = ['list_accounts', 'add_account', 'list_jobs', 'get_job', 'start_collection', 'environment', 'device'] as const;
export interface ResearchComment { author: string; text: string; time: string | null; id?: string; parentId?: string | null; replies?: ResearchComment[] | null }
export interface ResearchCommentProgress { pages: number; requests: number; stopReason: string }
export interface ResearchCommentCoverage { main: ResearchCommentProgress; replies: Array<ResearchCommentProgress & { parentId: string }>; skippedReplyGroups: number }
export interface ResearchItem { title: string; text: string; url: string | null; imageCount: number; comments: ResearchComment[];
  author?: string; likesRaw?: string | null; savesRaw?: string | null; commentsRaw?: string | null; publishedLabel?: string | null; commentCoverage?: ResearchCommentCoverage }
export interface ResearchAccount { id: string; projectId: string; name: string; platform: NativePlatform; url: string; createdAt: string }
interface IdentitySnapshot { source: string; target: string; observedAt: string; status: string; data: { items: Array<{ id?: string; identity?: string }> } }
export interface ResearchJob {
  id: string; projectId: string; source: ResearchSource; target: string; createdAt: string;
  status: 'running' | 'complete' | 'partial' | 'blocked' | 'failed' | 'unknown' | 'cancelled';
  title: string; message: string; warnings: string[]; items: ResearchItem[]; evidencePath?: string;
  accountId?: string; identitySnapshot?: IdentitySnapshot;
  diagnostic?: { code: string; evidenceDirectory?: string };
  downloads?: DownloadResult[];
  comparison?: { status: string; explanation: string; newlyObservedIds: string[] };
}
export interface ResearchEnvironment extends CollectorState {}
export interface ResearchInput { source: ResearchSource; input: string; maxPages?: number; accountId?: string }
interface Options extends NativeOptions {
  projectPath: (id: string) => Promise<string>;
  collector?: ResearchCollector;
  downloadYoutube?: (id: string, directory: string, signal: AbortSignal) => Promise<YoutubeDownload>;
}
const idPattern = /^[a-f0-9-]{36}$/;
const text = (v: unknown, limit = 100_000) => typeof v === 'string' ? v.slice(0, limit) : '';
const raw = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? String(v) : text(v, 80) || null;
function readableWarning(value: unknown) {
  const warning = text(value, 1000);
  if (warning.startsWith('只读取有限主页视口'))
    return '本次只读取部分作品和评论。缺少可靠作品编号时不判断新增；图片文字和折叠内容尚未读取。';
  return warning.replace(/login_required/g, '需要登录').replace(/verification_required/g, '需要平台验证')
    .replace(/app_not_responding/g, '应用无响应，请重启 App 后再试')
    .replace(/content_not_loaded/g, '页面内容尚未加载').replace(/unexpected_foreground/g, '页面已切换')
    .replace(/network_error/g, '网络异常').replace(/UiObjectNotFoundError/g, '页面控件未找到');
}
function cleanUrl(value: unknown): string | null {
  try {
    const u = new URL(String(value));
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return null;
    const videoId = youtubeVideoId(u);
    if (videoId) return youtubeVideoUrl(videoId);
    return u.origin + u.pathname;
  } catch { return null; }
}
function comments(rows: any, depth = 0, parent?: string): ResearchComment[] {
  if (!Array.isArray(rows)) return [];
  if (rows.length && depth > 8) throw new Error('评论回复层级异常');
  return (depth ? rows : rows.slice(0, 100)).map(row => {
    const id = typeof row?.id === 'string' && row.id ? row.id : undefined;
    const parentId = row?.parentId === null ? null : typeof row?.parentId === 'string' && row.parentId ? row.parentId : undefined;
    if (parent && parentId !== undefined && parentId !== parent) throw new Error('评论回复归属异常');
    if (row?.replies !== undefined && row.replies !== null && !Array.isArray(row.replies)) throw new Error('评论回复格式异常');
    return {
      author: text(row?.author ?? row?.user?.nickname, 120) || '未提供作者',
      text: text(row?.text, 8000) || '此条内容未取得文字',
      time: text(row?.publishedAt ?? row?.publishedLabel ?? row?.time, 120) || null,
      ...(id ? { id } : {}), ...(parentId !== undefined ? { parentId } : {}),
      ...(row?.replies === null ? { replies: null } : Array.isArray(row?.replies) ? { replies: comments(row.replies, depth + 1, id) } : {})
    };
  });
}
function commentCoverage(value: any, rows: any, stored = false): ResearchCommentCoverage {
  const progress = (row: any): ResearchCommentProgress => {
    const pages = stored ? row?.pages : Array.isArray(row?.pages) ? row.pages.length : undefined;
    if (!row || !Number.isSafeInteger(pages) || pages < 0 || !Number.isSafeInteger(row.requests) || row.requests < pages ||
      typeof row.stopReason !== 'string' || !row.stopReason || row.stopReason.length > 80) throw new Error('评论采集范围格式异常');
    return { pages, requests: row.requests, stopReason: row.stopReason };
  };
  const skipped = stored ? value?.skippedReplyGroups : value?.replyParentsSkipped;
  if (!value || !Array.isArray(value.replies) || !Number.isSafeInteger(skipped) || skipped < 0)
    throw new Error('评论采集范围格式异常');
  const ids = new Set<string>(), parents = new Set((Array.isArray(rows) ? rows : []).map(row => row?.id));
  return { main: progress(value.main), replies: value.replies.map((row: any) => {
    if (typeof row?.parentId !== 'string' || !row.parentId || ids.has(row.parentId) || !parents.has(row.parentId)) throw new Error('评论采集范围归属异常');
    ids.add(row.parentId); return { parentId: row.parentId, ...progress(row) };
  }), skippedReplyGroups: skipped };
}
export function researchItems(record: any): ResearchItem[] {
  const data = record?.data ?? {};
  if (String(record?.source).startsWith('opensource-') && record.kind === 'profile')
    return (Array.isArray(data.items) ? data.items : []).map((item: any) => ({ title: text(item.title, 400) || '账号作品', text: text(item.text),
      url: cleanUrl(item.url), imageCount: Number.isSafeInteger(item.imageCount) ? item.imageCount : 0, author: text(item.author, 120),
      publishedLabel: text(item.publishedAt, 120) || null, likesRaw: raw(item.likes), commentsRaw: raw(item.commentsCount), comments: comments(item.comments) }));
  if (String(record?.source).startsWith('native-')) {
    const profileNameRow = (data.profile?.rows ?? []).find((row: any) => /，复制名字$/.test(text(row.description)));
    const profileName = text(profileNameRow?.text || text(profileNameRow?.description).replace(/，复制名字$/, ''), 120);
    return (Array.isArray(data.items) ? data.items : []).filter((item: any) => item.detailRead).map((item: any) => {
      const caption = text(item.card?.description, 400).replace(/^(笔记|视频),/, '').split(',来自')[0]!;
      const screens = (item.screens ?? []).filter((screen: any) => ['detail', 'detail-scrolled'].includes(screen.phase));
      const lines = new Set<string>();
      const descriptions: string[] = [];
      for (const screen of screens) for (const row of screen.rows ?? []) {
        descriptions.push(text(row.description, 500));
        const value = text(row.text, 8000);
        if (value.length > 15 && !/^(Log in|I have read)/.test(value)) lines.add(value);
      }
      const metric = (pattern: RegExp) => descriptions.map(value => value.match(pattern)?.[1]).find(Boolean) || null;
      const title = /^点赞数/.test(caption) ? text([...lines][0], 100) || '账号作品' : caption || '账号作品';
      return { title, text: [...lines].join('\n\n'), url: cleanUrl(item.url), imageCount: 0,
        author: text(item.card?.description?.match(/,来自(.+),[^,]*$/)?.[1], 120) || profileName,
        likesRaw: metric(/(?:^点赞\s*|^Like\s*|喜欢)([\d.,万亿KkWw+]+)/),
        savesRaw: metric(/(?:收藏\s*|^Save\s*)([\d.,万亿KkWw+]+)/),
        commentsRaw: metric(/(?:^评论\s*|^Comments?\s*)([\d.,万亿KkWw+]+)/),
        publishedLabel: descriptions.find(value => value.startsWith('发布时间：')) || null,
        comments: comments(item.commentSamples) };
    });
  }
  if (record?.kind === 'product') {
    const p = data.product ?? {};
    const value = (v: unknown) => v === null || v === undefined || v === '' ? '未取得' : String(v);
    return [{ title: text(p.title) || '商品采集', text: [
      `所选规格：${value(p.selectedSpecification)}`, `展示价格：${value(p.prices?.highlighted?.value)}`,
      `到手价：${value(p.prices?.deal?.value)}`, `商品展示销量：${value(p.sales?.raw)}`,
      `近 30 天销量：${value(p.rolling30DaySales)}`, `店铺：${value(p.seller?.name)}`,
      `店铺展示销量：${value(p.seller?.salesRaw)}`
    ].join('\n'), url: cleanUrl(record.target),
      imageCount: (p.carouselImages?.length ?? 0) + (p.detailImages?.length ?? 0), comments: [] }];
  }
  if (record?.kind === 'profile') return [{ title: text(data.nickname) || '账号首屏资料',
    text: [text(data.description), ...(data.notes ?? []).map((n: any) => text(n.title))].filter(Boolean).join('\n'),
    url: cleanUrl(record.target), imageCount: 0, comments: [] }];
  return [{ title: text(data.title, 400) || '采集内容', text: text(data.text), url: cleanUrl(record?.target),
    imageCount: Array.isArray(data.images) ? data.images.length : 0, comments: comments(data.comments),
    ...(record?.source === 'douyin-original-share' && data.commentsCoverage !== undefined ? { commentCoverage: commentCoverage(data.commentsCoverage, data.comments) } : {}),
    author: text(data.author?.name, 120), likesRaw: raw(data.likesRaw), savesRaw: raw(data.collectsRaw),
    commentsRaw: raw(data.commentsCountRaw), publishedLabel: raw(data.publishedAt) }];
}

/** 项目目录内保存记录；界面、CLI 和后续工作台共用采集核心。 */
export class SocialResearchWorkspace {
  private active = new Map<string, { projectId: string; promise: Promise<void>; controller: AbortController }>();
  private starting = new Set<string>();
  private failures = new Map<string, ResearchJob>();
  private accountWrites = new Map<string, Promise<unknown>>();
  private nativeBusy = false;
  private disposed = false;
  private controller = new AbortController();
  constructor(private options: Options, private collectPublic = collectDownload, private saveMedia = downloadMedia,
    private collectMedia = collectDownload) {}

  private async root(projectId: string, create = true) {
    if (!projectId || projectId.length > 128) throw new Error('请先选择保存项目');
    const project = await realpath(await this.options.projectPath(projectId));
    let root = project;
    for (const name of ['research', 'collections']) {
      root = path.join(root, name);
      try {
        const info = await lstat(root);
        if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('采集目录不是普通文件夹');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        if (!create) return path.join(project, 'research', 'collections');
        try { await mkdir(root, { mode: 0o700 }); }
        catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
          const created = await lstat(root);
          if (created.isSymbolicLink() || !created.isDirectory()) throw new Error('采集目录不是普通文件夹');
        }
      }
    }
    return root;
  }
  private async persist(directory: string, job: ResearchJob) {
    const pending = path.join(directory, 'job.next.json');
    await writeFile(pending, JSON.stringify(job, null, 2), { mode: 0o600 });
    await rename(pending, path.join(directory, 'job.json'));
  }
  async accounts(projectId: string): Promise<ResearchAccount[]> {
    const file = path.join(path.dirname(await this.root(projectId, false)), 'accounts.json');
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 512_000) throw new Error('账号库文件异常');
      const value = JSON.parse(await readFile(file, 'utf8'));
      if (!Array.isArray(value) || value.some(account => !account || account.projectId !== projectId ||
          !idPattern.test(account.id) || !['xhs', 'douyin'].includes(account.platform) ||
          typeof account.name !== 'string' || typeof account.url !== 'string' || !cleanUrl(account.url))) throw new Error('账号库格式无效');
      return value;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  }
  async addAccount(projectId: string, input: { name: string; platform: NativePlatform; url: string }) {
    if (!input || !['xhs', 'douyin'].includes(input.platform) || typeof input.name !== 'string' ||
      !input.name.trim() || input.name.length > 80 || typeof input.url !== 'string' || input.url.length > 8000)
      throw new Error('请填写账号名称、平台和主页链接');
    const url = await resolveAccountUrl(input.platform, input.url);
    const previous = this.accountWrites.get(projectId) ?? Promise.resolve();
    const work = previous.catch(() => undefined).then(async () => {
      const root = await this.root(projectId), list = await this.accounts(projectId);
      const accountKey = (value: string) => new URL(value).pathname.split('/').filter(Boolean).slice(-1)[0];
      const existing = list.find(account => account.platform === input.platform && accountKey(account.url) === accountKey(url));
      if (existing) return existing;
      if (list.length >= 200) throw new Error('当前项目最多保存 200 个账号');
      const account: ResearchAccount = { id: randomUUID(), projectId, name: input.name.trim(), platform: input.platform, url, createdAt: new Date().toISOString() };
      const file = path.join(path.dirname(root), 'accounts.json'), pending = file + '.next';
      await writeFile(pending, JSON.stringify([...list, account], null, 2), { mode: 0o600 }); await rename(pending, file);
      return account;
    });
    this.accountWrites.set(projectId, work);
    try { return await work; } finally { if (this.accountWrites.get(projectId) === work) this.accountWrites.delete(projectId); }
  }
  async environment(platform: NativePlatform): Promise<ResearchEnvironment> {
    const state = this.options.collector ? await this.options.collector.environment(platform) :
      { available: false, platform, state: 'unavailable', busy: false, message: '独立采集组件尚未就绪' };
    return { ...state, busy: this.nativeBusy };
  }
  async device(action: 'start' | 'stop', platform: NativePlatform) {
    throw new Error('内容雷达使用独立访客环境，采集时自动准备，无需启动手机');
  }
  async start(projectId: string, input: ResearchInput): Promise<ResearchJob> {
    if (this.disposed) throw new Error('采集服务正在关闭');
    if (!input || !['link', 'downloads', 'xhs', 'douyin'].includes(input.source) || typeof input.input !== 'string' ||
      input.input.length > 8000 || !input.input.trim() || ![1, 2, 3].includes(input.maxPages ?? 1))
      throw new Error('请提供有效链接和读取范围');
    if (this.starting.has(projectId) || [...this.active.values()].some(job => job.projectId === projectId)) throw new Error('此项目已有采集任务正在运行');
    if (input.source === 'downloads') downloadLinks(input.input);
    const native = input.source === 'xhs' || input.source === 'douyin';
    if (native && (await this.environment(input.source as NativePlatform)).capabilities?.profile === 'unimplemented')
      throw new Error('主页进入笔记暂未实现，请提供作品链接或完整分享文字');
    if (native && this.nativeBusy) throw new Error('账号正在读取，请稍后再试');
    this.starting.add(projectId);
    if (native) this.nativeBusy = true;
    try {
      const root = await this.root(projectId);
      if (input.accountId) {
        const account = (await this.accounts(projectId)).find(account => account.id === input.accountId);
        if (!account || account.platform !== input.source) throw new Error('所选账号不属于当前项目或平台');
        input = { ...input, input: account.url };
      }
      // 目录检查期间可能有另一个同项目请求进入。
      if ([...this.active.values()].some(job => job.projectId === projectId)) throw new Error('此项目已有采集任务正在运行');
      const id = randomUUID(), directory = path.join(root, id);
      await mkdir(directory, { mode: 0o700 });
      const job: ResearchJob = { id, projectId, source: input.source,
        target: cleanUrl(input.input.match(/https?:\/\/[^\s<>"「」]+/)?.[0]) || '', createdAt: new Date().toISOString(),
        status: 'running', title: '正在采集', message: '采集进行中，结果将保存到当前项目。', warnings: [], items: [],
        ...(input.accountId ? { accountId: input.accountId } : {}) };
      // 先登记运行归属，再跨越异步写入，避免同项目并发启动。
      const controller = new AbortController(), signal = AbortSignal.any([this.controller.signal, controller.signal]);
      this.active.set(id, { projectId, promise: Promise.resolve(), controller });
      try {
        await writeFile(path.join(directory, 'request.json'), JSON.stringify(input), { mode: 0o600, flag: 'wx' });
        await this.persist(directory, job);
      }
      catch (error) { this.active.delete(id); throw error; }
      const promise = this.execute(directory, job, input, signal).catch(() => {
        this.failures.set(id, { ...job, status: 'failed', message: '采集结果保存失败，请检查项目目录与磁盘空间' });
      }).finally(() => {
        this.active.delete(id);
        if (native) this.nativeBusy = false;
      });
      this.active.set(id, { projectId, promise, controller });
      return { ...job };
    } catch (error) {
      if (native) this.nativeBusy = false;
      throw error;
    } finally { this.starting.delete(projectId); }
  }
  private async execute(directory: string, job: ResearchJob, input: ResearchInput, signal: AbortSignal) {
    try {
      if (input.source === 'downloads') {
        await this.executeDownloads(directory, job, input.input, input.maxPages ?? 1, signal);
        await this.persist(directory, job); return;
      }
      let record: any, evidence: string;
      if (input.source === 'link') {
        const platform = this.linkPlatform(input.input);
        record = platform && this.options.collector ? await this.options.collector.collect(platform, 'detail', input.input, input.maxPages ?? 1, signal) : await this.collectPublic(input.input);
        signal.throwIfAborted();
        evidence = await saveObservation(path.join(directory, 'evidence'), withoutMediaAddresses(record));
      } else {
        if (!this.options.collector) throw new ResearchRuntimeError('runtime_unavailable', '独立采集组件尚未就绪，请在设置中检查内容雷达');
        record = await this.options.collector.collect(input.source, 'profile', input.input, input.maxPages ?? 1, signal);
        signal.throwIfAborted();
        evidence = await saveObservation(path.join(directory, 'evidence'), record);
      }
      job.items = researchItems(record);
      job.status = record.status === 'blocked' ? 'blocked' : record.status === 'ok' ? 'complete' : 'partial';
      job.title = job.items[0]?.title || '本次未取得可读内容';
      job.message = job.status === 'blocked' ? '本次未取得内容，请查看访问限制。' :
        job.status === 'partial' ? '已保存本次可取得的内容，覆盖范围有限。' : '采集内容已保存。';
      job.warnings = Array.isArray(record.warnings) ? record.warnings.map(readableWarning) : [];
      job.evidencePath = path.relative(path.dirname(path.dirname(directory)), evidence);
      job.target = cleanUrl(record.target) || job.target;
      if (input.source !== 'link' && input.accountId) {
        job.identitySnapshot = { source: record.source, target: record.target, observedAt: record.observedAt,
          status: record.status, data: { items: record.data.items.map((item: any) => ({ id: item.id, identity: item.identity })) } };
        const previous = (await this.list(job.projectId, Number.MAX_SAFE_INTEGER)).find(item => item.id !== job.id &&
          item.accountId === job.accountId && ['complete', 'partial'].includes(item.status) && item.identitySnapshot);
        if (previous) {
          try { job.comparison = compareNativeSamples(previous.identitySnapshot, job.identitySnapshot); }
          catch { job.comparison = { status: 'incomparable', newlyObservedIds: [], explanation: '历史记录与本次采集无法直接比较' }; }
        } else {
          const identified = job.identitySnapshot.data.items.some(item => ['official_copy_link', 'platform_response'].includes(item.identity ?? '') && item.id);
          job.comparison = { status: job.status === 'blocked' ? 'access_failed' : identified ? 'baseline' : 'insufficient_identity',
            newlyObservedIds: [], explanation: job.status === 'blocked' ? '本次访问失败，未判断更新' :
              identified ? '已建立首轮样本，下一次检查可比较已核验编号' : '内容已保存，尚缺稳定作品编号，暂不判断新增' };
        }
      }
    } catch (error) {
      const stopUnverified = error instanceof ResearchRuntimeError && ['stop_unverified', 'browser_cleanup_incomplete'].includes(error.code);
      if (error instanceof ResearchRuntimeError) job.diagnostic = { code: error.code, evidenceDirectory: error.evidenceDirectory };
      job.status = stopUnverified ? 'unknown' : signal.aborted ? 'cancelled' : error instanceof ResearchRuntimeError && error.code === 'runtime_unavailable' ? 'blocked' : 'failed';
      job.title = stopUnverified ? '停止状态待确认' : signal.aborted ? '采集已停止' : '采集未完成';
      job.message = signal.aborted && !stopUnverified ? '采集已停止，已保存的文件保留。' : error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, '[链接]').slice(0, 300) : '采集未完成';
    }
    await this.persist(directory, job);
  }
  private linkPlatform(input: string): NativePlatform | null {
    const match = input.match(/https?:\/\/[^\s<>"「」]+/); if (!match) return null;
    if (productTarget(input)) return null;
    const host = new URL(match[0]).hostname;
    return ['www.xiaohongshu.com', 'xiaohongshu.com', 'xhslink.cn', 'xhslink.com'].includes(host) ? 'xhs' :
      ['www.douyin.com', 'www.iesdouyin.com', 'v.douyin.com'].includes(host) ? 'douyin' : null;
  }
  private async executeDownloads(directory: string, job: ResearchJob, input: string, maxPages: number, signal: AbortSignal) {
    const links = downloadLinks(input), inputs = new Set<string>(), identities = new Set<string>();
    let totalBytes = 0, stopUnverified = false;
    job.downloads = links.map((url, index) => ({ index, title: `作品 ${index + 1}`, url: cleanUrl(url)!, status: 'pending', files: [] }));
    job.items = []; job.title = '批量下载';
    for (const row of job.downloads) {
      if (stopUnverified) {
        row.status = 'failed'; row.error = '上一项采集退出状态尚未确认，本项未开始'; continue;
      }
      if (signal.aborted) {
        row.status = 'failed'; row.error = '采集已停止，尚未处理此项'; continue;
      }
      const link = links[row.index]!;
      if (inputs.has(link)) { row.status = 'duplicate'; continue; }
      inputs.add(link); row.status = 'downloading';
      job.message = `正在处理第 ${row.index + 1}／${links.length} 条作品`;
      await this.persist(directory, job);
      try {
        const videoId = youtubeVideoId(new URL(link));
        if (videoId) {
          if (!this.options.downloadYoutube) throw new Error('当前工作台未准备 YouTube 下载组件');
          if (totalBytes + youtubeReservation > maxBatchBytes) throw new Error('本批下载达到 2 GiB 容量上限，已完成文件保留');
          totalBytes += youtubeReservation;
          row.platform = 'youtube';
          row.kind = 'video';
          row.noteId = videoId;
          const result = await this.options.downloadYoutube(videoId, directory, signal);
          row.title = result.title;
          row.files = result.files;
          row.expectedFiles = result.files.length;
          row.status = 'downloaded';
          totalBytes += result.stagingBytes - youtubeReservation;
          job.items.push({ title: result.title, text: result.description, author: result.author, url: row.url, imageCount: 0, comments: [] });
          await this.persist(directory, job);
          continue;
        }
        const source = this.linkPlatform(link);
        const record = source && this.options.collector ? await this.options.collector.collect(source, 'detail', link, maxPages, signal) : await this.collectMedia(link);
        signal.throwIfAborted();
        const evidence = await saveObservation(path.join(directory, 'evidence'), withoutMediaAddresses(record));
        job.evidencePath = path.relative(path.dirname(path.dirname(directory)), evidence);
        const note = record.data;
        row.title = text(note.title, 400) || row.title;
        row.url = cleanUrl(record.target) || row.url;
        const platform = record.source === 'xhs-original-share' ? 'xhs' : record.source === 'douyin-original-share' ? 'douyin' : null;
        if (!platform || record.kind !== 'note' || !(platform === 'xhs' ? /^[a-f0-9]{24}$/ : /^\d{10,25}$/).test(String(note.id)))
          throw new Error('链接未返回可核验的作品，请重新复制原始分享链接');
        row.platform = platform;
        row.noteId = note.id;
        const identity = platform + ':' + note.id;
        if (identities.has(identity)) { row.status = 'duplicate'; continue; }
        identities.add(identity);
        const stream = Array.isArray(note.video?.streams) ? note.video.streams.find((s: any) => s.codec === 'h264') ?? note.video.streams[0] : null;
        row.kind = note.mediaType === 'video' ? 'video' : 'images';
        const urls: string[] = row.kind === 'video' ? typeof stream?.url === 'string' ? [stream.url] : [] :
          Array.isArray(note.images) && note.images.every((url: unknown) => typeof url === 'string') ? note.images : [];
        if (!urls.length || urls.length > 50) throw new Error('媒体列表缺失或超过单篇 50 个文件上限，未使用封面代替');
        if (row.kind === 'video' && typeof stream.sizeBytes === 'number' && stream.sizeBytes > maxVideoBytes) throw new Error('单条视频超过 512 MiB 限制');
        row.expectedFiles = urls.length;
        job.items.push(...researchItems(record));
        for (const [index, url] of urls.entries()) {
          // 预留媒体与排他复制的最大占用，失败后仍保留配额，覆盖残留临时文件。
          const reserved = 2 * (row.kind === 'video' ? maxVideoBytes : 20 * 1024 ** 2);
          if (totalBytes + reserved > maxBatchBytes) throw new Error('本批下载达到 2 GiB 容量上限，已完成文件保留');
          totalBytes += reserved;
          const saved = await this.saveMedia(url, path.join(directory, `${platform}-${note.id}-${index + 1}`), row.kind === 'video' ? 'video' : 'image', signal);
          row.files.push(saved); totalBytes += saved.bytes - reserved;
          job.message = `正在处理第 ${row.index + 1}／${links.length} 条作品，已保存 ${row.files.length}／${urls.length} 个文件`;
          await this.persist(directory, job);
        }
        row.status = 'downloaded';
      } catch (error) {
        if (error instanceof ResearchRuntimeError) {
          job.diagnostic = { code: error.code, evidenceDirectory: error.evidenceDirectory };
          if (['stop_unverified', 'browser_cleanup_incomplete'].includes(error.code)) stopUnverified = true;
        }
        row.status = row.files.length ? 'partial' : 'failed'; row.error = error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, '[链接]').slice(0, 300) : '下载未完成';
      }
      await this.persist(directory, job);
    }
    const saved = job.downloads.filter(v => v.status === 'downloaded').length;
    const failed = job.downloads.filter(v => ['failed', 'partial'].includes(v.status)).length;
    const repeated = job.downloads.filter(v => v.status === 'duplicate').length;
    job.status = failed ? saved ? 'partial' : 'failed' : 'complete';
    if (!saved && job.downloads.some(v => v.files.length)) job.status = 'partial';
    if (signal.aborted) job.status = 'cancelled';
    if (stopUnverified) job.status = 'unknown';
    job.title = `批量下载：完整保存 ${saved} 条`;
    job.message = `已保存 ${saved} 条，跳过重复 ${repeated} 条，失败 ${failed} 条。`;
    if (signal.aborted) job.message = `下载已停止，完整保存 ${saved} 条，已有文件保留。`;
    if (stopUnverified) job.message = '停止请求已发出，退出状态尚未确认，已有文件保留，请先核对本次任务。';
    if (job.downloads.some(v => v.kind === 'video' && v.files.length)) job.message += '视频未核实为原画。';
    job.warnings = ['仅下载分享页公开返回的媒体，不代表已读取完整账号。匿名来源返回的视频画质可能低于原片，无法保证原画。遇来源缺失或限制时明确报错。仅将通过格式、字节数与校验值检查的文件标为已保存，未执行转写。失败项不自动重试，未完成的临时文件保留在任务目录。'];
    if (job.downloads.some(v => v.platform === 'youtube' && v.status === 'downloaded' && !v.files.some(f => f.mime === 'text/vtt')))
      job.warnings.push('部分 YouTube 视频未取得中文或英文字幕。');
    await writeFile(path.join(directory, 'materials.json'), JSON.stringify({ collectedAt: job.createdAt, downloads: job.downloads, items: job.items }, null, 2), { mode: 0o600 });
  }
  async list(projectId: string, limit = 50): Promise<ResearchJob[]> {
    const root = await this.root(projectId, false);
    let directory;
    try { directory = await readdir(root, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    const entries = directory.filter(entry => entry.isDirectory() && idPattern.test(entry.name));
    const jobs: ResearchJob[] = [];
    for (const entry of entries) {
      try {
        const job = await this.readJob(root, projectId, entry.name);
        if (job) jobs.push(job);
      }
      catch {
        const info = await lstat(path.join(root, entry.name)).catch(() => undefined);
        if (!info?.isDirectory() || info.isSymbolicLink()) continue;
        jobs.push({
          id: entry.name, projectId, source: 'link', target: '', createdAt: info.mtime.toISOString(),
          status: 'unknown', title: '采集记录无法读取', message: '记录已保留，请检查该记录所在目录。',
          warnings: ['此记录的内容或归属无法核实。'], items: []
        });
      }
    }
    return jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
  }
  private async readJob(root: string, projectId: string, id: string): Promise<ResearchJob | null> {
    const directory = path.join(root, id);
    const file = path.join(directory, 'job.json');
    let job: ResearchJob;
    try {
      const folder = await lstat(directory);
      if (!folder.isDirectory() || folder.isSymbolicLink() || await realpath(directory) !== directory)
        throw new Error('采集记录目录异常');
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat(), entry = await lstat(file);
        if (!info.isFile() || !entry.isFile() || info.dev !== entry.dev || info.ino !== entry.ino ||
            await realpath(directory) !== directory) throw new Error('采集记录文件异常');
        job = JSON.parse(await handle.readFile('utf8'));
      } finally { await handle.close(); }
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error('采集记录读取失败，请检查项目目录', { cause: error });
    }
    if (!job || job.projectId !== projectId || job.id !== id) throw new Error('采集记录归属不一致');
    if (this.failures.has(job.id)) return this.failures.get(job.id)!;
    if (!Array.isArray(job.items) || !Array.isArray(job.warnings) || typeof job.createdAt !== 'string' ||
        !Number.isFinite(Date.parse(job.createdAt)) || !['link', 'downloads', 'xhs', 'douyin'].includes(job.source) ||
        !['running', 'complete', 'partial', 'blocked', 'failed', 'unknown', 'cancelled'].includes(job.status) ||
        typeof job.title !== 'string' || typeof job.message !== 'string')
      throw new Error('采集记录格式无效');
    job.target = cleanUrl(job.target) || '';
    if (job.downloads !== undefined) {
      if (!Array.isArray(job.downloads) || job.downloads.length > 10) throw new Error('下载记录格式无效');
      job.downloads = job.downloads.map((v, index) => {
        if (!v || !['pending', 'downloading', 'downloaded', 'partial', 'duplicate', 'failed'].includes(v.status) || !Array.isArray(v.files) || v.files.length > 50) throw new Error('下载状态无效');
        const validId = v.platform === 'youtube' ? youtubeIdPattern.test(v.noteId ?? '') :
          v.platform === 'xhs' ? /^[a-f0-9]{24}$/.test(v.noteId ?? '') : v.platform === 'douyin' && /^\d{10,25}$/.test(v.noteId ?? '');
        if (v.files.length && (!validId || !['video', 'images'].includes(v.kind ?? ''))) throw new Error('下载文件的作品归属无效');
        if (v.status === 'downloaded' && (!Number.isSafeInteger(v.expectedFiles) || v.expectedFiles! < 1 || v.expectedFiles! > 50 || v.files.length !== v.expectedFiles)) throw new Error('完整下载的文件数量不一致');
        const files = v.files.map(file => {
          const prefix = `youtube-${v.noteId}.`;
          const suffix = typeof file?.name === 'string' && file.name.startsWith(prefix) ? file.name.slice(prefix.length) : '';
          const validFile = v.platform === 'youtube'
            ? (['mkv', 'mp4', 'webm', 'mp3', 'json', 'en.vtt', 'zh.vtt', 'zh-Hans.vtt', 'zh-Hant.vtt'].includes(suffix) &&
              youtubeFileTypes[path.extname(file.name).slice(1)] === file.mime)
            : file && new RegExp(`^${v.platform}-${v.noteId}-([1-9]|[1-4]\\d|50)\\.(mp4|jpg|png|webp|avif)$`).test(file.name) &&
              ['video/mp4', 'image/jpeg', 'image/png', 'image/webp', 'image/avif'].includes(file.mime);
          if (!file || !validFile ||
            !Number.isSafeInteger(file.bytes) || file.bytes < 12 || file.bytes > maxVideoBytes || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('下载文件名称或校验记录无效');
          return { name: file.name, mime: file.mime, bytes: file.bytes, sha256: file.sha256 };
        });
        return { index, title: text(v.title, 400), url: cleanUrl(v.url) || '', status: v.status,
          ...(v.noteId ? { noteId: v.noteId, platform: v.platform, kind: v.kind } : {}), files,
          ...(v.expectedFiles ? { expectedFiles: v.expectedFiles } : {}),
          ...(v.error ? { error: text(v.error, 300) } : {}) };
      });
    }
    job.warnings = job.warnings.map(warning => text(warning, 1000));
    job.items = job.items.map(item => {
      if (!item || typeof item !== 'object') throw new Error('采集内容格式无效');
      const legacyDownload = job.source === 'downloads' && item.comments === undefined &&
        'platform' in item && item.platform === 'youtube' &&
        'noteId' in item && typeof item.noteId === 'string' && youtubeIdPattern.test(item.noteId);
      const storedComments = legacyDownload ? [] : item.comments;
      if (!Array.isArray(storedComments)) throw new Error('采集内容格式无效');
      return { title: text(item.title, 400), text: text(item.text),
        url: cleanUrl(item.url), imageCount: Number.isSafeInteger(item.imageCount) && item.imageCount >= 0 ? item.imageCount : 0,
        author: text(item.author, 120), likesRaw: raw(item.likesRaw), savesRaw: raw(item.savesRaw), commentsRaw: raw(item.commentsRaw),
        ...(item.commentCoverage !== undefined ? { commentCoverage: commentCoverage(item.commentCoverage, storedComments, true) } : {}),
        publishedLabel: raw(item.publishedLabel), comments: comments(storedComments.map(row => ({ ...row, publishedLabel: row.time }))) };
    });
    if (job.status === 'running' && !this.active.has(job.id))
      return { ...job, status: 'unknown' as const, message: '上次采集状态未确认，请检查设备和已保存的证据，勿直接重复运行。' };
    return job;
  }
  async get(projectId: string, id: string) {
    if (!idPattern.test(id)) throw new Error('采集记录编号无效');
    const job = await this.readJob(await this.root(projectId, false), projectId, id);
    if (!job) throw new Error('没有找到该采集记录');
    return job;
  }
  async conversationOperation(projectId: string, operation: string, input: unknown): Promise<unknown> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('内容雷达参数无效');
    const args = input as Record<string, unknown>;
    const fields = (allowed: string[]) => {
      if (Object.keys(args).some(key => !allowed.includes(key))) throw new Error('内容雷达参数包含不支持的字段');
    };
    const platform = () => {
      if (args.platform !== 'xhs' && args.platform !== 'douyin') throw new Error('请选择小红书或抖音账号');
      return args.platform;
    };
    switch (operation) {
      case 'list_accounts': fields([]); return this.accounts(projectId);
      case 'add_account': {
        fields(['name', 'platform', 'url']);
        return this.addAccount(projectId, { name: args.name as string, platform: platform(), url: args.url as string });
      }
      case 'list_jobs': {
        fields([]);
        return (await this.list(projectId)).map(({ items, ...job }) => ({ ...job, itemCount: items.length }));
      }
      case 'get_job': {
        fields(['id']);
        if (typeof args.id !== 'string') throw new Error('采集记录编号无效');
        return this.get(projectId, args.id);
      }
      case 'start_collection': {
        fields(['source', 'input', 'maxPages', 'accountId']);
        if (args.accountId !== undefined) {
          if (typeof args.accountId !== 'string' || !idPattern.test(args.accountId)) throw new Error('账号编号无效');
          const account = (await this.accounts(projectId)).find(value => value.id === args.accountId);
          if (!account || args.source !== undefined && args.source !== account.platform) throw new Error('所选账号不属于当前项目或平台');
          return this.start(projectId, { source: account.platform, input: account.url, accountId: account.id, maxPages: args.maxPages as number | undefined });
        }
        return this.start(projectId, { source: args.source as ResearchSource, input: args.input as string, maxPages: args.maxPages as number | undefined });
      }
      case 'environment': fields(['platform']); return this.environment(platform());
      case 'device': {
        fields(['platform', 'action']);
        if (args.action !== 'start' && args.action !== 'stop') throw new Error('设备操作无效');
        return this.device(args.action, platform());
      }
      default: throw new Error('内容雷达操作不支持');
    }
  }
  async wait(id: string) { await this.active.get(id)?.promise; }
  async cancel(projectId: string, id: string) {
    await this.root(projectId, false);
    const active = this.active.get(id);
    if (active) {
      if (active.projectId !== projectId) throw new Error('采集任务不属于当前项目');
      active.controller.abort();
      await active.promise;
    }
    return this.get(projectId, id);
  }
  async retry(projectId: string, id: string) {
    const job = await this.get(projectId, id);
    if (job.status === 'unknown') throw new Error('上一次任务的实际退出状态尚未确认，暂不自动重试');
    if (job.status === 'running' || job.status === 'complete') throw new Error('此任务当前没有可重试的失败项');
    const file = path.join(await this.root(projectId, false), id, 'request.json');
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 32_000) throw new Error('原始采集请求不可读取，请重新输入链接');
    const input = JSON.parse(await readFile(file, 'utf8')) as ResearchInput;
    if (input.source === 'downloads' && job.downloads) {
      const links = downloadLinks(input.input);
      input.input = job.downloads.filter(row => !['downloaded', 'duplicate'].includes(row.status)).map(row => links[row.index]).filter(Boolean).join('\n');
      if (!input.input) throw new Error('此批没有可重试的失败项');
    }
    return this.start(projectId, input);
  }
  async downloadFile(projectId: string, id: string, index: number, fileIndex: number) {
    const job = await this.get(projectId, id), row = job.downloads?.[index], entry = row?.files[fileIndex];
    if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(fileIndex) || fileIndex < 0 || !entry) throw new Error('没有找到已下载文件');
    const file = path.join(await this.root(projectId, false), id, entry.name);
    if (await realpath(file) !== file) throw new Error('下载文件路径异常');
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size !== entry.bytes) throw new Error('下载文件已变化，请核对项目文件');
      return { handle, size: info.size, name: entry.name, mime: entry.mime };
    } catch (error) { await handle.close(); throw error; }
  }
  dispose() { this.disposed = true; this.controller.abort(); }
}
