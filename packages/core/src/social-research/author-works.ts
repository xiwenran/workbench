import type { ResearchAccount } from './workspace.js';
import { validateFeedbackTopics, type FeedbackTopicClassifier } from '../operations-feedback-topics.js';

export type AuthorWork = {
  id: string;
  title: string;
  url: string;
  publishedOn: string;
  views: number | null;
  likes: number | null;
  saves: number | null;
  comments: number | null;
};
export type AuthorWorks = {
  accountId: string;
  fetchedAt: string;
  days: string[];
  partial: boolean;
  source?: AuthorWorkSource;
  monitorNote?: string;
  items: AuthorWork[];
};
type AuthorWorkSource = 'monitor' | 'library';
export type AuthorWorksResponse = AuthorWorks & { sampleId: string };
export type AuthorTopic = {
  name: string;
  recent: number;
  previous: number;
  recentMedian: number | null;
  previousMedian: number | null;
  recentMeasured: number;
  previousMeasured: number;
  representative: AuthorWork | null;
};

const day = 86_400_000;
const chinaOffset = 8 * 3_600_000;
const pageSize = 20;
const maxPages = 4;
const xhsHosts = ['www.xiaohongshu.com', 'xiaohongshu.com'];
const douyinHosts = ['www.douyin.com', 'douyin.com', 'www.iesdouyin.com', 'iesdouyin.com'];
const object = (value: unknown) => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

function secureUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 2000) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password ? url : null;
  } catch { return null; }
}

function matchedWork(raw: unknown, platform: 'xiaohongshu' | 'douyin', authorId: string, source: AuthorWorkSource): AuthorWork | false | null {
  const row = object(raw);
  const url = secureUrl(row?.url);
  if (!url || !(platform === 'xiaohongshu' ? xhsHosts : douyinHosts).includes(url.hostname)) return null;
  const profilePath = /^\/user\/profile\/([a-f0-9]{24})\/([a-f0-9]{24})\/?$/i.exec(url.pathname);
  const returnedId = row?.extAuthorId ?? object(row?.author)?.extAuthorId;
  const normalizeId = (id: string) => platform === 'xiaohongshu' ? id.toLowerCase() : id;
  if (returnedId !== undefined && (typeof returnedId !== 'string' || !returnedId)) return null;
  if (profilePath && typeof returnedId === 'string' && normalizeId(profilePath[1]!) !== normalizeId(returnedId)) return null;
  const owner = profilePath?.[1] ?? returnedId;
  if (!owner) return null;
  if (normalizeId(owner) !== normalizeId(authorId)) return false;
  const workId = platform === 'xiaohongshu' ? (profilePath?.[2] ?? /^\/(?:explore|discovery\/item)\/([a-f0-9]{24})\/?$/i.exec(url.pathname)?.[1]) :
    /^\/(?:share\/)?(?:video|note|slides)\/(\d{10,25})\/?$/.exec(url.pathname)?.[1];
  const publishedAt = typeof row?.publishedAt === 'string' ? row.publishedAt : '';
  const published = /(?:Z|[+-]\d\d:\d\d)$/.test(publishedAt) ? Date.parse(publishedAt) :
    source === 'monitor' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(publishedAt) ? Date.parse(publishedAt.replace(' ', 'T') + '+08:00') : NaN;
  const title = typeof row?.title === 'string' ? row.title.trim().slice(0, 300) : '';
  if (!workId || !title || !Number.isFinite(published)) return null;
  const metrics = object(row?.metrics);
  return { id: workId.toLowerCase(), title, url: url.href, publishedOn: new Date(published + chinaOffset).toISOString().slice(0, 10),
    views: count(metrics?.view), likes: count(metrics?.like), saves: count(metrics?.favorite), comments: count(metrics?.comment) };
}

export async function readAuthorWorks(account: ResearchAccount, now: number, fetchPage: (query: object) =>
  Promise<{ items: unknown[]; data: Record<string, unknown> | null; fetchedAt: unknown }>, source: AuthorWorkSource = 'library'): Promise<AuthorWorks> {
  const platform = account.platform === 'xhs' ? 'xiaohongshu' : 'douyin';
  const home = secureUrl(account.url);
  const authorId = home && (platform === 'xiaohongshu' && xhsHosts.includes(home.hostname) ?
    /^\/user\/profile\/([a-f0-9]{24})\/?$/i.exec(home.pathname)?.[1] :
    platform === 'douyin' && douyinHosts.includes(home.hostname) ? /^\/(?:share\/)?user\/([\w-]{6,150})\/?$/.exec(home.pathname)?.[1] : undefined);
  if (!authorId) throw new Error('此账号缺少可核对的公开主页编号。请使用完整主页链接。');
  const today = Math.floor((now + chinaOffset) / day) * day;
  const days = Array.from({ length: 14 }, (_, i) => new Date(today - (13 - i) * day).toISOString().slice(0, 10));
  const accepted = new Map<string, AuthorWork>();
  const seenPages = new Set<string>();
  let fetchedAt = new Date(now).toISOString();
  let partial = false;
  let checked = 0;
  let snapshotId: string | undefined;
  for (let page = 1; page <= maxPages; page++) {
    const response = await fetchPage(source === 'monitor' ? { mode: 'timeline', platform,
      startDate: days[0], endDate: days[13], page, pageSize, ...(snapshotId ? { snapshotId } : {}) } :
      { intent: 'works_search', scope: 'public', platform, authorName: account.name, timeRange: '14d', page, pageSize, sort_by: 'published_at', order: 'desc' });
    if (source === 'monitor' && page > 1 && response.data?.snapshotId !== snapshotId)
      throw new Error('易撰监控快照已变化，请重新刷新作品。');
    if (page === 1 && typeof response.fetchedAt === 'string' && Number.isFinite(Date.parse(response.fetchedAt)))
      fetchedAt = new Date(response.fetchedAt).toISOString();
    const fingerprint = response.items.map(item => object(item)?.id ?? object(item)?.url ?? null).join('|');
    if (seenPages.has(fingerprint) && response.items.length) { partial = true; break; }
    seenPages.add(fingerprint);
    for (const row of response.items.slice(0, pageSize)) {
      const work = matchedWork(row, platform, authorId, source);
      if (work === false && source === 'monitor') continue;
      if (!work) { partial = true; continue; }
      checked++;
      if (days.includes(work.publishedOn) && !accepted.has(work.id)) accepted.set(work.id, work);
    }
    if (response.items.length > pageSize) partial = true;
    if (response.data?.hasMore !== true) {
      if (response.items.length > 0 && response.data?.hasMore !== false) partial = true;
      break;
    }
    if (!response.items.length || page === maxPages) { partial = true; break; }
    if (source === 'monitor') {
      const remoteSnapshot = response.data.snapshotId;
      if (response.data.page !== page || typeof remoteSnapshot !== 'string' || !remoteSnapshot || remoteSnapshot.length > 200) { partial = true; break; }
      snapshotId = remoteSnapshot;
    } else if (response.data.nextPage !== page + 1) { partial = true; break; }
  }
  if (partial && !checked) throw new Error(source === 'monitor' ? '监控动态的账号归属或分页范围暂无法核对。' : '易撰未返回可核对归属的作品，请检查账号名称与公开主页。');
  return { accountId: account.id, fetchedAt, days, partial, source, items: [...accepted.values()].sort((a, b) => b.publishedOn.localeCompare(a.publishedOn)) };
}

export function interactions(item: AuthorWork): number | null {
  const values = [item.likes, item.saves, item.comments];
  return values.every((value): value is number => value !== null) ? values.reduce((sum, value) => sum + value, 0) : null;
}

export async function analyzeAuthorTopics(works: AuthorWorks, classify: FeedbackTopicClassifier, signal: AbortSignal): Promise<AuthorTopic[]> {
  const { items, days } = works;
  if (!items.length) return [];
  const inputs = items.map(({ id, title }) => ({ id, title }));
  const topics = validateFeedbackTopics(inputs, await classify({ items: inputs, existingTopics: [], signal }));
  const groups = new Map<string, AuthorWork[]>();
  for (const work of items) {
    const name = topics.get(work.id) || '未明确选题';
    const group = groups.get(name) ?? [];
    group.push(work);
    groups.set(name, group);
  }
  function summarize(items: AuthorWork[]) {
    const values = items.map(interactions).filter(value => value !== null).sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    const median = values.length ? (values[middle]! + values[Math.floor((values.length - 1) / 2)]!) / 2 : null;
    return { measured: values.length, median };
  }
  return Array.from(groups, ([name, group]) => {
    const recent = group.filter(work => work.publishedOn >= days[7]!);
    const previous = group.filter(work => work.publishedOn < days[7]!);
    const recentStats = summarize(recent), previousStats = summarize(previous);
    const representative = [...recent].filter(work => interactions(work) !== null)
      .sort((a, b) => interactions(b)! - interactions(a)!)[0] ?? null;
    return { name, recent: recent.length, previous: previous.length, recentMedian: recentStats.median, previousMedian: previousStats.median,
      recentMeasured: recentStats.measured, previousMeasured: previousStats.measured, representative };
  }).sort((a, b) => (b.recentMedian ?? -1) - (a.recentMedian ?? -1) || b.recent - a.recent);
}
