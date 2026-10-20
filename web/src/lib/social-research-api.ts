import type { ResearchAccount, ResearchEnvironment, ResearchInput, ResearchJob } from '@core/social-research/workspace.js';
import type { NativePlatform } from '@core/social-research/native.js';
export type ResearchJobSummary = Omit<ResearchJob, 'items'> & { itemCount: number };
async function request<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api/research/${url}`, {
    method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  });
  const result = await response.json().catch(() => { throw new Error('工作台返回了无法读取的结果，请重试'); });
  if (!response.ok) throw new Error(result.error || '采集操作未完成');
  return result as T;
}
const project = (id: string) => `projects/${encodeURIComponent(id)}/jobs`;
export const socialResearchApi = {
  accounts: (id: string) => request<ResearchAccount[]>(`projects/${encodeURIComponent(id)}/accounts`),
  addAccount: (id: string, input: { name: string; platform: NativePlatform; url: string }) =>
    request<ResearchAccount>(`projects/${encodeURIComponent(id)}/accounts`, input),
  list: (id: string) => request<ResearchJobSummary[]>(project(id)),
  get: (id: string, jobId: string) => request<ResearchJob>(`${project(id)}/${encodeURIComponent(jobId)}`),
  start: (id: string, input: ResearchInput) => request<ResearchJob>(project(id), input),
  environment: (platform: NativePlatform) => request<ResearchEnvironment>(`environment/${platform}`),
  device: (platform: NativePlatform, action: 'start' | 'stop') => request<{ state: string }>(`device/${platform}/${action}`, {})
};
