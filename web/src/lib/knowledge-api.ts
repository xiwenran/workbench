import type { KnowledgeConnection, KnowledgeEntry } from "@core/knowledge-library.js";
export type { KnowledgeConnection } from "@core/knowledge-library.js";
export interface KnowledgeStatus {
  configured: boolean;
  connection: KnowledgeConnection | null;
  health: { ok: boolean; error?: string; code?: string };
}
export interface KnowledgeList {
  entries: KnowledgeEntry[];
  truncated: boolean;
  scanned: number;
}
export interface KnowledgeSearch {
  results: { path: string; name: string; snippet: string }[];
  truncated: boolean;
  scanned: number;
}
export interface KnowledgeDocument { path: string; name: string; content: string; size: number; modifiedAt: string }

export class KnowledgeApiError extends Error {
  constructor(message: string, public readonly code?: string) { super(message); }
}
async function request<T>(method: string, action: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api/knowledge/${action}`, {
    method, credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null) as { error?: string; code?: string } | null;
    throw new KnowledgeApiError(result?.error || "知识库读取失败，请重试。", result?.code);
  }
  return response.json() as Promise<T>;
}
export const knowledgeApi = {
  status: () => request<KnowledgeStatus>("GET", "status"),
  register: (connection: KnowledgeConnection) => request<KnowledgeStatus>("PUT", "register", connection),
  remove: () => request<KnowledgeStatus>("DELETE", "remove"),
  list: (directory: string) => request<KnowledgeList>("GET", `list?directory=${encodeURIComponent(directory)}`),
  search: (query: string) => request<KnowledgeSearch>("GET", `search?q=${encodeURIComponent(query)}`),
  read: (path: string) => request<KnowledgeDocument>("GET", `read?path=${encodeURIComponent(path)}`)
};
