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
  collectorAvailable?: boolean;
  schedule?: { configured: boolean; label: string };
  dashboard: TopicRadarDashboardData | null;
  runState?: TopicRadarRunStatus | null;
  hotTopics?: { fetchedAt?: string; total?: number; items: TopicRadarHotTopic[] } | null;
}

export interface TopicRadarImportInput {
  fileName: string;
  format?: 'json' | 'csv';
  content: string;
  themeGroup?: string;
  platform?: string;
}

export interface TopicRadarImportResult {
  ok: boolean;
  imported?: number;
  importedCount?: number;
  skipped?: number;
  totalWorks?: number;
  snapshot?: TopicRadarSnapshot;
}

async function request<T>(url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/research/${url}`, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  });
  const result = await response.json().catch(() => { throw new Error('工作台返回了无法解析的结果，请重试。'); });
  if (!response.ok) throw new Error(result.error || '选题参考操作未完成');
  return result as T;
}

export const socialResearchApi = {
  radarDashboard: (signal?: AbortSignal) => request<TopicRadarSnapshot>('radar-dashboard', undefined, signal),
  refreshRadarDashboard: () => request<TopicRadarSnapshot>('radar-dashboard/refresh', {}),
  importRadarSnapshot: (input: TopicRadarImportInput) =>
    request<TopicRadarImportResult>('radar/import', input),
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
};
