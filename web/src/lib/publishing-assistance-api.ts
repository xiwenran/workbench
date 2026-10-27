export interface AssistanceProposal {
  id: string; kind: 'task' | 'account' | 'settings'; target?: 'rongjing' | 'zhifa';
  value: Record<string, unknown>; digest: string; createdAt: string; applied?: boolean; dismissed?: boolean; baseHash?: string;
}
async function request(projectId: string, suffix = '', body?: object): Promise<{ proposals: AssistanceProposal[] }> {
  const response = await fetch(`/api/publishing-assistance/projects/${encodeURIComponent(projectId)}${suffix}`, {
    credentials: 'same-origin', cache: 'no-store',
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
  });
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : 'AI 填写建议读取失败');
  return data;
}
export const assistanceApi = {
  read: (projectId: string) => request(projectId),
  applySettings: (projectId: string, id: string, digest: string) => request(projectId, `/proposals/${encodeURIComponent(id)}/apply`, { digest, confirmed: true }),
  dismiss: (projectId: string, id: string, digest: string) => request(projectId, `/proposals/${encodeURIComponent(id)}/dismiss`, { digest, confirmed: true })
};
