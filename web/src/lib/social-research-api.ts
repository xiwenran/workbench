import type { ResearchAccount, ResearchInput, ResearchJob } from '@core/social-research/workspace.js';
import type { NativePlatform } from '@core/social-research/native.js';
import type { AssistantResult, AssistantResultKind } from '@core/personal-assistant-preview.js';
import type { CommentCursor, CommentPage, CommentPlatform, TopicsView } from '@core/social-research/yizhuan-topics.js';
import type { AuthorTopic, AuthorWorksResponse } from '@core/social-research/author-works.js';
export type { AssistantResult, AssistantResultKind };
export type ResearchJobSummary = Omit<ResearchJob, 'items'> & { itemCount: number };
export interface TopicRadarMetrics { views?: number; likes?: number; favorites?: number; comments?: number; shares?: number }
export interface TopicRadarWork {
  work_uid: string;
  title: string;
  author: string;
  platform: string;
  topic?: string;
  publishedAt?: string;
  url?: string;
  interaction: number;
  metrics?: TopicRadarMetrics;
}
export interface TopicRadarWorksPage {
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  items: TopicRadarWork[];
}
export interface TopicRadarTopicGroup {
  topic: string;
  count: number;
  medianInteraction: number;
  platforms: string[];
  representatives: TopicRadarWork[];
}
export interface TopicRadarCadencePoint { date: string; count: number }
export interface TopicRadarTrack {
  label: string;
  platforms: string[];
  kpi: {
    totalWorks: number;
    monitoredAuthors: number;
    recent7dWorks: number;
    medianInteraction: number;
    byPlatform: Record<string, number>;
  };
  topics: TopicRadarTopicGroup[];
  cadence: TopicRadarCadencePoint[];
  top5: TopicRadarWork[];
}
export interface TopicRadarRunStatus {
  status?: string;
  last_run_at?: string;
  first_run_at?: string;
  trigger?: string;
  api_calls?: number;
  zero_platforms?: string[];
  total_stored_works?: number;
  new_snapshots_added?: number;
  filtered_noise_count?: number;
  errors?: string[];
}
export interface TopicRadarDashboardData {
  schemaVersion?: number;
  updatedAt?: string;
  platformLabels?: Record<string, string>;
  runStatus?: TopicRadarRunStatus;
  tracks: Record<string, TopicRadarTrack>;
}
export interface TopicRadarHotTopic { id?: string; rank: number; title: string; hot: number; url?: string }
export interface TopicRadarSnapshot {
  available: boolean;
  refreshing: boolean;
  dataDir?: string;
  scriptAvailable?: boolean;
  schedule?: { configured: boolean; label: string };
  dashboard: TopicRadarDashboardData | null;
  runState?: TopicRadarRunStatus | null;
  hotTopics?: { fetchedAt?: string; total?: number; items: TopicRadarHotTopic[] } | null;
}
async function request<T>(url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/research/${url}`, {
    method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', signal,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  });
  const result = await response.json().catch(() => { throw new Error('工作台返回了无法读取的结果，请重试'); });
  if (!response.ok) throw new Error(result.error || '采集操作未完成');
  return result as T;
}
const project = (id: string) => `projects/${encodeURIComponent(id)}/jobs`;
const assistantResults = (id: string) => `projects/${encodeURIComponent(id)}/assistant-results`;
const account = (projectId: string, accountId: string) => `projects/${encodeURIComponent(projectId)}/accounts/${encodeURIComponent(accountId)}`;
export const socialResearchApi = {
  topics: (signal?: AbortSignal) => request<TopicsView>('topics', undefined, signal),
  refreshTopics: () => request<TopicsView>('topics/refresh', {}),
  topicComments: (platform: CommentPlatform, input: string, cursor?: CommentCursor, signal?: AbortSignal) =>
    request<CommentPage>('topics/comments', { platform, input, cursor }, signal),
  assistantAvailable: (id: string, signal?: AbortSignal) => request<{ available: boolean }>(assistantResults(id), undefined, signal),
  assistantResult: (id: string, kind: AssistantResultKind, key: string, signal?: AbortSignal) =>
    request<AssistantResult>(`${assistantResults(id)}/${encodeURIComponent(kind)}/${encodeURIComponent(key)}`, undefined, signal),
  accounts: (id: string) => request<ResearchAccount[]>(`projects/${encodeURIComponent(id)}/accounts`),
  authorWorks: (id: string, accountId: string, refresh: boolean, signal: AbortSignal) =>
    request<AuthorWorksResponse | null>(`${account(id, accountId)}/works${refresh ? '/refresh' : ''}`, refresh ? {} : undefined, signal),
  authorTopics: (id: string, accountId: string, sampleId: string, signal: AbortSignal) =>
    request<AuthorTopic[]>(`${account(id, accountId)}/topics`, { sampleId }, signal),
  addAccount: (id: string, input: { name: string; platform: NativePlatform; url: string }) =>
    request<ResearchAccount>(`projects/${encodeURIComponent(id)}/accounts`, input),
  list: (id: string) => request<ResearchJobSummary[]>(project(id)),
  radarDashboard: (signal?: AbortSignal) => request<TopicRadarSnapshot>('radar-dashboard', undefined, signal),
  refreshRadarDashboard: () => request<TopicRadarSnapshot>('radar-dashboard/refresh', {}),
  radarWorks: (
    query: { track?: string; topic?: string; platform?: string; q?: string; sort?: 'interaction' | 'date'; limit?: number; offset?: number },
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams();
    if (query.track && query.track !== 'all') params.set('track', query.track);
    if (query.topic && query.topic !== 'all') params.set('topic', query.topic);
    if (query.platform && query.platform !== 'all') params.set('platform', query.platform);
    if (query.q?.trim()) params.set('q', query.q.trim());
    if (query.sort) params.set('sort', query.sort);
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    if (query.offset !== undefined) params.set('offset', String(query.offset));
    const suffix = params.toString();
    return request<TopicRadarWorksPage>(`radar-works${suffix ? `?${suffix}` : ''}`, undefined, signal);
  },
  get: (id: string, jobId: string) => request<ResearchJob>(`${project(id)}/${encodeURIComponent(jobId)}`),
  cancel: (id: string, jobId: string) => request<ResearchJob>(`${project(id)}/${encodeURIComponent(jobId)}/cancel`, {}),
  start: (id: string, input: ResearchInput) => request<ResearchJob>(project(id), input)
};
