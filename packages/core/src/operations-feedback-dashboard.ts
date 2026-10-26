import type { FeedbackPlatform } from './operations-feedback.js';
import type { buildFeedbackAnalytics } from './operations-feedback-analytics.js';

export type FeedbackDatePreset = 'all' | '7d' | '30d' | 'month' | 'custom';
const dayMs = 86_400_000;
const dayString = (time: number) => new Date(time).toISOString().slice(0, 10);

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
