import type { ProjectContentItem } from "@core/project-content-store.js";

export type { ProjectContentItem } from "@core/project-content-store.js";

async function request<T>(method: "GET" | "POST", url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(error.error ?? `HTTP ${response.status}`);
  }
  return response.json() as Promise<T>;
}

function base(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/contents`;
}

export const projectContentApi = {
  async list(projectId: string): Promise<ProjectContentItem[]> {
    const result = await request<{ items: ProjectContentItem[] }>("GET", base(projectId));
    return result.items;
  },
  get(projectId: string, contentId: string) {
    return request<{ item: ProjectContentItem; text?: string }>("GET", `${base(projectId)}/${encodeURIComponent(contentId)}`);
  },
  async save(projectId: string, input: { title: string; text: string; source?: ProjectContentItem["source"] }) {
    const result = await request<{ item: ProjectContentItem }>("POST", base(projectId), input);
    return result.item;
  },
  async confirm(projectId: string, contentId: string) {
    const result = await request<{ item: ProjectContentItem }>("POST", `${base(projectId)}/${encodeURIComponent(contentId)}/confirm`);
    return result.item;
  },
  trash(projectId: string, contentId: string) {
    return request<{ trashed: string[]; failed: { path: string; message: string }[] }>(
      "POST", `${base(projectId)}/${encodeURIComponent(contentId)}/trash`
    );
  }
};
