import type { ProjectContentItem } from "@core/project-content-store.js";
import type { CodexThread, ConversationTurnInput } from "@core/conversation-types.js";
import { getCatalog } from "@core/skill-catalog-registry.js";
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

export type OwnedProjectContent = ProjectContentItem & { projectId: string; imageUrls?: string[] };
export type OpenedHistoryDraft = { thread: CodexThread; draftState: { draft: string; attachments?: NonNullable<ConversationTurnInput["attachments"]> } };

function mapRustHistoryItem(raw: RustHistoryItem): OwnedProjectContent {
  const files = Array.isArray(raw.files) ? raw.files : [];
  const imageUrls = files.flatMap(file => file?.image && file.name
    ? [`/api/history/file?projectId=${encodeURIComponent(raw.projectId)}&id=${encodeURIComponent(raw.id)}&name=${encodeURIComponent(file.name)}`] : []);
  const firstFile = files[0]?.name ?? "";
  return {
    id: raw.id,
    projectId: raw.projectId,
    title: raw.title || "未命名记录",
    tool: raw.tool || "创作会话",
    kind: raw.kind || "text",
    status: raw.status === "confirmed" ? "confirmed" : "draft",
    timestamp: Number(raw.timestamp) || 0,
    path: raw.projectName ? `${raw.projectName}/${firstFile || raw.id}` : (firstFile || raw.id),
    preview: imageUrls[0],
    imageUrls,
    artifactId: raw.kind === "image" && /^(?:visual:|text-tool::)/.test(raw.id) ? raw.id : undefined,
    source: raw.source,
  };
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
  async listAll(): Promise<{ items: OwnedProjectContent[]; errors: string[] }> {
    const result = await request<{ items?: RustHistoryItem[]; errors?: string[] }>("GET", "/api/history");
    const items = Array.isArray(result?.items) ? result.items.map(mapRustHistoryItem) : [];
    const errors = Array.isArray(result?.errors) ? result.errors : [];
    return { items, errors };
  },
  async continueEditing(item: OwnedProjectContent, requestId: string): Promise<OpenedHistoryDraft> {
    const { projectId, id } = item;
    if (!id.startsWith("visual:")) return request("POST", "/api/history/continue", { projectId, id, requestId });
    const query = new URLSearchParams({ projectId, id });
    const previous = await request<{ settings?: object | null }>("GET", `/api/visual/history?${query}`);
    const catalog = getCatalog(item.tool);
    const aspectRatio = catalog?.aspectRatios.find(ratio => ratio.default)?.value ?? catalog?.aspectRatios[0]?.value;
    if (!previous.settings && !aspectRatio) throw new Error("原成品的创作类型暂不可用。");
    const settings = previous.settings ?? { skillName: item.tool, dimensions: {}, aspectRatio, sourceMode: "paste",
      sourceText: "", extraRequirements: "" };
    return request("POST", "/api/visual/start", { requestId, settings, origin: { projectId, id } });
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
