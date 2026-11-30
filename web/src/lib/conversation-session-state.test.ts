import assert from "node:assert/strict";
import test from "node:test";
import { applyTimelineEvent, emptyLiveTimeline } from "./conversation-timeline.js";
import { emptySession, sessionMessages, sessionReducer, sessionThreads, sessionTitle } from "./conversation-session-state.js";

test("集中消息投影按回合身份保留同句，标题与原生计划不丢失", () => {
  const turns = [{ id: "a", status: "completed", items: [{ id: "user", type: "userMessage", text: "同一句话" }], plan: [{ step: "核对", status: "completed" }], diff: "原生 diff" }];
  const before = JSON.stringify(turns);
  let live = applyTimelineEvent(emptyLiveTimeline(), { method: "item/started", params: { turnId: "b", item: { id: "user", type: "userMessage", text: "同一句话" } } });
  live = applyTimelineEvent(live, { method: "turn/plan/updated", params: { turnId: "a", plan: turns[0]!.plan } });
  live = applyTimelineEvent(live, { method: "turn/diff/updated", params: { turnId: "a", diff: "原生 diff" } });
  const messages = sessionMessages("thread", turns, live, { threadId: "thread", turnId: "b", text: "同一句话" });
  assert.equal(messages.filter((entry) => entry.item.type === "userMessage").length, 2);
  assert.equal(messages.filter((entry) => entry.item.type === "turnPlan").length, 1);
  assert.equal(messages.filter((entry) => entry.item.type === "turnDiff").length, 1);
  assert.equal(messages.some((entry) => entry.item.optimistic), false);
  assert.equal(JSON.stringify(turns), before);
  const optimistic = sessionMessages("thread", [], emptyLiveTimeline(), { threadId: "thread", text: "用户真实意图" });
  assert.equal(optimistic[0]?.item.optimistic, true);
  const threads = sessionThreads([{ id: "thread" }, { id: "thread", name: "原生名称" }], "thread", optimistic);
  assert.equal(sessionTitle(threads[0]!), "原生名称");
  assert.equal(sessionTitle(sessionThreads([{ id: "thread" }], "thread", optimistic)[0]!), "用户真实意图");
  assert.equal(sessionTitle({ id: "empty" }), "新会话");
  assert.equal(sessionTitle({ id: "thread", preview: `怎么样了本轮任务规则发现（流程约定，非机械权限拦截）：本人输入来源=composerText，SHA-256=${'a'.repeat(64)}。内部说明` }, "", false), "怎么样了");
});

test("集中执行状态只由对应原生终态收口，停止与旧线程响应不能伪造完成", () => {
  const pending = { threadId: "thread", text: "任务" };
  let state = sessionReducer(emptySession(), { type: "begin", pending });
  state = sessionReducer(state, { type: "started", threadId: "thread", pending, turnId: "turn" });
  state = sessionReducer(state, { type: "stop", threadId: "thread" });
  state = sessionReducer(state, { type: "stopAccepted", threadId: "thread" });
  state = sessionReducer(state, { type: "read", threadId: "thread", turns: [{ id: "other", status: "completed" }, { id: "turn", status: "inProgress" }] });
  assert.equal(state.activeTurn?.turnId, "turn"); assert.equal(state.stopPending, true);
  state = sessionReducer(state, { type: "event", threadId: "thread", event: { method: "turn/completed", params: { turnId: "turn" } } });
  assert.ok(state.activeTurn, "完成事件后的读取失败期间保留待核实状态");
  state = sessionReducer(state, { type: "read", threadId: "thread", turns: [{ id: "turn", status: "completed" }] });
  assert.deepEqual(state, emptySession("thread"));
  assert.deepEqual(sessionReducer(state, { type: "stopAccepted", threadId: "thread" }), state, "迟到停止回执不重新变成处理中");
  state = sessionReducer(state, { type: "select", threadId: "new" });
  assert.deepEqual(sessionReducer(state, { type: "read", threadId: "thread", turns: [{ id: "turn", status: "completed" }] }), state);
  state = sessionReducer(emptySession(), { type: "begin", pending });
  state = sessionReducer(state, { type: "read", threadId: "thread", turns: [{ id: "turn", status: "completed" }] });
  assert.ok(state.activeTurn, "发送响应未返回turnId时不猜测对应关系");
  state = sessionReducer(state, { type: "started", threadId: "thread", pending, turnId: "turn" });
  assert.equal(state.activeTurn, null, "原生终态早于发送回执时仍按真实turnId收口");
  state = sessionReducer(state, { type: "read", threadId: "thread", turns: [{ id: "turn", status: "failed", error: { message: "原生工具失败原因" } }] });
  assert.equal(state.failure, "原生工具失败原因");
  state = sessionReducer(emptySession(), { type: "begin", pending });
  state = sessionReducer(state, { type: "read", threadId: "thread", turns: [{ id: "early-failure", status: "failed", error: { message: "发送回执前的真实失败" } }] });
  assert.ok(state.activeTurn, "失败回读尚未与发送turnId对应时保留待核实状态");
  state = sessionReducer(state, { type: "started", threadId: "thread", pending, turnId: "early-failure" });
  assert.equal(state.activeTurn, null);
  assert.equal(state.failure, "发送回执前的真实失败");
});

test("原生历史使用新条目编号时只显示一份本轮回复，保留其他回合和操作检查", () => {
  const image = { type: "localImage", path: "/work/截图.png" };
  const finished = { id: "sent", status: "completed", items: [
    { id: "item-1", type: "userMessage", content: [{ type: "text", text: "这是什么问题" }, image] },
    { id: "item-2", type: "agentMessage", phase: "final_answer", text: "诊断结果" },
  ] };
  let live = emptyLiveTimeline();
  for (const [turnId, item] of [
    ["sent", { id: "user-live", type: "userMessage", text: "这是什么问题" }],
    ["sent", { id: "answer-live", type: "agentMessage", phase: "final_answer", text: "诊断结果" }],
    ["other", { id: "user-other", type: "userMessage", text: "这是什么问题" }],
  ] as const) live = applyTimelineEvent(live, { method: "item/completed", params: { turnId, item } });
  live = applyTimelineEvent(live, { method: "hook/started", params: { threadId: "thread", turnId: "sent", run: { id: "check", eventName: "preToolUse", startedAt: 1 } } });
  const visible = sessionMessages("thread", [finished], live, null);
  assert.deepEqual(visible.filter(entry => entry.item.type !== "hookRun").map(entry => entry.item.id), ["item-1", "item-2", "user-other"]);
  assert.equal(visible.filter(entry => entry.item.type === "hookRun").length, 1);
  assert.deepEqual(visible[0]?.item.content, finished.items[0]?.content);
});

test("未结束的同一回合只合并历史重建过的进度与压缩，保留其他回合原文", () => {
  const progress = { type: "agentMessage", phase: "commentary", text: "进度已核对。" };
  const turns = [
    { id: "older", status: "completed", items: [{ ...progress, id: "item-14" }] },
    { id: "running", status: "inProgress", items: [{ ...progress, id: "item-82" }, { id: "item-83", type: "contextCompaction" }] },
  ];
  let live = emptyLiveTimeline();
  for (const [sequence, turnId, timelineReplayIndex, item] of [
    [2, "running", 0, { ...progress, id: "live-82" }],
    [3, "running", 0, { id: "live-83", type: "contextCompaction" }],
    [5, "running", 1, { ...progress, id: "later-84" }],
    [6, "separate", 0, { ...progress, id: "next-85" }],
  ] as const) {
    live = applyTimelineEvent(live, { method: "item/completed", sequence, epoch: "native", eventId: `native:${sequence}`, params: { turnId, timelineReplayIndex, item } });
  }
  const messages = sessionMessages("thread", turns, live, null, 4, "native");
  assert.deepEqual(messages.map(entry => entry.item.id), ["item-14", "item-82", "item-83", "later-84", "next-85"]);
  assert.equal(messages.find(entry => entry.item.type === "contextCompaction")?.item.status, "completed");
  const afterReconnect = applyTimelineEvent(emptyLiveTimeline(), { method: "item/completed", sequence: 7, epoch: "native", eventId: "native:7",
    params: { turnId: "running", timelineReplayIndex: 1, item: { ...progress, id: "after-reconnect" } } });
  assert.ok(sessionMessages("thread", turns, afterReconnect, null, 8, "native").some(entry => entry.item.id === "after-reconnect"));
});
