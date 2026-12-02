import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { KnowledgeCapturePanel } from "./KnowledgeCapturePanel.js";
import { WorkbenchModal } from "./WorkbenchModal.js";
import { KnowledgeContentModule } from "./modules/KnowledgeContentModule.js";
import { conversationApi, type KnowledgePreparationHandoff } from "../lib/conversation-api.js";
import { knowledgeApi } from "../lib/knowledge-api.js";
import type { BootstrapState } from "../shared/contracts.js";

test("知识库记录指令只创建已登记目录的只读准备会话，未自动发稿或入库", async () => {
  const original = { ...conversationApi }; const originalKnowledge = { ...knowledgeApi }; const starts: unknown[] = []; const handoffs: KnowledgePreparationHandoff[] = [];
  const connection = { root: "/wiki", allowedDirectories: ["."], readonly: true as const, enabled: true };
  knowledgeApi.status = async () => ({ configured: true, connection, health: { ok: true } });
  knowledgeApi.workflowRules = async () => ({ rules: [{ id: "obsidian-capture", name: "记录信息", purpose: "记录", sourcePath: "/capture", readable: true, sha256: "a".repeat(64) }], companion: { id: "writing-methodology", name: "写作规范", sourcePath: "/writing", readable: true } });
  conversationApi.start = async input => {
    starts.push(input); assert.equal(input.projectId, undefined);
    return { thread: { id: "prepared", cwd: input.cwd }, link: { threadId: "prepared", cwd: input.cwd, createdAt: "now", preparation: { mode: "knowledgePreparation", contractVersion: 1, engineVersion: "0.160.0", requestId: input.preparation!.requestId, workflowId: "obsidian-capture", connection, rule: { name: "记录信息", path: "/capture", sha256: "a".repeat(64) }, companion: { id: "writing-methodology", path: "/writing", sha256: "b".repeat(64), bytes: 20 } } } };
  };
  conversationApi.send = async () => assert.fail("准备入口不发送回合");
  knowledgeApi.confirmSave = async () => assert.fail("准备入口不写知识库");
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host); const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const button = (name: string) => [...host.querySelectorAll("button")].find(value => value.textContent === name)!;
  const text = "记录到知识库\n需要记录的事实";
  function Flow() {
    const [seed, setSeed] = React.useState<{ text: string; cwd: string } | null>(null);
    const bootstrap = { settings: { projectRoot: "/registered-preparation" }, projects: [] } as unknown as BootstrapState;
    return seed
      ? <KnowledgeCapturePanel directories={["/registered-preparation"]} initialCwd={seed.cwd} initialText={seed.text} onPreparation={value => handoffs.push(value)} />
      : <KnowledgeContentModule bootstrap={bootstrap} onSettings={() => {}} onKnowledgeRequest={request => {
        assert.deepEqual(request, { kind: "capture", text, cwd: "/registered-preparation" });
        setSeed(request);
      }} />;
  }
  try {
    await act(async () => root.render(<Flow />));
    await act(async () => {
      const input = host.querySelector<HTMLTextAreaElement>(".conversation__composer textarea")!;
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>(".conversation__send")!.click());
    assert.ok(host.querySelector('[aria-label="记录信息准备"]'), host.textContent ?? "");
    assert.equal(starts.length, 0);
    assert.equal(button("进入整理会话").disabled, false);
    await act(async () => { button("进入整理会话").click(); button("进入整理会话").click(); });
    assert.equal(starts.length, 1); assert.equal(handoffs.length, 1); assert.equal(handoffs[0].link.cwd, "/registered-preparation"); assert.match(handoffs[0].intent, /需要记录的事实/);
    assert.equal((starts[0] as { preparation: { workflowId: string } }).preparation.workflowId, "obsidian-capture");
  } finally { await act(async () => root.unmount()); Object.assign(conversationApi, original); Object.assign(knowledgeApi, originalKnowledge); }
});

test("成果预填保留正文与来源，仍由用户进入只读整理会话", async context => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const connection = { root: "/wiki", allowedDirectories: ["."], readonly: true as const, enabled: true }; let starts = 0;
  context.mock.method(knowledgeApi, "status", async () => ({ configured: true, connection, health: { ok: true } }));
  context.mock.method(knowledgeApi, "workflowRules", async () => ({ rules: [{ id: "obsidian-capture", name: "记录信息", purpose: "记录", sourcePath: "/capture", readable: true, sha256: "a".repeat(64) }], companion: { readable: true } }));
  context.mock.method(conversationApi, "start", async (input: Parameters<typeof conversationApi.start>[0]) => {
    starts++; assert.equal(input.cwd, "/selected-project");
    return { thread: { id: "outcome-preparation", cwd: input.cwd }, link: { threadId: "outcome-preparation", cwd: input.cwd, preparation: { requestId: input.preparation!.requestId, workflowId: "obsidian-capture" } } };
  });
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  let handoff: KnowledgePreparationHandoff | undefined;
  try {
    await act(async () => root.render(<KnowledgeCapturePanel directories={["/first-project", "/selected-project"]} initialCwd="/selected-project" initialText="# 已核对成果\n\n实际结果" initialSource="原任务与产物" onPreparation={value => { handoff = value; }} />));
    assert.equal(starts, 0);
    const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === "进入整理会话")!;
    assert.equal(button.disabled, false); await act(async () => button.click());
    assert.equal(starts, 1); assert.match(handoff!.intent, /# 已核对成果/); assert.match(handoff!.intent, /原任务与产物/);
  } finally { await act(async () => root.unmount()); }
});

test("记录信息中的目录选择独立处理键盘，Escape 保留正文并逐层关闭", async () => {
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  // linkedom 没有浏览器焦点管理；仅模拟 focus，事件仍经过真实 React portal。
  Object.defineProperties(window, { innerWidth: { value: 1280, configurable: true }, innerHeight: { value: 800, configurable: true } });
  let activeElement: HTMLElement | null = null;
  Object.defineProperty(window.document, "activeElement", { configurable: true, get: () => activeElement });
  window.HTMLElement.prototype.focus = function () { activeElement = this; };
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const query = <T extends HTMLElement>(selector: string) => window.document.querySelector<T>(selector)!;
  const key = async (target: HTMLElement, value: string, shiftKey = false) => {
    const event = new window.Event("keydown", { bubbles: true, cancelable: true });
    Object.assign(event, { key: value, shiftKey });
    await act(async () => { target.dispatchEvent(event); });
    return event;
  };
  function Flow() {
    const [open, setOpen] = React.useState(false);
    return <><button onClick={() => setOpen(true)}>记录信息</button>{open && <WorkbenchModal label="记录信息" onClose={() => setOpen(false)}><KnowledgeCapturePanel directories={["/registered-preparation", "/second-preparation"]} onPreparation={() => assert.fail("关闭目录选择不准备会话")} /></WorkbenchModal>}</>;
  }
  try {
    await act(async () => root.render(<Flow />));
    const opener = host.querySelector<HTMLButtonElement>("button")!; opener.focus();
    await act(async () => opener.click());
    const input = query<HTMLTextAreaElement>('[aria-label="信息正文"]');
    await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, "保留这段合成正文"); input.dispatchEvent(new window.Event("input", { bubbles: true })); });
    const trigger = query<HTMLButtonElement>('[aria-label="准备工作目录"]'); trigger.focus();
    await act(async () => trigger.click());
    const choice = query<HTMLElement>('[role="dialog"][aria-label="选择准备工作目录"]');
    const options = [...choice.querySelectorAll<HTMLButtonElement>("button")];
    assert.equal(options.length, 2, "短选择面板仅保留两个目录选项");
    assert.ok(window.document.activeElement === options[0], "打开选择后聚焦当前目录");
    assert.equal((await key(options[0], "ArrowDown")).defaultPrevented, true);
    assert.ok(window.document.activeElement === options[1], "方向键聚焦下一目录");
    assert.equal((await key(options[1], "ArrowDown")).defaultPrevented, true);
    assert.ok(window.document.activeElement === options[0], "方向键循环回到首个目录");
    assert.equal((await key(options[0], "Tab", true)).defaultPrevented, true);
    assert.ok(window.document.activeElement === options[1], "子层 Shift+Tab 返回末个目录");
    assert.equal((await key(options[1], "Tab")).defaultPrevented, true);
    assert.ok(window.document.activeElement === options[0], "子层 Tab 返回首个目录");
    await key(options[0], "Escape");
    assert.equal(window.document.querySelector('[aria-label="选择准备工作目录"]'), null);
    assert.ok(window.document.querySelector('[role="dialog"][aria-label="记录信息"]'), "子层 Escape 后外层保持打开");
    assert.equal(query<HTMLTextAreaElement>('[aria-label="信息正文"]').value, "保留这段合成正文");
    assert.ok(window.document.activeElement === trigger, "关闭选择后聚焦目录触发按钮");
    const close = query<HTMLButtonElement>('[aria-label="关闭弹窗"]'); close.focus();
    await key(close, "Tab", true);
    const submit = [...window.document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "进入整理会话")!;
    assert.ok(window.document.activeElement === submit, "外层 Shift+Tab 返回末个按钮");
    await key(submit, "Tab");
    assert.ok(window.document.activeElement === close, "外层 Tab 返回首个按钮");
    await key(close, "Escape");
    assert.equal(window.document.querySelector('[role="dialog"]'), null);
    assert.ok(window.document.activeElement === opener, "关闭外层后聚焦记录信息入口");
  } finally { await act(async () => root.unmount()); }
});
