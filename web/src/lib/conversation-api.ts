import type {
  CodexThread, ConversationApprovalInput, ConversationEvent, ConversationListResult,
  ConversationReadResult, ConversationStartInput, ConversationTurnInput
} from "@core/conversation-types.js";

const base = "/api/conversations";
export type ConversationPreferences = {
  pinnedThreads: Array<{ id: string; title: string; cwd: string }>;
  collapsedCwds: string[];
};

async function request<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(payload.error ?? `请求失败（${response.status}）`);
  }
  return response.json() as Promise<T>;
}

export const conversationApi = {
  preferences() { return request<ConversationPreferences>(`${base}/preferences`); },
  savePreferences(input: ConversationPreferences) { return request<ConversationPreferences>(`${base}/preferences`, "PUT", input); },
  list(cwd?: string, cursor?: string, scan = false) {
    const query = new URLSearchParams();
    if (cwd) query.set("cwd", cwd);
    if (cursor) query.set("cursor", cursor);
    if (scan) query.set("scan", "1");
    return request<ConversationListResult>(query.size ? `${base}?${query}` : base);
  },
  start(input: ConversationStartInput) {
    return request<{ thread: CodexThread }>(base, "POST", input);
  },
  read(id: string) {
    return request<ConversationReadResult>(`${base}/${encodeURIComponent(id)}`);
  },
  send(id: string, input: ConversationTurnInput) {
    return request<{ turnId: string }>(`${base}/${encodeURIComponent(id)}/turns`, "POST", input);
  },
  interrupt(id: string) {
    return request<{ ok: true }>(`${base}/${encodeURIComponent(id)}/interrupt`, "POST");
  },
  skills(cwd: string) {
    return request<{ skills: Array<{ name: string; description?: string; path?: string }> }>(
      `${base}/skills?cwd=${encodeURIComponent(cwd)}`
    );
  },
  approve(id: string, requestId: string, input: ConversationApprovalInput) {
    return request<{ ok: true }>(
      `${base}/${encodeURIComponent(id)}/approvals/${encodeURIComponent(requestId)}`, "POST", input
    );
  },
  events(id: string, onEvent: (event: ConversationEvent) => void, onError: () => void) {
    const source = new EventSource(`${base}/${encodeURIComponent(id)}/events`);
    source.onmessage = (message) => {
      try { onEvent(JSON.parse(message.data) as ConversationEvent); } catch { /* malformed event */ }
    };
    source.onerror = onError;
    return () => source.close();
  }
};
