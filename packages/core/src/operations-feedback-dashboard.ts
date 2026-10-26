import type { FeedbackPlatform } from './operations-feedback.js';
import type { buildFeedbackAnalytics, FeedbackAnalyticsMetric, FeedbackAnalyticsRow } from './operations-feedback-analytics.js';
import type { MetricValue } from './operations-feedback-import.js';

export type FeedbackDatePreset = 'all' | '7d' | '30d' | 'month' | 'custom';
const dayMs = 86_400_000;
const dayString = (time: number) => new Date(time).toISOString().slice(0, 10);
const available = (m: MetricValue | undefined): m is MetricValue & { value: number } => m?.status === 'available' && typeof m.value === 'number' && Number.isFinite(m.value) && m.value >= 0;

export function feedbackTopicGroups(rows:FeedbackAnalyticsRow[],metric:FeedbackAnalyticsMetric,mode:'tag'|'title') {
  const groups=new Map<string,FeedbackAnalyticsRow[]>();
  for(const row of rows){const name=(mode==='tag'?row.publication.topic.trim():row.publication.title.match(/《([^》]+)》/)?.[1]?.trim())||'未分类';if(!groups.has(name))groups.set(name,[]);groups.get(name)!.push(row);}
  return [...groups].map(([name,items])=>{
    const metrics=items.map(row=>row.current?.metrics[metric]).filter(available),values=metrics.map(m=>m.value).sort((a,b)=>a-b),middle=Math.floor(values.length/2);
    return {name,rows:[...items].sort((a,b)=>(b.current?.metrics[metric]?.value??-1)-(a.current?.metrics[metric]?.value??-1)),known:values.length,exact:metrics.every(m=>m.exact),median:values.length?(values.length%2?values[middle]!:(values[middle-1]!+values[middle]!)/2):null};
  }).sort((a,b)=>Number(a.name==='未分类')-Number(b.name==='未分类')||(b.median??-1)-(a.median??-1));
}

export function feedbackTopicBatches(rows:FeedbackAnalyticsRow[],metric:FeedbackAnalyticsMetric) {
  const groups=new Map<string,FeedbackAnalyticsRow[]>();
  for(const row of rows){if(!row.publishDate)continue;const day=Math.floor(Date.parse(row.publishDate+'T00:00:00Z')/dayMs);const week=dayString((day-((day+3)%7+7)%7)*dayMs);if(!groups.has(week))groups.set(week,[]);groups.get(week)!.push(row);}
  return [...groups].sort(([a],[b])=>a.localeCompare(b)).map(([date,items])=>{
    const values=items.map(row=>row.current?.metrics[metric]).filter(available),numbers=values.map(m=>m.value).sort((a,b)=>a-b),middle=Math.floor(numbers.length/2);
    return {date,count:items.length,known:numbers.length,exact:values.every(m=>m.exact),median:numbers.length?(numbers.length%2?numbers[middle]!:(numbers[middle-1]!+numbers[middle]!)/2):null};
  });
}

/** Fixed publication cohort, last observation per Beijing day/week. No carry-forward or synthetic daily traffic. */
export function feedbackPerformanceTrend(rows: FeedbackAnalyticsRow[], metric: FeedbackAnalyticsMetric, period: 'day' | 'week') {
  const step = period === 'day' ? 1 : 7;
  const buckets = new Map<number, Map<string, MetricValue>>();
  for (const row of rows) for (const snapshot of row.historySeries) {
    const day = Math.floor((Date.parse(snapshot.observedAt) + 8 * 3600_000) / dayMs);
    const bucket = period === 'day' ? day : day - ((day + 3) % 7 + 7) % 7;
    if (!buckets.has(bucket)) buckets.set(bucket, new Map());
    buckets.get(bucket)!.set(row.publication.id, snapshot.metrics[metric]);
  }
  const entries = [...buckets].sort(([a], [b]) => a - b);
  return entries.map(([day, values], i) => {
    const known = [...values.values()].filter(available);
    return { date: dayString(day * dayMs), time: day * dayMs, known: known.length, total: rows.length,
      value: known.length === rows.length && rows.length > 0 ? known.reduce((sum, m) => sum + m.value, 0) : null,
      exact: known.every(m => m.exact), gapBefore: i > 0 && day - entries[i - 1]![0] > step };
  });
}

export function feedbackScatter(rows: FeedbackAnalyticsRow[], metric: 'saves' | 'likes' | 'comments' | 'shares') {
  return rows.flatMap(row => {
    const x = row.current?.metrics.views, y = row.current?.metrics[metric];
    return available(x) && available(y) ? [{ id: row.publication.id, title: row.publication.title, account: row.account.name, x: x.value, y: y.value, exact: x.exact && y.exact }] : [];
  });
}

export function feedbackDateRange(preset: Exclude<FeedbackDatePreset, 'custom'>, now = new Date()) {
  if (preset === 'all') return { publishedFrom: '', publishedTo: '' };
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const end = Date.parse(`${today}T00:00:00Z`);
  return { publishedFrom: preset === 'month' ? `${today.slice(0, 7)}-01` : dayString(end - (preset === '7d' ? 6 : 29) * dayMs), publishedTo: today };
}

/** Counts registered publications, never infers daily traffic from lifetime totals. */
export function feedbackPublicationTrend(analysis: ReturnType<typeof buildFeedbackAnalytics>, platform: FeedbackPlatform) {
  const groups = analysis.groups.publishDates.filter(group => group.platform === platform);
  const dated = groups.filter(group => group.filterValue);
  const unknown = groups.find(group => !group.filterValue)?.publicationCount ?? 0;
  const empty = { unit: 'day' as const, stepDays: 1, unknown, points: [] as Array<{ date: string; endDate: string; count: number }> };
  if (!dated.length) return empty;
  const from = analysis.filtersNormalized.publishedFrom || dated[0]!.filterValue;
  const to = analysis.filtersNormalized.publishedTo || dated[dated.length - 1]!.filterValue;
  const start = Date.parse(`${from}T00:00:00Z`), end = Date.parse(`${to}T00:00:00Z`);
  const days = Math.round((end - start) / dayMs) + 1;
  // At most 60 bars even for a very long custom range. Labels disclose the bucket size.
  const stepDays = Math.max(1, Math.ceil(days / 60));
  const points = Array.from({ length: Math.ceil(days / stepDays) }, (_, i) => ({
    date: dayString(start + i * stepDays * dayMs), endDate: dayString(Math.min(end, start + ((i + 1) * stepDays - 1) * dayMs)), count: 0
  }));
  for (const group of dated) {
    const index = Math.floor((Date.parse(`${group.filterValue}T00:00:00Z`) - start) / (dayMs * stepDays));
    if (points[index]) points[index]!.count += group.publicationCount;
  }
  return { unit: 'day' as const, stepDays, unknown, points };
}
