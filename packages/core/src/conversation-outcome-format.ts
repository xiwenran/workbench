import type { ConversationOutcome } from "./conversation-outcome.js";
const singleLine = (value: string) => value.replace(/[\r\n]+/g, " ").trim();
export function outcomeReport(records: ConversationOutcome[], from: string, until: string, kind: "report" | "social" = "report"): string {
  const start = Date.parse(from), end = Date.parse(until);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) throw new Error("请提供明确且有效的汇总起止时间");
  const latest = new Map<string, ConversationOutcome>();
  for (const record of records.filter(item => item.status === "saved" && item.reviewTimeVerified && Date.parse(item.reviewedAt) >= start && Date.parse(item.reviewedAt) < end).sort((a, b) => a.createdAt.localeCompare(b.createdAt))) latest.set(`${record.taskId}:${record.generation}`, record);
  const rows = [...latest.values()];
  if (kind === "social") return `# 工作素材草稿\n\n统计范围：${from} 至 ${until}（不含结束时间）。\n\n${rows.map(item => `## ${item.title}\n\n${item.notes.summary || item.result}\n\n${item.notes.lessons}\n\n事实来源：${item.id}。使用前核对成品与证据，并处理私人信息。`).join("\n\n") || "本期没有已保存的成果记录。"}\n`;
  return `# 项目成果汇总\n\n统计范围：${from} 至 ${until}（不含结束时间）。已保存并经用户核对的任务执行轮次：${rows.length}。交付、上传和公开发布均未据此统计。\n\n${rows.map(item => `- ${item.title}：${singleLine(item.notes.summary || item.result).slice(0, 220)}；详细记录：${item.id}；证据文件：${item.evidence.filter(ref => ref.status === "verified").length}。`).join("\n") || "本期没有已保存的成果记录。"}\n`;
}
