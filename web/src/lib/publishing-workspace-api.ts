import type { PublishingWorkspaceState } from '@core/publishing-workspace.js';

export type PublishingWorkspaceView = PublishingWorkspaceState & {
  connection?: { address: string; apiKeyConfigured: boolean; sessionOnly: true };
  schedulerRunning: boolean;
  schedulerError?: string;
  accountStates: Array<{ bindingId: string; stop?: { reason: string; at: string }; locked: boolean; digest: string; attempts: unknown[] }>;
};

async function request(projectId: string, suffix = '', body?: object): Promise<PublishingWorkspaceView> {
  const response = await fetch(`/api/publishing/projects/${encodeURIComponent(projectId)}${suffix}`, {
    credentials: 'same-origin',
    ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : '请求未完成');
  return data;
}

export const publishingWorkspaceApi = {
  read: (projectId: string) => request(projectId),
  mutate: (projectId: string, suffix: string, body: object) => request(projectId, suffix, body),
};
