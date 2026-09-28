import type { CodexTurn, ConversationEvent } from "@core/conversation-types.js";

export type TimelineItem = { id?: string; type: string; status?: string; [key: string]: unknown };
export type TimelineEntry = { key: string; turnId: string; turnStatus?: string; item: TimelineItem; live?: boolean };
export type LiveTimeline = {
  order: string[];
  items: Record<string, TimelineItem>;
  completed: Record<string, boolean>;
  seenEvents: Record<string, boolean>;
  lastSequence: number;
  epoch: string;
};

export const emptyLiveTimeline = (): LiveTimeline => ({ order: [], items: {}, completed: {}, seenEvents: {}, lastSequence: -1, epoch: "" });

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function string(value: unknown): string { return typeof value === "string" ? value : ""; }
const LIVE_OUTPUT_LIMIT = 65_536;

function boundedCommand(item: TimelineItem): TimelineItem {
  if (item.type !== "commandExecution") return item;
  const output = string(item.aggregatedOutput);
  if (output.length <= LIVE_OUTPUT_LIMIT) return item;
  return { ...item, aggregatedOutput: output.slice(-LIVE_OUTPUT_LIMIT),
    outputOmittedChars: Number(item.outputOmittedChars ?? 0) + output.length - LIVE_OUTPUT_LIMIT };
}

function eventKey(event: ConversationEvent): string {
  const value = event as ConversationEvent & { eventId?: unknown; sequence?: unknown };
  return string(value.eventId) || (typeof value.sequence === "number" ? `seq:${value.sequence}` : "");
}

function eventSequence(event: ConversationEvent): number | null {
  const value = (event as ConversationEvent & { sequence?: unknown }).sequence;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function itemIdentity(event: ConversationEvent): string {
  const params = event.params;
  const item = record(params.item);
  return string(params.itemId) || string(item.id);
}

function deltaField(method: string): string | null {
  if (method === "item/agentMessage/delta") return "text";
  if (method === "item/commandExecution/outputDelta") return "aggregatedOutput";
  if (method === "item/mcpToolCall/outputDelta" || method === "item/dynamicToolCall/outputDelta") return "output";
  return null;
}

/** Public event frames only. A completed snapshot always wins over a late delta. */
export function applyTimelineEvent(state: LiveTimeline, event: ConversationEvent): LiveTimeline {
  const key = eventKey(event);
  const epoch = key.includes(":") ? key.slice(0, key.lastIndexOf(":")) : "";
  const base = epoch && state.epoch && epoch !== state.epoch ? emptyLiveTimeline() : state;
  const sequence = eventSequence(event);
  if (key && base.seenEvents[key]) return base;
  if (sequence !== null && sequence <= base.lastSequence) return base;
  const turnUpdate = event.method === "turn/plan/updated" || event.method === "turn/diff/updated";
  const id = itemIdentity(event) || (turnUpdate && string(event.params.turnId) ? `${event.params.turnId}:${event.method}` : "");
  const seenEvents = key ? { ...base.seenEvents, [key]: true } : base.seenEvents;
  const lastSequence = sequence ?? base.lastSequence;
  if (!id) return key || sequence !== null ? { ...base, seenEvents, lastSequence, epoch: epoch || base.epoch } : base;
  const previous = base.items[id];
  const incoming = record(event.params.item) as TimelineItem;
  let next: TimelineItem | undefined;
  let completed = base.completed;
  if (turnUpdate) {
    next = event.method === "turn/plan/updated"
      ? { id, type: "turnPlan", turnId: event.params.turnId, plan: event.params.plan, explanation: event.params.explanation }
      : { id, type: "turnDiff", turnId: event.params.turnId, diff: event.params.diff };
  } else if (event.method === "item/started" || event.method === "item/updated" || event.method === "item/completed") {
    if (base.completed[id] && event.method !== "item/completed") return { ...base, seenEvents, lastSequence, epoch: epoch || base.epoch };
    if (typeof incoming.type === "string") next = boundedCommand({ ...previous, ...incoming,
      ...(typeof incoming.aggregatedOutput === "string" ? { outputOmittedChars: 0 } : {}), id, turnId: event.params.turnId });
    if (event.method === "item/completed") completed = { ...base.completed, [id]: true };
  } else {
    const field = deltaField(event.method);
    const delta = event.params.delta;
    if (field && typeof delta === "string" && !base.completed[id]) {
      const type = previous?.type ?? (field === "text" ? "agentMessage" : field === "aggregatedOutput" ? "commandExecution" : event.method.split("/")[1]);
      next = boundedCommand({ ...previous, id, type, turnId: event.params.turnId, [field]: string(previous?.[field]) + delta });
    }
  }
  if (!next) return key || sequence !== null ? { ...base, seenEvents, lastSequence, completed, epoch: epoch || base.epoch } : base;
  return {
    order: previous ? base.order : [...base.order, id],
    items: { ...base.items, [id]: next }, completed, seenEvents, lastSequence, epoch: epoch || base.epoch
  };
}

export function timelineEntries(turns: CodexTurn[], live: LiveTimeline, liveTurnId = "live"): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  const storedIds = new Set<string>();
  for (const turn of turns) {
    (turn.items ?? []).forEach((raw, index) => {
      const item = raw as TimelineItem;
      const key = `${turn.id}:${item.id ?? index}`;
      if (item.id) storedIds.add(item.id);
      entries.push({ key, turnId: turn.id, turnStatus: turn.status, item });
    });
    if (Array.isArray(turn.plan)) {
      storedIds.add(`${turn.id}:turn/plan/updated`);
      entries.push({ key: `${turn.id}:plan`, turnId: turn.id, turnStatus: turn.status,
        item: { type: "turnPlan", plan: turn.plan, explanation: turn.explanation } });
    }
    if (typeof turn.diff === "string" && turn.diff) {
      storedIds.add(`${turn.id}:turn/diff/updated`);
      entries.push({ key: `${turn.id}:diff`, turnId: turn.id, turnStatus: turn.status, item: { type: "turnDiff", diff: turn.diff } });
    }
  }
  for (const id of live.order) {
    if (!storedIds.has(id)) entries.push({ key: `live:${id}`, turnId: string(live.items[id]?.turnId) || liveTurnId, item: live.items[id], live: true });
  }
  return entries;
}

export function timelineItemText(item: TimelineItem): string {
  if (item.type === "reasoning" || item.type === "reasoningSummary") {
    const summary = item.summaryText ?? item.summary;
    return typeof summary === "string" ? summary : Array.isArray(summary)
      ? summary.map((part) => typeof part === "string" ? part : string(record(part).text)).filter(Boolean).join("\n") : "";
  }
  if (item.type === "turnPlan" || item.type === "plan") {
    const steps = Array.isArray(item.plan) ? item.plan : [];
    return [string(item.explanation), ...steps.map((part) => {
      const step = record(part);
      return `${string(step.status) ? `${string(step.status)} · ` : ""}${string(step.step)}`;
    })].filter(Boolean).join("\n");
  }
  if (item.type === "imageGeneration" || item.type === "imageView") {
    const failure = record(item.failure);
    return [string(item.summary) || string(item.path) || string(item.imagePath),
      typeof item.failure === "string" ? item.failure : string(failure.message)].filter(Boolean).join("\n");
  }
  if (item.type === "mcpToolCall" || item.type === "dynamicToolCall") {
    const result = record(item.result);
    const content = Array.isArray(result.content) ? result.content.map((part) => string(record(part).text)).filter(Boolean).join("\n") : "";
    const structured = result.structuredContent === undefined ? "" : JSON.stringify(result.structuredContent, null, 2);
    const direct = string(item.output) || string(item.summary);
    return [content, structured, direct].filter(Boolean).join("\n");
  }
  if (item.type === "collabAgentToolCall" || item.type === "collabToolCall" || item.type === "subAgentActivity") {
    const states = item.agentsStates ?? item.agentStates;
    return states === undefined ? string(item.summary) || string(item.message) : JSON.stringify(states, null, 2);
  }
  const fields = item.type === "commandExecution"
    ? [item.aggregatedOutput, item.output, item.command]
    : item.type === "fileChange" ? [item.changes, item.diff, item.path]
    : [item.text, item.content, item.message, item.output, item.result, item.summary];
  for (const value of fields) {
    if (typeof value === "string" && value) return value;
    if (Array.isArray(value) && value.length) return value.map((part) => {
      if (typeof part === "string") return part;
      const obj = record(part);
      return string(obj.text) || string(obj.path) || string(obj.diff) || "";
    }).filter(Boolean).join("\n");
  }
  return "";
}
