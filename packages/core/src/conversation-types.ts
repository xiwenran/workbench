/** 图言只持有会话关联；正文与工具记录始终以 Codex 原生 thread 为准。 */
export interface ConversationLink {
  threadId: string;
  cwd: string;
  projectId?: string;
  artifactPaths?: string[];
  createdAt: string;
}

export interface CodexThread {
  id: string;
  cwd?: string;
  status?: string | { type?: string };
  turns?: CodexTurn[];
  [key: string]: unknown;
}

export interface CodexTurn {
  id: string;
  status: string;
  items?: Array<{ type: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

export interface ConversationEvent {
  method: string;
  params: Record<string, unknown>;
  requestId?: string;
}

export interface ConversationListResult {
  threads: CodexThread[];
  nextCursor: string | null;
}

export interface ConversationPreferences {
  pinnedThreads: Array<{ id: string; title: string; cwd: string }>;
  collapsedCwds: string[];
}

export interface ConversationReadResult {
  thread: CodexThread;
  turns: CodexTurn[];
  link?: ConversationLink;
}

export interface ConversationStartInput {
  cwd: string;
  projectId?: string;
  model?: string;
}

export interface ConversationTurnInput {
  text: string;
  skillPaths?: Array<{ name: string; path: string }>;
}

export interface ConversationApprovalInput {
  decision?: string;
  answers?: Record<string, { answers: string[] }>;
  permissions?: Record<string, unknown>;
  scope?: "turn" | "session";
}

export interface ConversationToolResult {
  summary: string;
  artifactPaths: string[];
  [key: string]: unknown;
}
