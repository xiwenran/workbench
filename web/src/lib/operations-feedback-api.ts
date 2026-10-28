import type { FeedbackPlatform, FeedbackPreview, FeedbackView, FeedbackPublication } from '@core/operations-feedback.js';
import type { FeedbackImportInput, FeedbackMapping } from '@core/operations-feedback-import.js';
import type { FeedbackSourceStatus } from '@core/operations-feedback-sources.js';
export interface FeedbackCollectionPlan {
  accountId: string;
  source?: 'yixiaoer' | 'bitbrowser';
  bindingKey?: string;
  enabled: boolean;
  intervalHours: 6 | 12 | 24;
  mapping: FeedbackMapping;
  nextRunAt: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  state: 'idle' | 'running' | 'success' | 'failed';
  message: string;
}
export interface YixiaoerFeedbackFetch {
  source?: 'yixiaoer' | 'bitbrowser';
  token: string;
  columns: string[];
  suggestedMapping: FeedbackMapping;
  rowCount: number;
  sampleRows: Record<string, unknown>[];
  coverage: string;
  observedAt: string;
}
export type OperationsFeedbackView = FeedbackView & { collectionPlans?: FeedbackCollectionPlan[] };
async function request<T>(project: string, suffix = '', body?: unknown, timeoutMs = 60_000): Promise<T> {
  const controller = new AbortController(); let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new Error('读取超时，请重试；已显示的本地数据会保留。')); controller.abort(); }, timeoutMs); });
  const operation = async () => {
    const response = await fetch(`/api/operations-feedback/projects/${encodeURIComponent(project)}${suffix}`, {
      method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    });
    const data = await response.json().catch(() => { throw new Error('工作台返回了无法读取的数据'); });
    if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : '数据操作未完成');
    return data as T;
  };
  try { return await Promise.race([operation(), timeout]); } finally { clearTimeout(timer!); }
}
export const operationsFeedbackApi = {
  platformTrend: (project:string,input:{accountId?:string;platform:'xhs'|'douyin';startDate:string;endDate:string}) => request<import('@core/operations-feedback-platform-trend.js').PlatformTrend>(project,'/platform-trend',input),
  view: (project: string) => request<OperationsFeedbackView>(project, '', undefined, 8_000),
  addAccount: (project: string, input: { platform: FeedbackPlatform; name: string; platformAccountId: string }) => request<FeedbackView['accounts'][number]>(project,'/accounts',input),
  addPublication: (project: string, input: { accountId: string; platformPostId: string; title: string; url?: string; publishedAt?: string; topic?: string }) => request(project,'/publications',input),
  updateMetadata: (project: string, publicationId: string, input: { topic?: string; publishedAt?: string|null }) => request<FeedbackPublication>(project, `/publications/${encodeURIComponent(publicationId)}/metadata`, input),
  inspect: (project: string, input: { text: string; format: 'csv' | 'json' }) => request<{ columns: string[]; rowCount: number; suggestedMapping: FeedbackMapping }>(project,'/inspect',input),
  preview: (project: string, input: FeedbackImportInput & { accountId: string }) => request<FeedbackPreview>(project,'/preview',input),
  confirm: (project: string, token: string) => request<{ duplicate: boolean; imported: number }>(project,'/confirm',{ token, confirmed: true }),
  fetchYixiaoer: (project: string, accountId: string) => request<YixiaoerFeedbackFetch>(project, '/yixiaoer/fetch', { accountId }),
  previewYixiaoer: (project: string, token: string, mapping: FeedbackMapping) => request<FeedbackPreview>(project, '/yixiaoer/preview', { token, mapping, basis: 'lifetime', confirmedCumulative: true }),
  fetchBitbrowser: (project: string, accountId: string) => request<YixiaoerFeedbackFetch>(project, '/bitbrowser/fetch', { accountId }),
  previewBitbrowser: (project: string, token: string, mapping: FeedbackMapping) => request<FeedbackPreview & { source: 'bitbrowser' }>(project, '/bitbrowser/preview', { token, mapping, basis: 'lifetime', confirmedCumulative: true }),
  schedule: (project: string, input: { accountId: string; enabled: boolean; intervalHours: 6 | 12 | 24 }) => request<FeedbackCollectionPlan>(project, '/schedule', input),
  collect: (project: string, accountId: string) => request<{ imported: number; duplicate: boolean }>(project, '/collect', { accountId }),
  check: (project: string, source: 'bitbrowser' | 'yixiaoer', url?: string) => request<FeedbackSourceStatus>(project,'/source-check',{ source, ...(url ? { url } : {}) })
};
