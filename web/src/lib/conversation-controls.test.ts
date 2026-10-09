import test from "node:test";
import assert from "node:assert/strict";
import { emptyRuntime, runtimeEvent, contextLabel } from "./conversation-controls.js";
import { applyTimelineEvent, emptyLiveTimeline, timelineItemText } from "./conversation-timeline.js";
import { sessionMessages } from "./conversation-session-state.js";

test("public summary updates replace incomplete snapshots but not completed native history", () => {
  let live = emptyLiveTimeline();
  const event = (method: string, sequence: number, params: Record<string, unknown>) => ({ method, sequence, eventId: `epoch:${sequence}`, params: { threadId: "a", turnId: "t", itemId: "reason", ...params } });
  live = applyTimelineEvent(live, event("item/reasoning/summaryTextDelta", 2, { summaryIndex: 0, delta: "first" }));
  live = applyTimelineEvent(live, event("item/reasoning/summaryPartAdded", 3, { summaryIndex: 1 }));
  live = applyTimelineEvent(live, event("item/reasoning/summaryTextDelta", 4, { summaryIndex: 1, delta: "second" }));
  const turns = [{ id: "t", status: "inProgress", items: [{ id: "reason", type: "reasoning", summary: [] }] }];
  const visible = sessionMessages("a", turns, live, null, 1);
  assert.equal(timelineItemText(visible[0].item), "first\nsecond"); assert.equal(visible.length, 1);
  turns[0] = { ...turns[0], status: "completed", items: [{ id: "reason", type: "reasoning", summary: ["final"] }] };
  assert.equal(timelineItemText(sessionMessages("a", turns, live, null)[0].item), "final");
});
test("usage and compaction come from native events, with isolated identities and unknown window", () => {
  let state = emptyRuntime("a");
  assert.match(contextLabel(state.usage), /尚未取得/);
  state = runtimeEvent(state, { method: "thread/tokenUsage/updated", params: { threadId: "b", tokenUsage: { last: { totalTokens: 999 } } } });
  assert.equal(state.usage, null);
  state = runtimeEvent(state, { method: "thread/tokenUsage/updated", params: { threadId: "a", tokenUsage: { last: { totalTokens: 25 }, total: { totalTokens: 999 }, modelContextWindow: 100 } } });
  assert.match(contextLabel(state.usage), /25%/); assert.doesNotMatch(contextLabel(state.usage), /999/);
  state = runtimeEvent(state, { method: "item/started", params: { threadId: "a", turnId: "compact", item: { type: "contextCompaction" } } });
  assert.equal(state.compaction, "running");
  state = runtimeEvent(state, { method: "turn/completed", params: { threadId: "a", turn: { id: "compact", status: "failed" } } });
  assert.equal(state.compaction, "failed");
});
