import assert from "node:assert/strict";
import test from "node:test";
import { applyTimelineEvent, emptyLiveTimeline, timelineEntries, timelineItemText } from "./conversation-timeline.js";

test("replayed deltas are ignored and a completed item cannot be overwritten", () => {
  const started = { method: "item/started", params: { item: { id: "a", type: "agentMessage" } }, eventId: "1", sequence: 1 };
  const delta = { method: "item/agentMessage/delta", params: { itemId: "a", delta: "你好" }, eventId: "2", sequence: 2 };
  const completed = { method: "item/completed", params: { item: { id: "a", type: "agentMessage", text: "你好，完成" } }, eventId: "3", sequence: 3 };
  let state = applyTimelineEvent(emptyLiveTimeline(), started);
  state = applyTimelineEvent(state, delta);
  state = applyTimelineEvent(state, delta);
  assert.equal(state.items.a.text, "你好");
  state = applyTimelineEvent(state, completed);
  state = applyTimelineEvent(state, { method: "item/agentMessage/delta", params: { itemId: "a", delta: "旧片段" }, eventId: "4", sequence: 4 } as Parameters<typeof applyTimelineEvent>[1]);
  assert.equal(state.items.a.text, "你好，完成");
  assert.equal(state.order.length, 1);
});

test("stored item replaces its live copy in timeline", () => {
  const live = applyTimelineEvent(emptyLiveTimeline(), { method: "item/started", params: { item: { id: "a", type: "commandExecution", command: "pwd" } } });
  const entries = timelineEntries([{ id: "turn-1", status: "completed", items: [{ id: "a", type: "commandExecution", command: "pwd", status: "completed" }] }], live);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].live, undefined);
});

test("turn plan and diff updates remain separate visible entries", () => {
  let state = applyTimelineEvent(emptyLiveTimeline(), { method: "turn/plan/updated", params: {
    turnId: "turn-2", plan: [{ step: "检查文件", status: "inProgress" }]
  } });
  state = applyTimelineEvent(state, { method: "turn/diff/updated", params: { turnId: "turn-2", diff: "+内容" } });
  const entries = timelineEntries([], state);
  assert.deepEqual(entries.map((entry) => entry.item.type), ["turnPlan", "turnDiff"]);
  assert.ok(entries.every((entry) => entry.turnId === "turn-2"));
});

test("new service epoch accepts a restarted lower sequence", () => {
  const old = applyTimelineEvent(emptyLiveTimeline(), { method: "item/agentMessage/delta", params: { itemId: "a", delta: "旧" }, eventId: "old:9", sequence: 9 });
  const next = applyTimelineEvent(old, { method: "item/agentMessage/delta", params: { itemId: "b", delta: "新" }, eventId: "new:1", sequence: 1 });
  assert.equal(next.items.b.text, "新");
  assert.equal(next.items.a, undefined);
});

test("live command output retains a bounded tail and records omission", () => {
  const state = applyTimelineEvent(emptyLiveTimeline(), { method: "item/commandExecution/outputDelta", params: {
    itemId: "cmd", delta: "x".repeat(70_000)
  } });
  assert.equal((state.items.cmd.aggregatedOutput as string).length, 65_536);
  assert.equal(state.items.cmd.outputOmittedChars, 4_464);
});

test("MCP public result and collaboration states are readable; reasoning stays summary only", () => {
  const mcp = { type: "mcpToolCall", result: { content: [{ type: "text", text: "已返回" }], structuredContent: { count: 2 } } };
  assert.match(timelineItemText(mcp), /已返回/);
  assert.match(timelineItemText(mcp), /"count": 2/);
  assert.match(timelineItemText({ type: "collabAgentToolCall", agentsStates: { worker: { status: "running" } } }), /running/);
  assert.equal(timelineItemText({ type: "reasoning", text: "隐藏原始思考", summaryText: "公开摘要" }), "公开摘要");
  assert.equal(timelineItemText({ type: "reasoning", text: "隐藏原始思考" }), "");
  assert.match(timelineItemText({ type: "imageGeneration", failure: { message: "生成失败" } }), /生成失败/);
});
