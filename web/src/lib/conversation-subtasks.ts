import type { CodexThread } from "@core/conversation-types.js";
import type { TimelineEntry, TimelineItem } from "./conversation-timeline.js";

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string => typeof value === "string" ? value : "";
export type ConversationSubtask = { id: string; name: string; status: string; entryKey: string };
export function subtaskStatus(status: string): string {
  return ({ pendingInit: "等待启动", running: "进行中", interrupted: "已中断", completed: "已完成", errored: "失败", shutdown: "已关闭", notFound: "未找到" } as Record<string, string>)[status] ?? "状态未取得";
}
export function subtaskIds(item: TimelineItem): string[] {
  return [...new Set(item.type === "collabAgentToolCall" ? [
    ...(Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.filter((id): id is string => typeof id === "string" && Boolean(id)) : []),
    ...Object.keys(record(item.agentsStates))
  ] : ["subAgentActivity", "hostTask"].includes(item.type) && text(item.agentThreadId) ? [text(item.agentThreadId)] : [])];
}
/** Collaboration call completion describes the action, never the receiving agent. */
export function conversationSubtasks(entries: TimelineEntry[]): Map<string, ConversationSubtask> {
  const tasks = new Map<string, ConversationSubtask>();
  for (const entry of entries) {
    for (const id of subtaskIds(entry.item)) {
      const previous = tasks.get(id);
      const agent = record(record(entry.item.agentsStates)[id]);
      const name = text(agent.agentNickname) || text(agent.agent_nickname) ||
        (entry.item.type === "hostTask" ? text(entry.item.name) : entry.item.type === "subAgentActivity" ? text(entry.item.agentNickname) || text(entry.item.agentPath) : "");
      const status = text(agent.status) || (entry.item.type === "hostTask" ? text(entry.item.status) : entry.item.type === "subAgentActivity"
        ? ({ started: "running", interrupted: "interrupted", completed: "completed" } as Record<string, string>)[text(entry.item.kind)] ?? "" : "");
      tasks.set(id, { id, name: name || previous?.name || "", status: status || previous?.status || "", entryKey: previous?.entryKey ?? entry.key });
    }
  }
  return tasks;
}
export function verifiedSubtask(thread: CodexThread, childId: string, parentId: string): boolean {
  if (thread.id !== childId || childId === parentId) return false;
  const host = record(thread.tuyanHostTask);
  if (host.kind === "tuyan-host") return host.parentThreadId === parentId && Boolean(text(host.taskId));
  const source = record(record(record(thread.source).subAgent).thread_spawn);
  const direct = thread.parentThreadId;
  const origin = source.parent_thread_id;
  const present = [direct, origin].filter((value) => value !== undefined && value !== null);
  return present.length > 0 && present.every((value) => typeof value === "string" && value === parentId);
}
