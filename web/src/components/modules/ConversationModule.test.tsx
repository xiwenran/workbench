import assert from "node:assert/strict";
import test from "node:test";
import { artifactPaths, toolResult } from "./ConversationModule.js";

test("图言动态工具回执仅提取结果路径与摘要", () => {
  const item = {
    type: "dynamicToolCall",
    tool: "tuyan_generate_image",
    contentItems: [{ type: "inputText", text: JSON.stringify({
      summary: "已生成 1 张图片",
      artifactPaths: ["/workspace/output.png", "file:///tmp/unsafe.png", "/tmp/../escape.png"]
    }) }]
  };
  assert.equal(toolResult(item)?.summary, "已生成 1 张图片");
  assert.deepEqual(artifactPaths(item), ["/workspace/output.png"]);
});
