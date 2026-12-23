export interface ConversationTokenCounts {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export interface ConversationTokenUsage {
  last: ConversationTokenCounts;
  total: ConversationTokenCounts;
  modelContextWindow: number | null;
}

export interface ConversationUsageSnapshot {
  threadId: string;
  source: "codex-session";
  usage: ConversationTokenUsage | null;
  reason?: string;
}
