import test from "node:test";
import assert from "node:assert/strict";
import { conversationWorkflowContext } from "./conversation-workflow.js";

test("会话入口保留个性参数、真实参考和流程；数量必须来自用户消息", () => {
  const context = conversationWorkflowContext({ kind: "visual", tool: "xhs", title: "小红书卡片", dimensions: { style: "cute" }, aspectRatio: "3:4", referenceRoot: "/work/vendor/screenshots", reference: { path: "/work/vendor/screenshots/xhs/cute.webp", name: "参考图" } });
  assert.match(context.text, /数量和尺寸以本轮明确要求为准/);
  assert.equal(context.referenceFiles[0].path, "/work/vendor/skills/baoyu-xhs-images/SKILL.md");
  assert.equal(context.referenceFiles[1].type, "localImage");
  for (const key of ["count", "slides"]) assert.throws(() => conversationWorkflowContext({ kind: "visual", tool: "xhs", title: "卡片", dimensions: { [key]: "5" } }), /数量/);
  assert.throws(() => conversationWorkflowContext({ kind: "visual", tool: "xhs", title: "卡片", dimensions: { style: "unknown" } }), /个性选项/);
  assert.throws(() => conversationWorkflowContext({ kind: "visual", tool: "xhs", title: "卡片", aspectRatio: "99:1" }), /画幅比例/);
});

test("后续参考不重新锁定初始工具；文字工具引用自身流程", () => {
  const continuation = conversationWorkflowContext({ kind: "visual", tool: "xhs", title: "小红书卡片", referenceRoot: "/work/vendor/screenshots" }, true);
  assert.doesNotMatch(continuation.text, /初始内容处理入口/);
  assert.equal(continuation.referenceFiles.length, 0);
  assert.match(conversationWorkflowContext({ kind: "text", tool: "translate", title: "翻译", referenceRoot: "/work/vendor/screenshots" }).referenceFiles[0].path, /baoyu-translate\/SKILL.md$/);
  assert.throws(() => conversationWorkflowContext({ kind: "text", tool: "unknown", title: "未知" }), /不支持/);
});
