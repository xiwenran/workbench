import type { ProjectContentItem } from "@core/project-content-store.js";
import { isTauriRuntime } from "./tauri-bridge.js";

export type { ProjectContentItem } from "@core/project-content-store.js";

type RustHistoryItem = {
  id: string;
  title: string;
  kind: "image" | "text" | "pptx";
  tool: string;
  projectId: string;
  projectName?: string;
  timestamp: number;
  status: "confirmed" | "draft";
  source?: ProjectContentItem["source"];
  files?: Array<{ name?: string; image?: boolean }>;
};

function mapRustHistoryItem(raw: RustHistoryItem): ProjectContentItem & { projectId: string } {
  const files = Array.isArray(raw.files) ? raw.files : [];
  const firstImage = files.find(f => f?.image && f?.name);
  const firstFile = files[0]?.name ?? "";
  const preview = firstImage?.name
    ? `/api/history/file?projectId=${encodeURIComponent(raw.projectId)}&id=${encodeURIComponent(raw.id)}&name=${encodeURIComponent(firstImage.name)}`
    : undefined;
  return {
    id: raw.id,
    projectId: raw.projectId,
    title: raw.title || "未命名记录",
    tool: raw.tool || "创作会话",
    kind: raw.kind || "text",
    status: raw.status === "confirmed" ? "confirmed" : "draft",
    timestamp: Number(raw.timestamp) || 0,
    path: raw.projectName ? `${raw.projectName}/${firstFile || raw.id}` : (firstFile || raw.id),
    preview,
    source: raw.source,
  } as ProjectContentItem & { projectId: string };
}

async function request<T>(method: "GET" | "POST", url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    credentials: "same-origin",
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
  async listAll(): Promise<{ items: Array<ProjectContentItem & { projectId: string }>; errors: string[] }> {
    const result = await request<{ items?: RustHistoryItem[]; errors?: string[] }>("GET", "/api/history");
    const items = Array.isArray(result?.items) ? result.items.map(mapRustHistoryItem) : [];
    const errors = Array.isArray(result?.errors) ? result.errors : [];
    return { items, errors };
  },
  async list(projectId: string): Promise<ProjectContentItem[]> {
    if (isTauriRuntime()) {
      const all = await projectContentApi.listAll();
      return all.items.filter(item => item.projectId === projectId);
    }
    const result = await request<{ items: ProjectContentItem[] }>("GET", base(projectId));
    return result.items;
  },
  async get(projectId: string, contentId: string) {
    if (isTauriRuntime()) {
      const result = await request<{ item: RustHistoryItem; text?: string; previewError?: string }>(
        "GET",
        `/api/history/detail?projectId=${encodeURIComponent(projectId)}&id=${encodeURIComponent(contentId)}`
      );
      return { item: mapRustHistoryItem(result.item), text: result.text ?? result.previewError ?? "" };
    }
    return request<{ item: ProjectContentItem; text?: string }>("GET", `${base(projectId)}/${encodeURIComponent(contentId)}`);
  },
  async save(projectId: string, input: { title: string; text: string; source?: ProjectContentItem["source"] }) {
    const result = await request<{ item: ProjectContentItem }>("POST", base(projectId), input);
    return result.item;
  },
  async confirm(projectId: string, contentId: string) {
    if (isTauriRuntime()) {
      const result = await request<{ item?: RustHistoryItem }>("POST", "/api/history/confirm", { projectId, id: contentId });
      if (result?.item) return mapRustHistoryItem(result.item);
      const detail = await projectContentApi.get(projectId, contentId);
      return { ...detail.item, status: "confirmed" as const };
    }
    const result = await request<{ item: ProjectContentItem }>("POST", `${base(projectId)}/${encodeURIComponent(contentId)}/confirm`);
    return result.item;
  },
  async trash(projectId: string, contentId: string) {
    if (isTauriRuntime()) {
      const preview = await request<{ revision?: string }>("POST", "/api/history/trash/preview", { projectId, id: contentId });
      await request<unknown>("POST", "/api/history/trash", {
        projectId,
        id: contentId,
        revision: preview?.revision ?? "",
        confirm: true
      });
      return { trashed: [contentId], failed: [] };
    }
    return request<{ trashed: string[]; failed: { path: string; message: string }[] }>(
      "POST", `${base(projectId)}/${encodeURIComponent(contentId)}/trash`
    );
  }
};
