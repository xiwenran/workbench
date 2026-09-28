import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { artifactPaths, conversationError, toolResult } from "./ConversationModule.js";
import { ConversationModule } from "./ConversationModule.js";
import { conversationApi } from "../../lib/conversation-api.js";
import type { BootstrapState } from "../../shared/contracts.js";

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

test("原生会话被其他客户端占用时显示可操作提示", () => {
  assert.equal(conversationError(new Error("-32600: already has an active writer")),
    "该会话正被其他 Codex 客户端占用。已有记录可查看；请在原客户端释放会话后重试，或新建会话。");
});

test("会话和技能独立完成时分别更新加载状态", async () => {
  const originalList = conversationApi.list;
  const originalSkills = conversationApi.skills;
  let resolveList!: (value: Awaited<ReturnType<typeof conversationApi.list>>) => void;
  let resolveSkills!: (value: Awaited<ReturnType<typeof conversationApi.skills>>) => void;
  conversationApi.list = () => new Promise((resolve) => { resolveList = resolve; });
  conversationApi.skills = () => new Promise((resolve) => { resolveSkills = resolve; });
  const { window } = parseHTML("<html><body></body></html>");
  globalThis.window = window as typeof globalThis.window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.React = React;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host);
  try {
    const bootstrap = { settings: { projectRoot: "/workspace/project" }, projects: [] } as BootstrapState;
    await act(async () => root.render(<ConversationModule bootstrap={bootstrap} selectedProjectId="" />));
    assert.match(host.textContent ?? "", /正在读取 Codex 会话/);
    assert.match(host.textContent ?? "", /正在读取技能/);
    assert.doesNotMatch(host.textContent ?? "", /此目录没有可用技能/);
    await act(async () => resolveSkills({ skills: [{ name: "示例技能", path: "/tmp/skill" }] }));
    assert.match(host.textContent ?? "", /正在读取 Codex 会话/);
    assert.doesNotMatch(host.textContent ?? "", /正在读取技能/);
    await act(async () => resolveList({ threads: [], nextCursor: null }));
    assert.doesNotMatch(host.textContent ?? "", /正在读取 Codex 会话/);
  } finally {
    await act(async () => root.unmount());
    conversationApi.list = originalList;
    conversationApi.skills = originalSkills;
  }
});
