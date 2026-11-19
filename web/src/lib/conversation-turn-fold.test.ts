import assert from "node:assert/strict";
import test from "node:test";
import type { TimelineEntry } from "./conversation-timeline.js";
import {
  clearProcessOpenMemory, formatElapsed, foldKind, nextProcessOpenOnCompleteChange, processSegments, processSummary,
  rememberProcessOpen, resolveInitialProcessOpen, splitTurn, toolBatchTitle
} from "./conversation-turn-fold.js";

const entry = (key: string, type: string, extra: Record<string, unknown> = {}, turnId = "turn"): TimelineEntry =>
  ({ key, turnId, turnStatus: "completed", item: { id: key, type, ...extra } });

test("按 Codex 原生类型直接分类，未知类型按工具处理", () => {
  assert.equal(foldKind({ type: "userMessage" }), "user");
  assert.equal(foldKind({ type: "reasoning" }), "thinking");
  assert.equal(foldKind({ type: "agentMessage" }), "text");
  assert.equal(foldKind({ type: "hookRun" }), "check");
  for (const type of ["commandExecution", "fileChange", "mcpToolCall", "webSearch", "dynamicToolCall", "imageGeneration", "futureEvent"]) assert.equal(foldKind({ type }), "tool");
});

test("结束回合最后一段正文是最终回答，其余进入过程；失败另列", () => {
  const entries = [entry("u", "userMessage", { content: [] }), entry("r1", "reasoning", { summary: ["a"] }), entry("t1", "agentMessage", { text: "先查" }),
    entry("c1", "commandExecution", { status: "failed", exitCode: 2 }), entry("final", "agentMessage", { text: "结果" }), entry("h", "hookRun", { status: "completed" })];
  const turn = splitTurn(entries, false);
  assert.deepEqual(turn.users.map(e => e.key), ["u"]);
  assert.equal(turn.final?.key, "final");
  assert.deepEqual(turn.process.map(e => e.key), ["r1", "t1", "c1"]);
  assert.deepEqual(turn.attention.map(e => e.key), ["c1"]);
  assert.deepEqual(turn.checks.map(e => e.key), ["h"]);
});

test("运行中只有末尾正在输出的正文归为回复", () => {
  const streaming = splitTurn([entry("t1", "agentMessage", { text: "说明" }), entry("c1", "commandExecution", { status: "inProgress" })], true);
  assert.equal(streaming.final, undefined);
  assert.deepEqual(streaming.process.map(e => e.key), ["t1", "c1"]);
  const answering = splitTurn([entry("c1", "commandExecution", { status: "completed" }), entry("t2", "agentMessage", { text: "正在写" })], true);
  assert.equal(answering.final?.key, "t2");
});

test("结束回合保留有正文的最终回答，迟到的过程消息留在折叠区", () => {
  const answer = entry("final", "agentMessage", { phase: "final_answer", text: "核对结果" });
  const empty = entry("empty", "agentMessage", { phase: "final_answer", text: "" });
  const commentary = entry("late", "agentMessage", { phase: "commentary", text: "过程提示" });
  const turn = splitTurn([answer, empty, commentary], false);
  assert.equal(turn.final?.key, "final");
  assert.deepEqual(turn.process.map(item => item.key), ["empty", "late"]);
});

test("连续思考合并为一段，连续工具按类型成组", () => {
  const segments = processSegments([entry("r1", "reasoning"), entry("r2", "reasoning"), entry("c1", "commandExecution"), entry("c2", "commandExecution"),
    entry("t", "agentMessage"), entry("f", "fileChange"), entry("w", "webSearch"), entry("r3", "reasoning")]);
  assert.deepEqual(segments.map(s => [s.kind, s.entries.map(e => e.key).join(",")]), [
    ["thinking", "r1,r2"], ["tools", "c1,c2"], ["text", "t"], ["tools", "f,w"], ["thinking", "r3"]]);
  assert.equal(toolBatchTitle(segments[1].entries), "运行了 2 个命令");
  assert.equal(toolBatchTitle([entry("f", "fileChange"), entry("g", "fileChange")]), "编辑了 2 个文件");
  assert.equal(toolBatchTitle(segments[3].entries), "调用了 2 个工具");
});

test("卡片标题统计思考、文字、工具和耗时", () => {
  const process = [entry("r1", "reasoning"), entry("r2", "reasoning"), entry("c", "commandExecution"), entry("t", "agentMessage"), entry("r3", "reasoning"), entry("w", "webSearch")];
  assert.equal(processSummary(process, 48_500), "2 段思考 · 1 段文字 · 2 个工具 · 48.5s");
  assert.equal(processSummary([entry("c", "commandExecution")]), "1 个工具");
  assert.equal(formatElapsed(800), "0.8s");
  assert.equal(formatElapsed(65_000), "1m 5s");
});

test("运行中展开，结束时折叠，手动选择按会话和回合记住", () => {
  clearProcessOpenMemory();
  assert.equal(resolveInitialProcessOpen("s", "t", false), true);
  assert.equal(resolveInitialProcessOpen("s", "t", true), false);
  rememberProcessOpen("s", "t", true);
  assert.equal(resolveInitialProcessOpen("s", "t", true), true);
  assert.equal(resolveInitialProcessOpen("other", "t", true), false);
  assert.equal(nextProcessOpenOnCompleteChange({ wasComplete: false, complete: true, currentOpen: true }), false);
  assert.equal(nextProcessOpenOnCompleteChange({ wasComplete: true, complete: true, currentOpen: true }), true);
  assert.equal(nextProcessOpenOnCompleteChange({ wasComplete: true, complete: false, currentOpen: false }), true);
  clearProcessOpenMemory("s");
  assert.equal(resolveInitialProcessOpen("s", "t", true), false);
});
