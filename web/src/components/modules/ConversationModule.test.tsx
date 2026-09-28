import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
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

test("侧栏先加载全局最近会话，展开目录时才加载该目录", async () => {
  const originalList = conversationApi.list;
  const originalSkills = conversationApi.skills;
  const originalPreferences = conversationApi.preferences;
  const originalSavePreferences = conversationApi.savePreferences;
  const savedPreferences: Array<Awaited<ReturnType<typeof conversationApi.preferences>>> = [];
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] });
  conversationApi.savePreferences = async (value) => { savedPreferences.push(value); return value; };
  let resolveList!: (value: Awaited<ReturnType<typeof conversationApi.list>>) => void;
  const calls: Array<string | undefined> = [];
  conversationApi.list = (cwd) => { calls.push(cwd); return cwd
    ? Promise.resolve({ threads: [{ id: "directory-thread", cwd, name: "目录内会话" }], nextCursor: null })
    : new Promise((resolve) => { resolveList = resolve; }); };
  let skillCalls = 0;
  conversationApi.skills = async () => { skillCalls += 1; return { skills: [] }; };
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  globalThis.window = window as typeof globalThis.window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
  globalThis.Node = window.Node;
  globalThis.React = React;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = window.document.createElement("div");
  const navSlot = window.document.createElement("div");
  window.document.body.append(host, navSlot);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  try {
    const bootstrap = { settings: { projectRoot: "/workspace/project" }, projects: [] } as BootstrapState;
    await act(async () => root.render(<ConversationModule bootstrap={bootstrap} selectedProjectId="" navSlot={navSlot} />));
    assert.deepEqual(calls, [undefined]);
    assert.equal(skillCalls, 0);
    assert.match(navSlot.textContent ?? "", /正在读取最近会话/);
    await act(async () => resolveList({ threads: [{ id: "recent", cwd: "/workspace/project", name: "最近会话" }], nextCursor: null }));
    assert.match(navSlot.textContent ?? "", /项目/);
    const load = Array.from(navSlot.querySelectorAll("button")).find((button) => button.textContent === "加载此目录会话");
    assert.ok(load);
    await act(async () => load.click());
    assert.deepEqual(calls, [undefined, "/workspace/project"]);
    assert.match(navSlot.textContent ?? "", /目录内会话/);
    const pin = navSlot.querySelector('button[aria-label="置顶目录内会话"]') as HTMLButtonElement;
    await act(async () => pin.click());
    assert.deepEqual(savedPreferences.at(-1)?.pinnedThreads, [{ id: "directory-thread", title: "目录内会话", cwd: "/workspace/project" }]);
    const toggle = navSlot.querySelector(".conversation__nav-project-toggle") as HTMLButtonElement;
    await act(async () => toggle.click());
    assert.deepEqual(savedPreferences.at(-1)?.collapsedCwds, ["/workspace/project"]);
  } finally {
    await act(async () => root.unmount());
    conversationApi.list = originalList;
    conversationApi.skills = originalSkills;
    conversationApi.preferences = originalPreferences;
    conversationApi.savePreferences = originalSavePreferences;
  }
});

test("新线程首回合完成前不读取空 rollout，并阻止重复发送", async () => {
  const originals = {
    list: conversationApi.list, skills: conversationApi.skills, start: conversationApi.start,
    preferences: conversationApi.preferences, savePreferences: conversationApi.savePreferences,
    send: conversationApi.send, read: conversationApi.read, events: conversationApi.events,
    interrupt: conversationApi.interrupt
  };
  const thread = { id: "new-thread", cwd: "/workspace/project", status: { type: "idle" } };
  let reads = 0;
  let sends = 0;
  let interrupts = 0;
  let onEvent: ((event: { method: string; params: Record<string, unknown> }) => void) | null = null;
  conversationApi.list = async () => ({ threads: [], nextCursor: null });
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] });
  conversationApi.savePreferences = async (value) => value;
  conversationApi.skills = async () => ({ skills: [] });
  conversationApi.start = async () => ({ thread });
  conversationApi.send = async () => {
    sends += 1;
    if (sends === 2) throw new Error("发送失败");
    return { turnId: "turn-1" };
  };
  conversationApi.read = async () => {
    reads += 1;
    return { thread, turns: [{ id: "turn-1", status: "completed", items: [
      { id: "user-1", type: "userMessage", text: "验证首轮" },
      { id: "agent-1", type: "agentMessage", text: "验证通过" }
    ] }] };
  };
  conversationApi.interrupt = async () => { interrupts += 1; return { ok: true }; };
  conversationApi.events = (_id, callback) => { onEvent = callback; return () => undefined; };
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  globalThis.window = window as typeof globalThis.window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
  globalThis.Event = window.Event;
  globalThis.MouseEvent = window.MouseEvent;
  globalThis.Node = window.Node;
  globalThis.getComputedStyle = window.getComputedStyle ? window.getComputedStyle.bind(window) : (() => ({}) as CSSStyleDeclaration);
  globalThis.React = React;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  try {
    const bootstrap = { settings: { projectRoot: "/workspace/project" }, projects: [] } as BootstrapState;
    await act(async () => root.render(<ConversationModule bootstrap={bootstrap} selectedProjectId="" />));
    const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    assert.ok(setter);
    await act(async () => {
      setter.call(textarea, "验证首轮");
      textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
      textarea.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    const send = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "发送");
    assert.ok(send);
    assert.equal((send as HTMLButtonElement).disabled, false);
    await act(async () => send.dispatchEvent(new window.Event("click", { bubbles: true })));
    assert.equal(reads, 0);
    assert.equal(sends, 1);
    assert.match(host.textContent ?? "", /验证首轮/);
    await act(async () => onEvent?.({ method: "turn/started", params: { threadId: thread.id, turnId: "turn-1" } }));
    assert.equal(reads, 0);
    assert.equal((host.querySelector(".conversation__composer-footer button") as HTMLButtonElement).disabled, true);
    const stop = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "停止");
    assert.ok(stop);
    assert.equal((stop as HTMLButtonElement).disabled, false);
    await act(async () => stop.dispatchEvent(new window.Event("click", { bubbles: true })));
    assert.equal(interrupts, 1);
    assert.equal(reads, 0);
    assert.match(host.textContent ?? "", /正在停止/);
    await act(async () => onEvent?.({ method: "turn/completed", params: { threadId: thread.id, turnId: "turn-1" } }));
    assert.equal(reads, 1);
    assert.match(host.textContent ?? "", /验证通过/);
    const nextTextarea = host.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => { setter.call(nextTextarea, "保留草稿"); nextTextarea.dispatchEvent(new window.Event("input", { bubbles: true })); });
    const nextSend = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "发送");
    assert.ok(nextSend);
    await act(async () => nextSend.dispatchEvent(new window.Event("click", { bubbles: true })));
    assert.equal(sends, 2);
    assert.equal((host.querySelector("textarea") as HTMLTextAreaElement).value, "保留草稿");
    assert.match(host.textContent ?? "", /发送失败/);
    assert.equal(host.querySelector(".conversation__running"), null);
  } finally {
    await act(async () => root.unmount());
    Object.assign(conversationApi, originals);
  }
});
