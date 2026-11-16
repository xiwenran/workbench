import type { ResearchAccount, ResearchEnvironment, ResearchInput, ResearchJob } from '@core/social-research/workspace.js';
import type { NativePlatform } from '@core/social-research/native.js';
import type { AssistantResult, AssistantResultKind } from '@core/personal-assistant-preview.js';
import type { CommentCursor, CommentPage, CommentPlatform, TopicsView } from '@core/social-research/yizhuan-topics.js';
import type { AuthorTopic, AuthorWorksResponse } from '@core/social-research/author-works.js';
export type { AssistantResult, AssistantResultKind };
export type ResearchJobSummary = Omit<ResearchJob, 'items'> & { itemCount: number };
export interface ResearchSetup { root: string; supported: boolean; reason: string; platform: string; arch: string; freeBytes: number; minimumFreeBytes: number; configured: boolean; termsUrl: string; windowsNotice: string;
  progress: { status: 'idle' | 'running' | 'complete' | 'failed'; message: string; downloadedBytes?: number; totalBytes?: number; percent?: number } }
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
  downloadUrl: (id: string, jobId: string, index: number, fileIndex: number) => `/api/research/${project(id)}/${encodeURIComponent(jobId)}/downloads/${index}/files/${fileIndex}`,
  setup: () => request<ResearchSetup>('setup'),
  directory: (root: string, useExisting: boolean) => request<ResearchSetup>('setup/directory', { root, useExisting }),
  installEnvironment: () => request<ResearchSetup>('setup/install', { acceptLicenses: true }),
  installApp: (platform: NativePlatform, file: string) => request<{ state: string }>('setup/app', { platform, file }),
  accounts: (id: string) => request<ResearchAccount[]>(`projects/${encodeURIComponent(id)}/accounts`),
  authorWorks: (id: string, accountId: string, refresh: boolean, signal: AbortSignal) =>
    request<AuthorWorksResponse | null>(`${account(id, accountId)}/works${refresh ? '/refresh' : ''}`, refresh ? {} : undefined, signal),
  authorTopics: (id: string, accountId: string, sampleId: string, signal: AbortSignal) =>
    request<AuthorTopic[]>(`${account(id, accountId)}/topics`, { sampleId }, signal),
  addAccount: (id: string, input: { name: string; platform: NativePlatform; url: string }) =>
    request<ResearchAccount>(`projects/${encodeURIComponent(id)}/accounts`, input),
  list: (id: string) => request<ResearchJobSummary[]>(project(id)),
  get: (id: string, jobId: string) => request<ResearchJob>(`${project(id)}/${encodeURIComponent(jobId)}`),
  cancel: (id: string, jobId: string) => request<ResearchJob>(`${project(id)}/${encodeURIComponent(jobId)}/cancel`, {}),
  retry: (id: string, jobId: string) => request<ResearchJob>(`${project(id)}/${encodeURIComponent(jobId)}/retry`, {}),
  start: (id: string, input: ResearchInput) => request<ResearchJob>(project(id), input),
  environment: (platform: NativePlatform) => request<ResearchEnvironment>(`environment/${platform}`),
  device: (platform: NativePlatform, action: 'start' | 'stop') => request<{ state: string }>(`device/${platform}/${action}`, {})
};
