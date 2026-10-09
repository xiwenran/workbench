import type { TimelineEntry, TimelineItem } from "../lib/conversation-timeline.js";
import type { ConversationEvent } from "@core/conversation-types.js";

const text = (value: unknown) => typeof value === "string" ? value : "";
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? value as Record<string, unknown> : {};
const failed = (item: TimelineItem) => ["failed", "error", "declined", "interrupted"].includes(text(item.status)) || Boolean(item.error || item.failure) || item.success === false || item.isError === true || record(item.result).isError === true || record(item.result).success === false;
export const conversationMediaUrl = (value: unknown) => typeof value === "string" && /^\/api\/conversations\/[^/]+\/media\/[^/?#]+(?:\?[^#]*)?$/.test(value) ? value : "";
export const currentTaskTurnId = (pending: { turnId?: string } | null, lastTurnId: string) => pending ? pending.turnId ?? "" : lastTurnId;

function planFramePosition(event: ConversationEvent) {
  const id = text(event.eventId); const split = id.lastIndexOf(":");
  return { epoch: text(event.epoch) || (split >= 0 ? id.slice(0, split) : ""), sequence: event.sequence ?? (split >= 0 ? Number(id.slice(split + 1)) : NaN) };
}
export function newestTaskPlan(previous: ConversationEvent | null, next: ConversationEvent, turnId = ""): ConversationEvent | null {
  if (turnId && next.params.turnId !== turnId) return previous;
  if (next.method !== "turn/plan/updated" || !text(next.params.turnId) || !Array.isArray(next.params.plan)) return previous;
  const position = planFramePosition(next);
  if (!position.epoch || !Number.isSafeInteger(position.sequence)) return previous;
  const old = previous ? planFramePosition(previous) : null;
  return old && previous?.params.turnId === next.params.turnId && old.epoch === position.epoch && old.sequence >= position.sequence ? previous : next;
}
export function taskPlanView(frame: ConversationEvent | null, turnId: string, readCursor: string): TimelineItem | undefined {
  if (!frame || !turnId || frame.params.turnId !== turnId) return;
  const position = planFramePosition(frame); const split = readCursor.lastIndexOf(":");
  if (readCursor && (position.epoch !== readCursor.slice(0, split) || position.sequence <= Number(readCursor.slice(split + 1)))) return;
  return { type: "turnPlan", turnId, plan: frame.params.plan, explanation: frame.params.explanation };
}

export function taskSummaryData(entries: TimelineEntry[], turnId: string, getArtifactPaths: (item: TimelineItem) => string[], livePlan?: TimelineItem) {
  const current = turnId ? entries.filter((entry) => entry.turnId === turnId) : [];
  const latestPlan = current.filter((entry) => ["plan", "turnPlan"].includes(entry.item.type) && Array.isArray(entry.item.plan)).at(-1);
  const plan = livePlan?.turnId === turnId && Array.isArray(livePlan.plan) ? livePlan.plan : latestPlan?.item.plan;
  const steps = Array.isArray(plan) ? plan.map(record).filter((step) => text(step.step)) : [];
  const changes = new Map<string, { path: string; entry: TimelineEntry; state: string }>();
  const artifacts = new Map<string, { path: string; label: string; confirmed: boolean }>();
  for (const entry of current) {
    const item = entry.item;
    if (item.type === "fileChange" && Array.isArray(item.changes)) for (const change of item.changes) {
      const value = record(change);
      const path = text(value.path) || text(value.filePath);
      const kind = text(record(value.kind).type) || text(value.kind);
      const state = failed(item) ? "执行失败，变更待核实" : item.status === "completed"
        ? ({ add: "已新增", create: "已新增", delete: "已删除", remove: "已删除", update: "已修改", modify: "已修改" } as Record<string, string>)[kind] || "已结束" : "状态待核实";
      if (path) changes.set(path, { path, entry, state });
    }
    if (["mcpToolCall", "dynamicToolCall", "imageGeneration"].includes(item.type) && !failed(item) && !["inProgress", "running"].includes(text(item.status))) {
      const confirmed = item.status === "completed";
      for (const path of getArtifactPaths(item)) artifacts.set(path, { path, label: path.split("/").at(-1) || path, confirmed });
      const media = conversationMediaUrl(item.mediaUrl);
      if (item.type === "imageGeneration" && media) artifacts.set(media, { path: media, label: confirmed ? "生成图片" : "图片", confirmed });
    }
  }
  return { steps, changes: [...changes.values()], artifacts: [...artifacts.values()], diff: current.filter((entry) => ["diff", "turnDiff"].includes(entry.item.type) && (text(entry.item.diff) || text(entry.item.text)).trim()).at(-1) };
}

export function ConversationTaskSummary({ entries, turnId, livePlan, pendingConfirmations = 0, getArtifactPaths, onInspect, onArtifact }: {
  entries: TimelineEntry[]; turnId: string; pendingConfirmations?: number;
  livePlan?: TimelineItem;
  getArtifactPaths: (item: TimelineItem) => string[];
  onInspect: (entry: TimelineEntry) => void;
  onArtifact: (path: string) => void;
}) {
  const data = taskSummaryData(entries, turnId, getArtifactPaths, livePlan);
  if (!data.steps.length && !data.changes.length && !data.artifacts.length && !data.diff && !pendingConfirmations) return null;
  return <details className="conversation__task-summary" aria-label="本轮任务过程" open>
    <summary>本轮任务{pendingConfirmations ? " · 等待确认" : ""}</summary>
    {pendingConfirmations > 0 && <p role="status">有 {pendingConfirmations} 项需要确认，请使用消息区中的确认表单。</p>}
    {data.steps.length > 0 && <ol aria-label="本轮步骤">{data.steps.map((step, index) => <li key={index}>
      <span>{({ pending: "待做", in_progress: "进行中", inProgress: "进行中", completed: "完成" } as Record<string, string>)[text(step.status)] || "状态待核实"}</span>{text(step.step)}
    </li>)}</ol>}
    {(data.changes.length > 0 || data.diff) && <section aria-label="本轮文件变更"><strong>文件变更</strong>
      {data.changes.map((change) => <button key={change.path} type="button" onClick={() => onInspect(change.entry)}>{change.path}<small>{change.state}</small></button>)}
      {data.diff && <button type="button" onClick={() => onInspect(data.diff!)}>查看本轮变更摘要</button>}
    </section>}
    {data.artifacts.length > 0 && <section aria-label="本轮成果入口"><strong>本轮成果</strong>
      {data.artifacts.map((artifact) => <button key={artifact.path} type="button" onClick={() => onArtifact(artifact.path)}>{artifact.label}{!artifact.confirmed && <small>结果待核实</small>}</button>)}
    </section>}
  </details>;
}
