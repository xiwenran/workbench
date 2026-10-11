import assert from "node:assert/strict";
import test from "node:test";
import { conversationSubtasks, subtaskIds, subtaskStatus, verifiedSubtask } from "./conversation-subtasks.js";
import type { TimelineEntry } from "./conversation-timeline.js";

test("真实目标 ID 合并最后状态，协作动作结束不代表子任务完成", () => {
  const entry = (key: string, item: TimelineEntry["item"]): TimelineEntry => ({ key, turnId: "turn", item });
  const tasks = conversationSubtasks([
    entry("spawn", { id: "action-id", type: "collabAgentToolCall", status: "completed", receiverThreadIds: ["child-a", "child-b"], agentsStates: { "child-a": { status: "running", agentNickname: "资料" } } }),
    entry("wait", { id: "wait-id", type: "collabAgentToolCall", status: "completed", agentsStates: { "child-a": { status: "completed" } } }),
    entry("activity", { type: "subAgentActivity", agentThreadId: "child-b", agentPath: "/root/draft", kind: "interacted" })
  ]);
  assert.deepEqual([...tasks.keys()], ["child-a", "child-b"]);
  assert.deepEqual(tasks.get("child-a"), { id: "child-a", name: "资料", status: "completed", entryKey: "spawn" });
  assert.equal(tasks.get("child-b")?.status, "");
  assert.equal(subtaskStatus(tasks.get("child-b")!.status), "状态未取得");
  assert.equal(subtaskStatus("future-state"), "状态未取得");
  assert.deepEqual(subtaskIds({ id: "action-only", type: "collabAgentToolCall", status: "completed" }), []);
});

test("正文归属严格核对 ID 和父线程，跨工作目录不影响真实归属", () => {
  assert.equal(verifiedSubtask({ id: "child", parentThreadId: "parent", cwd: "/other" }, "child", "parent"), true);
  const source = { subAgent: { thread_spawn: { parent_thread_id: "parent" } } };
  assert.equal(verifiedSubtask({ id: "child", source }, "child", "parent"), true);
  assert.equal(verifiedSubtask({ id: "wrong", parentThreadId: "parent" }, "child", "parent"), false);
  assert.equal(verifiedSubtask({ id: "child" }, "child", "parent"), false);
  assert.equal(verifiedSubtask({ id: "child", parentThreadId: "other", source }, "child", "parent"), false);
  assert.equal(verifiedSubtask({ id: "child", parentThreadId: "parent", source: { subAgent: { thread_spawn: { parent_thread_id: "other" } } } }, "child", "parent"), false);
});

test("宿主管理任务采用自身父子绑定，原生来源不伪造，后续真实状态覆盖", () => {
  const item = { id: "tuyan-host:task", type: "hostTask", agentThreadId: "child", status: "running", name: "整理资料" };
  const tasks = conversationSubtasks([{ key: "host", turnId: "parent-turn", item }, { key: "updated", turnId: "parent-turn", item: { ...item, status: "completed" } }]);
  assert.deepEqual(tasks.get("child"), { id: "child", name: "整理资料", status: "completed", entryKey: "host" });
  const thread = { id: "child", tuyanHostTask: { kind: "tuyan-host", taskId: "task", parentThreadId: "parent" } };
  assert.equal(verifiedSubtask(thread, "child", "parent"), true);
  assert.equal(verifiedSubtask(thread, "child", "other"), false);
});
