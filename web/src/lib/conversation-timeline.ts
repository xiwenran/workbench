import type { CodexTurn, ConversationEvent } from "@core/conversation-types.js";

export type TimelineItem = { id?: string; type: string; status?: string; [key: string]: unknown };
export type TimelineEntry = { key: string; turnId: string; turnStatus?: string; turnDurationMs?: number; item: TimelineItem; live?: boolean };
export type LiveTimeline = {
  order: string[];
  items: Record<string, TimelineItem>;
  completed: Record<string, boolean>;
  seenEvents: Record<string, boolean>;
  lastSequence: number;
  epoch: string;
  nextHookInstance: number;
};

export const emptyLiveTimeline = (): LiveTimeline => ({ order: [], items: {}, completed: {}, seenEvents: {}, lastSequence: -1, epoch: "", nextHookInstance: 0 });
const LIVE_CHECK_LIMIT = 100;

/** Native history has no hook runs; retain only actually received checks when replacing live snapshots. */
export function retainLiveChecks(state: LiveTimeline, epoch: string, cursor = -1): LiveTimeline {
  const order = state.order.filter((id) => ["hookRun", "hostTask"].includes(state.items[id]?.type ?? "")).slice(-LIVE_CHECK_LIMIT);
  return { ...emptyLiveTimeline(), order, items: Object.fromEntries(order.map((id) => [id, state.items[id]])),
    completed: Object.fromEntries(order.filter((id) => state.completed[id]).map((id) => [id, true])), epoch, lastSequence: cursor,
    nextHookInstance: state.nextHookInstance };
}

function boundLiveChecks(state: LiveTimeline): LiveTimeline {
  const checks = state.order.filter((id) => state.items[id]?.type === "hookRun");
  if (checks.length <= LIVE_CHECK_LIMIT) return state;
  const omitted = new Set(checks.slice(0, -LIVE_CHECK_LIMIT));
  const order = state.order.filter((id) => !omitted.has(id));
  return { ...state, order, items: Object.fromEntries(order.map((id) => [id, state.items[id]])),
    completed: Object.fromEntries(Object.entries(state.completed).filter(([id]) => !omitted.has(id))) };
}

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

function hookBasis(event: ConversationEvent): string {
  const run = record(event.params.run);
  return string(run.id) && string(event.params.threadId)
    ? JSON.stringify([event.params.threadId, event.params.turnId ?? null, run.id, run.startedAt ?? null]) : "";
}

function itemIdentity(event: ConversationEvent, state: LiveTimeline): string {
  const params = event.params;
  if (event.method === "hook/started" || event.method === "hook/completed") {
    const basis = hookBasis(event);
    if (!basis) return "";
    // Handler ids repeat, even within a second. Only a single outstanding matching
    // start can be associated; missing/ambiguous starts keep an independent frame.
    if (event.method === "hook/completed" && record(params.run).startedAt != null) {
      const pending = state.order.filter((id) => state.items[id]?.hookBasis === basis && !state.completed[id]);
      if (pending.length === 1) return pending[0];
    }
    return `hook:${basis}:${state.nextHookInstance}`;
  }
  const item = record(params.item);
  if (event.method.startsWith("item/reasoning/") || item.type === "reasoning") {
    return JSON.stringify([params.threadId ?? "", params.turnId ?? "", params.itemId ?? item.id ?? ""]);
  }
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
  const base = epoch && state.epoch && epoch !== state.epoch ? retainLiveChecks(state, epoch) : state;
  const sequence = eventSequence(event);
  if (key && base.seenEvents[key]) return base;
  if (sequence !== null && sequence <= base.lastSequence) return base;
  const turnUpdate = event.method === "turn/plan/updated" || event.method === "turn/diff/updated";
  const id = itemIdentity(event, base) || (turnUpdate && string(event.params.turnId) ? `${event.params.turnId}:${event.method}` : "");
  const seenEvents = key ? { ...base.seenEvents, [key]: true } : base.seenEvents;
  const lastSequence = sequence ?? base.lastSequence;
  if (event.method === "turn/completed") {
    const turn = record(event.params.turn);
    const turnId = string(turn.id) || string(event.params.turnId);
    const turnStatus = string(turn.status);
    const items = Object.fromEntries(Object.entries(base.items).map(([id, item]) => [id,
      item.type === "contextCompaction" && item.turnId === turnId && item.status === "inProgress"
        && ["completed", "failed", "interrupted", "cancelled"].includes(turnStatus)
        ? { ...item, status: turnStatus } : item]));
    return { ...base, items, seenEvents, lastSequence, epoch: epoch || base.epoch };
  }
  if (!id) return key || sequence !== null ? { ...base, seenEvents, lastSequence, epoch: epoch || base.epoch } : base;
  const previous = base.items[id];
  const incoming = record(event.params.item) as TimelineItem;
  let next: TimelineItem | undefined;
  let completed = base.completed;
  if (event.method === "conversation/hostTaskUpdated") {
    if (incoming.type === "hostTask") next = { ...incoming, turnId: event.params.turnId, threadId: event.params.threadId };
  } else if (event.method === "hook/started" || event.method === "hook/completed") {
    const run = record(event.params.run);
    const basis = hookBasis(event);
    const lateOrNewStart = event.method === "hook/started" && base.order.some((key) => base.items[key]?.hookBasis === basis && base.completed[key]);
    next = { ...run, id, hookRunId: run.id, hookBasis: basis, type: "hookRun", threadId: event.params.threadId, turnId: event.params.turnId ?? null,
      hookAssociation: event.method === "hook/completed" ? previous ? "matched" : "unmatchedCompletion" : lateOrNewStart ? "unmatchedStart" : "pending" };
    if (event.method === "hook/completed") completed = { ...base.completed, [id]: true };
  } else if (turnUpdate) {
    next = event.method === "turn/plan/updated"
      ? { id, type: "turnPlan", turnId: event.params.turnId, plan: event.params.plan, explanation: event.params.explanation }
      : { id, type: "turnDiff", turnId: event.params.turnId, diff: event.params.diff };
  } else if (event.method === "item/started" || event.method === "item/updated" || event.method === "item/completed") {
    if (base.completed[id] && event.method !== "item/completed") return { ...base, seenEvents, lastSequence, epoch: epoch || base.epoch };
    if (typeof incoming.type === "string") next = boundedCommand({ ...previous, ...incoming,
      ...(typeof incoming.aggregatedOutput === "string" ? { outputOmittedChars: 0 } : {}),
      ...(incoming.type === "contextCompaction" || incoming.type === "reasoning" ? { status: event.method === "item/completed" ? "completed" : "inProgress" } : {}),
      ...(incoming.type === "reasoning" && event.method === "item/completed" ? { summaryText: undefined, summary: incoming.summary ?? [] } : {}),
      id: string(incoming.id) || id, threadId: event.params.threadId, turnId: event.params.turnId });
    if (event.method === "item/completed") completed = { ...base.completed, [id]: true };
  } else if (["item/reasoning/summaryTextDelta", "item/reasoning/summaryPartAdded"].includes(event.method)) {
    const index = event.params.summaryIndex;
    if (!base.completed[id] && typeof index === "number" && Number.isInteger(index) && index >= 0 && index < 1000) {
      const summary = Array.isArray(previous?.summary) ? [...previous.summary] : [];
      if (typeof summary[index] !== "string") summary[index] = "";
      if (event.method.endsWith("summaryTextDelta") && typeof event.params.delta === "string") summary[index] += event.params.delta;
      next = { ...previous, id: string(event.params.itemId), type: "reasoning", status: "inProgress",
        threadId: event.params.threadId, turnId: event.params.turnId, summary };
    }
  } else {
    const field = deltaField(event.method);
    const delta = event.params.delta;
    if (field && typeof delta === "string" && !base.completed[id]) {
      const type = previous?.type ?? (field === "text" ? "agentMessage" : field === "aggregatedOutput" ? "commandExecution" : event.method.split("/")[1]);
      next = boundedCommand({ ...previous, id, type, turnId: event.params.turnId, [field]: string(previous?.[field]) + delta });
    }
  }
  if (!next) return key || sequence !== null ? { ...base, seenEvents, lastSequence, completed, epoch: epoch || base.epoch } : base;
  const updated = {
    order: previous ? base.order : [...base.order, id],
    items: { ...base.items, [id]: { ...next, uiEventSequence: lastSequence,
      uiFirstEventSequence: previous?.uiFirstEventSequence ?? lastSequence,
      timelineReplayIndex: event.params.timelineReplayIndex ?? previous?.timelineReplayIndex } },
    completed, seenEvents, lastSequence, epoch: epoch || base.epoch,
    nextHookInstance: base.nextHookInstance + (next.type === "hookRun" && !previous ? 1 : 0)
  };
  return next.type === "hookRun" ? boundLiveChecks(updated) : updated;
}

export function hasFinalAgentText(item: TimelineItem | undefined): boolean {
  return item?.type === "agentMessage" && item.phase === "final_answer" && Boolean(timelineItemText(item).trim());
}

export function timelineEntries(turns: CodexTurn[], live: LiveTimeline, liveTurnId = "live"): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  const storedIds = new Set<string>();
  const turnIds = new Set(turns.map((turn) => turn.id));
  const liveByTurn = new Map<string, TimelineEntry[]>();
  const orphanLive: TimelineEntry[] = [];
  for (const turn of turns) {
    (turn.items ?? []).forEach((raw) => {
      const item = raw as TimelineItem;
      if (item.id) {
        storedIds.add(item.id);
        if (item.type === "reasoning") {
          for (const id of live.order) if (live.items[id]?.type === "reasoning" && live.items[id]?.id === item.id && live.items[id]?.turnId === turn.id) storedIds.add(id);
        }
      }
    });
    if (Array.isArray(turn.plan)) storedIds.add(`${turn.id}:turn/plan/updated`);
    if (typeof turn.diff === "string" && turn.diff) storedIds.add(`${turn.id}:turn/diff/updated`);
  }
  for (const id of live.order) {
    if (storedIds.has(id)) continue;
    const item = live.items[id];
    const ownerTurnId = item?.type === "hookRun" ? string(item.turnId) : string(item?.turnId) || liveTurnId;
    const entry: TimelineEntry = { key: `live:${id}`, turnId: ownerTurnId, item, live: true };
    if (turnIds.has(ownerTurnId)) {
      const bucket = liveByTurn.get(ownerTurnId) ?? [];
      bucket.push(entry);
      liveByTurn.set(ownerTurnId, bucket);
    } else {
      orphanLive.push(entry);
    }
  }
  for (const turn of turns) {
    const turnEntries: TimelineEntry[] = [];
    (turn.items ?? []).forEach((raw, index) => {
      const item = raw as TimelineItem;
      const key = `${turn.id}:${item.id ?? index}`;
      const current = item.id ? live.items[item.id] : undefined;
      const currentHost = item.type === "hostTask" ? current : undefined;
      const currentFinal = item.type === "agentMessage" && current?.turnId === turn.id
        && hasFinalAgentText(current) && !hasFinalAgentText(item) ? current : undefined;
      turnEntries.push({ key, turnId: turn.id, turnStatus: turn.status, ...(typeof turn.durationMs === "number" ? { turnDurationMs: turn.durationMs } : {}), item: currentHost ?? currentFinal ?? (item.type === "contextCompaction"
        ? { ...item, status: item.status ?? (/^item-\d+$/.test(item.id ?? "") ? "completed"
          : ["completed", "failed", "interrupted", "cancelled"].includes(turn.status ?? "") ? turn.status : "inProgress") } : item) });
    });
    if (Array.isArray(turn.plan)) {
      turnEntries.push({ key: `${turn.id}:plan`, turnId: turn.id, turnStatus: turn.status,
        item: { type: "turnPlan", plan: turn.plan, explanation: turn.explanation } });
    }
    if (typeof turn.diff === "string" && turn.diff) {
      turnEntries.push({ key: `${turn.id}:diff`, turnId: turn.id, turnStatus: turn.status, item: { type: "turnDiff", diff: turn.diff } });
    }
    const extraLive = liveByTurn.get(turn.id);
    if (extraLive?.length) {
      // 实时过程条目归位到对应回合内且置于最终回复之前，避免排在 final_answer 之后被分页裁掉。
      let finalIndex = -1;
      for (let i = turnEntries.length - 1; i >= 0; i -= 1) {
        if (hasFinalAgentText(turnEntries[i].item)) { finalIndex = i; break; }
      }
      const tagged = extraLive.map((entry) => ({
        ...entry,
        turnStatus: turn.status,
        ...(typeof turn.durationMs === "number" ? { turnDurationMs: turn.durationMs } : {}),
      }));
      if (finalIndex >= 0) turnEntries.splice(finalIndex, 0, ...tagged);
      else turnEntries.push(...tagged);
    }
    entries.push(...turnEntries);
  }
  entries.push(...orphanLive);
  return entries;
}

function visibleAgentText(value: string): string {
  let text = value;
  for (const name of ["collaboration", "lark"]) {
    const open = `<workbench-${name}>`, close = `</workbench-${name}>`;
    let start: number;
    while ((start = text.indexOf(open)) >= 0) {
      const end = text.indexOf(close, start + open.length);
      text = text.slice(0, start) + (end < 0 ? "" : text.slice(end + close.length));
    }
    // A streamed opening tag can arrive across several deltas.
    const tail = text.lastIndexOf("<");
    if (tail >= 0 && open.startsWith(text.slice(tail))) text = text.slice(0, tail);
  }
  return text === value ? text : text.trimEnd();
}

// Native history may concatenate text parts into one userMessage. Match the
// generated headers for these suffixes, including their binding fields.
const joinedUserContext = /本轮任务规则发现（流程约定，非机械权限拦截）：本人输入来源=composerText，SHA-256=[a-f0-9]{64}。|Echo 管线只读入口（当前回合，新旧聊天共用）：本人输入 SHA-256=[a-f0-9]{64}。|工作台可选范围建议（只整理，不创建或移交）：本人输入原文="(?:[^"\\]|\\.)*"。根据本人原文语义判断/;

export function conversationUserDisplayText(value: string): string {
  const offset = value.search(joinedUserContext);
  return offset > 0 ? value.slice(0, offset).trimEnd() || value : value;
}

export function timelineItemText(item: TimelineItem): string {
  if (item.type === "enteredReviewMode" || item.type === "exitedReviewMode") return string(item.review);
  if (item.type === "hostTask") return [string(item.name), string(item.error), string(item.agentThreadId)].filter(Boolean).join("\n");
  if (item.type === "hookRun") {
    const entries = Array.isArray(item.entries) ? item.entries : [];
    const association = item.hookAssociation === "unmatchedCompletion" ? "未关联：未收到唯一对应的开始记录，保留本次结束原文。"
      : item.hookAssociation === "unmatchedStart" ? "未关联：可能是新执行或迟到的开始记录，保留原文，等待对应结束记录。" : "";
    return [association, string(item.statusMessage), ...entries.map((raw) => {
      const entry = record(raw);
      const kind = string(entry.kind);
      return [kind === "feedback" ? "反馈" : kind, string(entry.text)].filter(Boolean).join("\n");
    }), string(item.source) && `来源：${string(item.source) === "project" ? "项目" : string(item.source)}`, string(item.sourcePath),
    string(item.scope) && `范围：${({ turn: "本轮", thread: "本会话" } as Record<string, string>)[string(item.scope)] ?? string(item.scope)}`,
    typeof item.durationMs === "number" && `耗时：${item.durationMs} ms`].filter(Boolean).join("\n\n");
  }
  if (item.type === "hookPrompt") {
    const fragments = Array.isArray(item.fragments) ? item.fragments : [];
    return fragments.map((raw) => {
      const fragment = record(raw);
      return string(fragment.text);
    }).join("\n\n");
  }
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
  const userContent = item.type === "userMessage" && Array.isArray(item.content) && item.content.some(part => typeof record(part).text === "string");
  const fields = item.type === "commandExecution"
    ? [item.aggregatedOutput, item.output, item.command]
    : item.type === "fileChange" ? [item.changes, item.diff, item.path]
    : userContent ? [item.content]
    : [item.text, item.content, item.message, item.output, item.result, item.summary];
  for (const value of fields) {
    if (typeof value === "string" && value) {
      if (item.type === "userMessage") return conversationUserDisplayText(value);
      return item.type === "agentMessage" ? visibleAgentText(value) : value;
    }
    if (Array.isArray(value) && value.length) {
      const text = value.map((part, index) => {
        if (typeof part === "string") return item.type === "userMessage" ? conversationUserDisplayText(part) : part;
        const obj = record(part);
        // Native turns append host blocks after the user's own text, including steers.
        if (item.type === "userMessage" && index > 0 && obj.type === "text" &&
            /^(?:Echo 管线只读入口（当前回合，新旧聊天共用）：本人输入 SHA-256=[a-f0-9]{64}。|本轮任务规则发现（流程约定，非机械权限拦截）：|工作台可选范围建议（只整理，不创建或移交）：)/.test(string(obj.text))) return "";
        if (item.type === "userMessage" && obj.type === "skill") return "";
        if (item.type === "userMessage" && ["localImage", "image", "input_image"].includes(string(obj.type))) return "";
        const value = string(obj.text) || string(obj.path) || string(obj.diff) || "";
        return item.type === "userMessage" ? conversationUserDisplayText(value) : value;
      }).filter(Boolean).join("\n");
      return item.type === "agentMessage" ? visibleAgentText(text) : text;
    }
  }
  return "";
}
