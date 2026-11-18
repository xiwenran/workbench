import type { FeedbackView, FeedbackSnapshot, FeedbackAccount, FeedbackPlatform } from './operations-feedback.js';
import type { MetricValue } from './operations-feedback-import.js';
import { feedbackAccountIds } from './operations-feedback-platform-trend.js';

export const FEEDBACK_ANALYTICS_METRICS = ['views', 'likes', 'saves', 'comments', 'shares', 'followersGained'] as const;
export const FEEDBACK_UNTAGGED_TOPIC = '__untagged__';
export type FeedbackAnalyticsMetric = typeof FEEDBACK_ANALYTICS_METRICS[number];
export interface FeedbackAnalyticsFilters {
  platform?: 'all' | FeedbackPlatform; accountId?: string; accountIds?: string[]; topic?: string; keyword?: string;
  publishedFrom?: string; publishedTo?: string; metric?: FeedbackAnalyticsMetric; sort?: 'desc' | 'asc';
}
export interface FeedbackAnalyticsSummary {
  value: number | null; known: number; total: number; average: number | null; median: number | null; exact: boolean;
}
export interface FeedbackAnalyticsGroup {
  key: string; label: string; platform: FeedbackPlatform; filterValue: string; publicationCount: number;
  metrics: Record<FeedbackAnalyticsMetric, FeedbackAnalyticsSummary>;
}
type Publication = FeedbackView['publications'][number];
export interface FeedbackAnalyticsRow {
  publication: Publication; account: FeedbackAccount; platform: FeedbackPlatform;
  current: FeedbackSnapshot | null; selectedMetric: MetricValue | null; previous: FeedbackSnapshot | null;
  growth: number | null; growthReason: string | null;
  sourceUpdatedAt: string | number | null; sourceObservedAt: string | null;
  publishDate: string | null; publishHour: string | null; historySeries: FeedbackSnapshot[];
}
const platforms: FeedbackPlatform[] = ['xhs', 'douyin', 'x'];
const platformLabels: Record<FeedbackPlatform, string> = { xhs: '小红书', douyin: '抖音', x: 'X' };
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const known = (metric?: MetricValue | null): metric is MetricValue & { value: number } => metric?.status === 'available' && typeof metric.value === 'number' && Number.isFinite(metric.value) && metric.value >= 0;
const publicationClock = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });

function normalize(filters: FeedbackAnalyticsFilters) {
  const platform = filters.platform ?? 'all', metric = filters.metric ?? 'views', sort = filters.sort ?? 'desc';
  if (platform !== 'all' && !platforms.includes(platform)) throw new Error('平台筛选无效');
  if (!(FEEDBACK_ANALYTICS_METRICS as readonly string[]).includes(metric)) throw new Error('排序指标无效');
  if (!['asc', 'desc'].includes(sort)) throw new Error('排序方向无效');
  function text(value: string | undefined, label: string) {
    if (value === undefined) return '';
    if (typeof value !== 'string') throw new Error(`${label}筛选无效`);
    return value.trim();
  }
  function day(value: string | undefined) {
    const date = text(value, '发布时间');
    if (!date) return '';
    const time = Date.parse(`${date}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000') || !Number.isFinite(time) || new Date(time).toISOString().slice(0,10) !== date) throw new Error('发布时间筛选需要有效的 YYYY-MM-DD 日期');
    return date;
  }
  const publishedFrom = day(filters.publishedFrom), publishedTo = day(filters.publishedTo);
  if (publishedFrom && publishedTo && publishedFrom > publishedTo) throw new Error('发布时间开始日期不能晚于结束日期');
  const accountIds = feedbackAccountIds(filters);
  return { platform, accountId: filters.accountId ?? '', accountIds, topic: text(filters.topic, '选题'), keyword: text(filters.keyword, '关键词'), publishedFrom, publishedTo, metric, sort };
}

function publicationTime(value: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return { publishDate: null, publishHour: null };
  const parts = Object.fromEntries(publicationClock.formatToParts(new Date(value)).map(part => [part.type, part.value]));
  return { publishDate: `${parts.year}-${parts.month}-${parts.day}`, publishHour: parts.hour! };
}
function cumulativeHistory(publication: Publication) {
  const times = new Map<number, FeedbackSnapshot>();
  for (const snapshot of publication.history) {
    if (snapshot.basis !== 'lifetime') continue;
    const observed = Date.parse(snapshot.observedAt), imported = Date.parse(snapshot.importedAt);
    if (!Number.isFinite(observed) || !Number.isFinite(imported)) throw new Error('累计历史包含无效的采集时间或导入时间');
    const existing = times.get(observed);
    if (!existing || imported > Date.parse(existing.importedAt) || (imported === Date.parse(existing.importedAt) && compare(snapshot.id, existing.id) > 0)) times.set(observed, snapshot);
  }
  return [...times.entries()].sort(([a],[b]) => a - b).map(([,snapshot]) => snapshot);
}
function rowFor(publication: Publication, account: FeedbackAccount, metric: FeedbackAnalyticsMetric): FeedbackAnalyticsRow {
  const historySeries = cumulativeHistory(publication), current = historySeries.at(-1) ?? null, previous = historySeries.at(-2) ?? null;
  const selectedMetric = current?.metrics[metric] ?? null;
  let growth: number | null = null, growthReason: string | null = null;
  if (!current) growthReason = '尚无累计数据';
  else if (previous && current.source.kind !== previous.source.kind) growthReason = '本次与上次的数据来源不同，无法比较增长';
  else if (!known(selectedMetric)) growthReason = '本次指标未取得';
  else if (!previous) growthReason = publication.history.filter(item => item.basis === 'lifetime').length > 1 ? '同一采集时刻没有更早的累计记录' : '尚无更早的累计记录';
  else if (!known(previous.metrics[metric])) growthReason = '上次指标未取得';
  else if (!selectedMetric.exact || !previous.metrics[metric].exact) growthReason = '包含近似数值，无法精确比较';
  else if (!current.source.metricColumns?.[metric] || !previous.source.metricColumns?.[metric]) growthReason = '历史记录缺少来源字段，无法确认指标口径';
  else if (current.source.metricColumns[metric] !== previous.source.metricColumns[metric]) growthReason = '本次与上次的来源字段不同，无法比较增长';
  else if (sourceUpdateDidNotAdvance(current, previous, metric)) growthReason = '未确认来源数据已更新，无法计算本次增长';
  else if (Date.parse(current.observedAt) <= Date.parse(previous.observedAt)) growthReason = '采集时刻没有严格先后关系';
  else if (selectedMetric.value < previous.metrics[metric].value!) growthReason = '累计值下降，无法按增长比较';
  else growth = selectedMetric.value - previous.metrics[metric].value!;
  const source = current?.source as (FeedbackSnapshot['source'] & { updatedAt?: unknown }) | undefined;
  const updated = source?.updatedAt;
  return { publication, account, platform: account.platform, current, selectedMetric, previous, growth, growthReason,
    sourceUpdatedAt: typeof updated === 'string' || (typeof updated === 'number' && Number.isFinite(updated)) ? updated : null,
    sourceObservedAt: current?.observedAt ?? null,
    ...publicationTime(publication.publishedAt), historySeries };
}
function sourceUpdateDidNotAdvance(current: FeedbackSnapshot, previous: FeedbackSnapshot, metric: FeedbackAnalyticsMetric) {
  const parseTime = (value: unknown) => typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value : NaN;
  const currentTime = parseTime(current.source.updatedAt), previousTime = parseTime(previous.source.updatedAt);
  if (Number.isFinite(previousTime)) return !Number.isFinite(currentTime) || currentTime <= previousTime;
  return current.source.kind === 'yixiaoer' && !Number.isFinite(currentTime) && current.metrics[metric].value === previous.metrics[metric].value;
}
function summarize(rows: FeedbackAnalyticsRow[]): Record<FeedbackAnalyticsMetric, FeedbackAnalyticsSummary> {
  return Object.fromEntries(FEEDBACK_ANALYTICS_METRICS.map(metric => {
    const values = rows.map(row => row.current?.metrics[metric]).filter(known);
    const numbers = values.map(value => value.value).sort((a,b) => a-b), count = numbers.length;
    const sum = count ? numbers.reduce((a,b) => a+b, 0) : null;
    const middle = Math.floor(count / 2);
    return [metric, { value: sum, known: count, total: rows.length, average: sum === null ? null : sum/count,
      median: !count ? null : count % 2 ? numbers[middle]! : (numbers[middle-1]! + numbers[middle]!)/2,
      exact: values.every(value => value.exact) }];
  })) as Record<FeedbackAnalyticsMetric, FeedbackAnalyticsSummary>;
}
function groupsFor(rows: FeedbackAnalyticsRow[], dimension: 'platform' | 'account' | 'topic' | 'date' | 'hour'): FeedbackAnalyticsGroup[] {
  const groups = new Map<string, { platform: FeedbackPlatform; label: string; filterValue: string; rows: FeedbackAnalyticsRow[]; unknown: boolean }>();
  for (const row of rows) {
    const topic = row.publication.topic.trim();
    const value = dimension === 'platform' ? row.platform : dimension === 'account' ? row.account.id : dimension === 'topic' ? topic || FEEDBACK_UNTAGGED_TOPIC : dimension === 'date' ? row.publishDate : row.publishHour;
    const label = dimension === 'platform' ? platformLabels[row.platform] : dimension === 'account' ? row.account.name : dimension === 'topic' ? topic || '未标记选题' : dimension === 'date' ? row.publishDate || '未知发布时间' : row.publishHour === null ? '未知发布时间' : `${row.publishHour}:00–${row.publishHour}:59`;
    const key = JSON.stringify([row.platform, value]);
    let group = groups.get(key);
    if (!group) { group = { platform: row.platform, label, filterValue: value ?? '', rows: [], unknown: value === null }; groups.set(key, group); }
    group.rows.push(row);
  }
  return [...groups.entries()].sort(([,a],[,b]) => platforms.indexOf(a.platform)-platforms.indexOf(b.platform) || Number(a.unknown)-Number(b.unknown) || compare(a.filterValue,b.filterValue)).map(([key,group]) => ({ key, label: group.label, platform: group.platform, filterValue: group.filterValue, publicationCount: group.rows.length, metrics: summarize(group.rows) }));
}

export function buildFeedbackAnalytics(view: FeedbackView, filters: FeedbackAnalyticsFilters = {}) {
  const filtersNormalized = normalize(filters), accounts = new Map(view.accounts.map(account => [account.id, account]));
  const selectedAccounts = new Set(filtersNormalized.accountIds);
  if (filters.accountIds && [...selectedAccounts].some(id => !accounts.has(id))) throw new Error('所选账号不属于当前项目');
  const rows: FeedbackAnalyticsRow[] = [];
  let excludedUnknownPublishedAt = 0;
  for (const publication of view.publications) {
    const account = accounts.get(publication.accountId);
    if (!account) throw new Error('作品账号归属缺失，无法进行反馈统计');
    if (!platforms.includes(account.platform)) throw new Error('作品平台无效，无法进行反馈统计');
    if (filtersNormalized.platform !== 'all' && account.platform !== filtersNormalized.platform) continue;
    if (selectedAccounts.size && !selectedAccounts.has(account.id)) continue;
    const topic = publication.topic.trim();
    if (filtersNormalized.topic && (filtersNormalized.topic === FEEDBACK_UNTAGGED_TOPIC ? !!topic : topic !== filtersNormalized.topic)) continue;
    if (filtersNormalized.keyword && ![publication.title, publication.topic, publication.platformPostId].some(value => value.toLocaleLowerCase('zh-CN').includes(filtersNormalized.keyword.toLocaleLowerCase('zh-CN')))) continue;
    const row = rowFor(publication, account, filtersNormalized.metric);
    if (filtersNormalized.publishedFrom || filtersNormalized.publishedTo) {
      if (!row.publishDate) { excludedUnknownPublishedAt++; continue; }
      if (filtersNormalized.publishedFrom && row.publishDate < filtersNormalized.publishedFrom) continue;
      if (filtersNormalized.publishedTo && row.publishDate > filtersNormalized.publishedTo) continue;
    }
    rows.push(row);
  }
  rows.sort((a,b) => {
    const av = known(a.selectedMetric) ? a.selectedMetric.value : null, bv = known(b.selectedMetric) ? b.selectedMetric.value : null;
    if (av === null && bv !== null) return 1;
    if (av !== null && bv === null) return -1;
    if (av !== null && bv !== null && av !== bv) return filtersNormalized.sort === 'asc' ? av-bv : bv-av;
    return platforms.indexOf(a.platform)-platforms.indexOf(b.platform) || compare(a.account.id,b.account.id) || compare(a.publication.id,b.publication.id);
  });
  return { filtersNormalized, timezone: 'Asia/Shanghai' as const,
    timezoneNote: '发布时间按北京时间（Asia/Shanghai）分组和筛选；指标只统计每篇最新累计，期间记录不参与。均值与中位数只基于已取得的值，近似值保留近似标记。',
    excludedUnknownPublishedAt, rows, overview: groupsFor(rows,'platform'),
    groups: { accounts: groupsFor(rows,'account'), topics: groupsFor(rows,'topic'), publishDates: groupsFor(rows,'date'), publishHours: groupsFor(rows,'hour') } };
}
