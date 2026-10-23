import type { FeedbackPlatform, FeedbackPreview, FeedbackView } from '@core/operations-feedback.js';
import type { FeedbackImportInput, FeedbackMapping } from '@core/operations-feedback-import.js';
import type { FeedbackSourceStatus } from '@core/operations-feedback-sources.js';
async function request<T>(project: string, suffix = '', body?: unknown): Promise<T> {
  const response = await fetch(`/api/operations-feedback/projects/${encodeURIComponent(project)}${suffix}`, {
    method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  });
  const data = await response.json().catch(() => { throw new Error('工作台返回了无法读取的数据'); });
  if (!response.ok) throw new Error(data.error || '数据操作未完成');
  return data;
}
export const operationsFeedbackApi = {
  view: (project: string) => request<FeedbackView>(project),
  addAccount: (project: string, input: { platform: FeedbackPlatform; name: string; platformAccountId: string }) => request<FeedbackView['accounts'][number]>(project,'/accounts',input),
  addPublication: (project: string, input: { accountId: string; platformPostId: string; title: string; url?: string; publishedAt?: string; topic?: string }) => request(project,'/publications',input),
  inspect: (project: string, input: { text: string; format: 'csv' | 'json' }) => request<{ columns: string[]; rowCount: number; suggestedMapping: FeedbackMapping }>(project,'/inspect',input),
  preview: (project: string, input: FeedbackImportInput & { accountId: string }) => request<FeedbackPreview>(project,'/preview',input),
  confirm: (project: string, token: string) => request<{ duplicate: boolean; imported: number }>(project,'/confirm',{ token, confirmed: true }),
  check: (project: string, source: 'bitbrowser' | 'yixiaoer', url?: string) => request<FeedbackSourceStatus>(project,'/source-check',{ source, ...(url ? { url } : {}) })
};
