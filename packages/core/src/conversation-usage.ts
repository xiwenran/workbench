import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import type { CodexThread } from "./conversation-types.js";

export interface ConversationTokenCounts {
  totalTokens: number; inputTokens: number; cachedInputTokens: number; outputTokens: number; reasoningOutputTokens: number;
}
export interface ConversationTokenUsage { last: ConversationTokenCounts; total: ConversationTokenCounts; modelContextWindow: number | null }
export interface ConversationUsageSnapshot { threadId: string; source: "codex-session"; usage: ConversationTokenUsage | null; reason?: string }
const MAX_BYTES = 32 * 1024 * 1024;
function counts(value: unknown): ConversationTokenCounts {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("原生用量记录不完整");
  const raw = value as Record<string, unknown>;
  const names = { totalTokens: "total_tokens", inputTokens: "input_tokens", cachedInputTokens: "cached_input_tokens", outputTokens: "output_tokens", reasoningOutputTokens: "reasoning_output_tokens" };
  const result = {} as ConversationTokenCounts;
  for (const [key, name] of Object.entries(names)) {
    const n = raw[name];
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new Error("原生用量记录包含无效计数");
    result[key as keyof ConversationTokenCounts] = n;
  }
  return result;
}

/** 只读工作台自己的已绑定线程，不扫描其他客户端，也不累加重复通知。 */
export async function readConversationUsage(home: string, thread: CodexThread): Promise<ConversationUsageSnapshot> {
  const empty: ConversationUsageSnapshot = { threadId: thread.id, source: "codex-session", usage: null, reason: "尚无原生用量记录" };
  if (thread.path === null || thread.path === undefined) return empty;
  if (typeof thread.path !== "string" || !path.isAbsolute(thread.path) || path.normalize(thread.path) !== thread.path || !path.isAbsolute(home) || await fs.realpath(home) !== home) throw new Error("用量记录路径无法确认");
  const relative = path.relative(home, thread.path);
  const parts = relative.split(path.sep);
  if (!["sessions", "archived_sessions"].includes(parts[0]!) || parts.some(part => part === ".." || part === "." || !part) || path.isAbsolute(relative) || !parts.at(-1)!.endsWith(".jsonl")) throw new Error("用量记录不属于工作台独立运行目录");
  let target = home;
  for (const part of parts) { target = path.join(target, part); if ((await fs.lstat(target)).isSymbolicLink()) throw new Error("用量记录包含重定向路径"); }
  const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > MAX_BYTES) throw new Error("用量记录类型或大小不支持");
    const bytes = Buffer.alloc(before.size + 1); let size = 0;
    while (size < bytes.length) { const read = await handle.read(bytes, size, bytes.length - size, null); if (!read.bytesRead) break; size += read.bytesRead; }
    const after = await handle.stat(), current = await fs.lstat(target);
    if (size > before.size || before.dev !== current.dev || before.ino !== current.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || await fs.realpath(target) !== target) throw new Error("用量记录读取期间变化，请刷新");
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)); } catch { throw new Error("用量记录不是有效 UTF-8"); }
    let identity = false, usage: ConversationTokenUsage | null = null;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let row: any;
      try { row = JSON.parse(line); } catch { throw new Error("用量记录尚未完整，请刷新"); }
      if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("用量记录格式无效");
      if (row.type === "session_meta") {
        if (identity || row.payload?.id !== thread.id) throw new Error("用量记录与当前会话归属不一致");
        identity = true;
      }
      if (row.type === "event_msg" && row.payload?.type === "token_count" && row.payload.info) {
        const info = row.payload.info, window = info.model_context_window;
        if (window !== null && window !== undefined && (typeof window !== "number" || !Number.isSafeInteger(window) || window <= 0)) throw new Error("原生上下文窗口计数无效");
        usage = { last: counts(info.last_token_usage), total: counts(info.total_token_usage), modelContextWindow: window ?? null };
      }
    }
    if (!identity) throw new Error("用量记录缺少会话归属");
    return usage ? { threadId: thread.id, source: "codex-session", usage } : empty;
  } finally { await handle.close(); }
}
