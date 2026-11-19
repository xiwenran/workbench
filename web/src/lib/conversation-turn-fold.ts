/**
 * 每轮回答的过程折叠策略（移植自 Grox `lib/processFold.ts`，类型判断改为 Codex 原生 item.type）。
 *
 * 运行中的回合展开过程；回合结束后，思考、中间文字和工具统一收进一张
 * 「已处理 · N 段思考 · N 段文字 · N 个工具 · 耗时」卡片并默认折叠，最终回答独立于折叠的过程区。
 * 手动展开／收起按「会话 + 回合」记住，优先于默认策略，滚动重挂载时不回弹。
 */
import { hasFinalAgentText, type TimelineEntry, type TimelineItem } from "./conversation-timeline.js";

export type FoldKind = "user" | "thinking" | "text" | "check" | "tool";

/** 直接按原生类型分类；未登记的新类型一律当作工具，保证能在过程里查看。 */
export function foldKind(item: Pick<TimelineItem, "type">): FoldKind {
  if (item.type === "userMessage") return "user";
  if (item.type === "reasoning" || item.type === "reasoningSummary") return "thinking";
  if (item.type === "agentMessage" || item.type === "exitedReviewMode") return "text";
  if (item.type === "hookRun") return "check";
  return "tool";
}

const text = (value: unknown) => typeof value === "string" ? value : "";

export function reportedFailure(item: TimelineItem): boolean {
  const result = item.result && typeof item.result === "object" ? item.result as Record<string, unknown> : {};
  return item.success === false || item.isError === true || result.isError === true || result.success === false;
}

export function needsAttention(item: TimelineItem): boolean {
  return ["failed", "blocked", "declined", "error", "waitingForApproval", "waitingForUserInput"].includes(text(item.status))
    || Boolean(item.failure || item.error) || reportedFailure(item) || typeof item.exitCode === "number" && item.exitCode !== 0;
}

export type SplitTurn = {
  users: TimelineEntry[];
  /** 卡片内容：思考、中间文字与工具，保持原生顺序。 */
  process: TimelineEntry[];
  /** 折叠区外的最终回答；运行中只有末尾正在输出的正文。 */
  final?: TimelineEntry;
  /** 需要留意的过程项，提示不随过程折叠隐藏。 */
  attention: TimelineEntry[];
  checks: TimelineEntry[];
};

export function splitTurn(entries: TimelineEntry[], running: boolean): SplitTurn {
  const users = entries.filter((entry) => foldKind(entry.item) === "user");
  const checks = entries.filter((entry) => foldKind(entry.item) === "check");
  const rest = entries.filter((entry) => !["user", "check"].includes(foldKind(entry.item)));
  const last = rest[rest.length - 1];
  const latestFirst = running ? [] : [...rest].reverse();
  const final = running ? last && foldKind(last.item) === "text" ? last : undefined
    : latestFirst.find((entry) => hasFinalAgentText(entry.item))
      ?? latestFirst.find((entry) => foldKind(entry.item) === "text" && entry.item.phase !== "final_answer");
  const process = rest.filter((entry) => entry !== final);
  return { users, process, final, checks, attention: process.filter((entry) => foldKind(entry.item) === "tool" && needsAttention(entry.item)) };
}

export type ProcessSegment = { kind: "thinking" | "text" | "tools"; entries: TimelineEntry[] };

/** 连续思考合并成一段；连续工具合并成一组；中间文字逐段保留。 */
export function processSegments(process: TimelineEntry[]): ProcessSegment[] {
  const segments: ProcessSegment[] = [];
  for (const entry of process) {
    const kind = foldKind(entry.item);
    const segmentKind = kind === "thinking" ? "thinking" : kind === "text" ? "text" : "tools";
    const previous = segments[segments.length - 1];
    if (previous && previous.kind === segmentKind && segmentKind !== "text") previous.entries.push(entry);
    else segments.push({ kind: segmentKind, entries: [entry] });
  }
  return segments;
}

export function toolBatchTitle(entries: TimelineEntry[]): string {
  if (entries.every((entry) => entry.item.type === "commandExecution")) return `运行了 ${entries.length} 个命令`;
  if (entries.every((entry) => entry.item.type === "fileChange")) return `编辑了 ${entries.length} 个文件`;
  return `调用了 ${entries.length} 个工具`;
}

export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function processSummary(process: TimelineEntry[], elapsedMs?: number): string {
  const segments = processSegments(process);
  const thoughts = segments.filter((segment) => segment.kind === "thinking").length;
  const texts = process.filter((entry) => foldKind(entry.item) === "text").length;
  const tools = process.filter((entry) => foldKind(entry.item) === "tool").length;
  return [thoughts ? `${thoughts} 段思考` : "", texts ? `${texts} 段文字` : "", tools ? `${tools} 个工具` : "",
    typeof elapsedMs === "number" && elapsedMs > 0 ? formatElapsed(elapsedMs) : ""].filter(Boolean).join(" · ");
}

const processOpenByTurn = new Map<string, boolean>();
const memoryKey = (sessionKey: string, turnId: string) => `${sessionKey}\0${turnId}`;

export function rememberProcessOpen(sessionKey: string, turnId: string, open: boolean): void {
  processOpenByTurn.set(memoryKey(sessionKey, turnId), open);
}

export function clearProcessOpenMemory(sessionKey?: string): void {
  if (sessionKey === undefined) { processOpenByTurn.clear(); return; }
  for (const key of processOpenByTurn.keys()) if (key.startsWith(`${sessionKey}\0`)) processOpenByTurn.delete(key);
}

/** 优先使用本人记住的选择；否则运行中展开、结束后折叠。 */
export function resolveInitialProcessOpen(sessionKey: string, turnId: string, complete: boolean): boolean {
  return processOpenByTurn.get(memoryKey(sessionKey, turnId)) ?? !complete;
}

/** 运行中强制展开；刚结束折叠；已结束保持当前手动状态。 */
export function nextProcessOpenOnCompleteChange(args: { wasComplete: boolean; complete: boolean; currentOpen: boolean }): boolean {
  if (!args.complete) return true;
  if (!args.wasComplete) return false;
  return args.currentOpen;
}
