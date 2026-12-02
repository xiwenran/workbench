import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { conversationApi } from "../lib/conversation-api.js";
import { codexAccountApi } from "../lib/codex-account-api.js";
import { ConversationModule } from "./modules/ConversationModule.js";
import { ConversationTimeline } from "./ConversationTimeline.js";
import { NativeWorkflowModule } from "./modules/NativeWorkflowModule.js";
import { nativeActions } from "@core/conversation-native-actions.js";
import type { BootstrapState } from "../shared/contracts.js";
import type { CodexAccountStatus } from "@core/codex-account-types.js";

test("普通检查隐藏，失败仍可展开且回复与成果顺序保持", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "React");
  Object.defineProperty(globalThis, "React", { value: React, configurable: true, writable: true });
  try {
  const html = renderToStaticMarkup(<ConversationTimeline onArtifact={() => {}} focusedEntryKey="bad" entries={[
    { key: "one", turnId: "t", item: { type: "hookRun", status: "completed", hookName: "pretool" } },
    { key: "message", turnId: "t", item: { type: "agentMessage", text: "正在处理资料" } },
    { key: "two", turnId: "t", item: { type: "hookRun", status: "completed", hookName: "pretool" } },
    { key: "bad", turnId: "t", item: { type: "hookRun", status: "failed", statusMessage: "权限不足" } }
  ]} />);
  assert.equal(html.split("<summary>检查记录</summary>").length - 1, 0);
  assert.match(html, /正在处理资料/); assert.match(html, /权限不足/);
  assert.doesNotMatch(html, /执行详情 ·|最近 100/);
  const turns = renderToStaticMarkup(<ConversationTimeline onArtifact={() => {}} afterTurn={(id) => <section>{`成品-${id}`}</section>} entries={[
    { key: "first", turnId: "first", item: { type: "agentMessage", text: "第一轮回复" } },
    { key: "second", turnId: "second", item: { type: "agentMessage", text: "第二轮回复" } }
  ]} />);
  assert.ok(turns.indexOf("第一轮回复") < turns.indexOf("成品-first") && turns.indexOf("成品-first") < turns.indexOf("第二轮回复"));
  const configured = renderToStaticMarkup(<ConversationTimeline onArtifact={() => {}} entries={[{ key: "configured", turnId: "t", item: { type: "userMessage", text: "制作卡片\n\n本轮内容要求与参考：\n初始内容处理入口：小红书卡片。\n流程参考文件：/fixed/SKILL.md" } }]} />);
  const doc = parseHTML(configured).document;
  assert.equal(doc.querySelector(".conversation__timeline-text pre")!.textContent, "制作卡片");
  assert.equal(doc.querySelector(".conversation__message-config")!.hasAttribute("open"), false);
  assert.match(doc.querySelector(".conversation__message-config")!.textContent!, /\/fixed\/SKILL.md/);
  } finally { if (previous) Object.defineProperty(globalThis, "React", previous); else Reflect.deleteProperty(globalThis, "React"); }
});

test("composer sends selected per-turn configuration and steers or queues the owned active turn", async () => {
  const savedApi = { ...conversationApi }, savedAccount = { ...codexAccountApi };
  const saved = Object.fromEntries(["window", "document", "navigator", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "Event", "Node", "React", "IS_REACT_ACT_ENVIRONMENT"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { value: new URL("http://127.0.0.1:48231/") });
  window.document.oninput = null;
  const globals: Record<string, unknown> = { window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLInputElement: window.HTMLInputElement, Event: window.Event, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true };
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const sends: unknown[] = [], steers: unknown[] = [], queues: unknown[] = [], interrupts: unknown[] = [];
  const status = { state: "ready", preference: { model: "one", effort: "low" }, models: [
    { id: "one", model: "one", displayName: "第一模型", isDefault: true, defaultReasoningEffort: "low", supportedReasoningEfforts: ["low", "high"] },
    { id: "two", model: "two", displayName: "第二模型", isDefault: false, defaultReasoningEffort: "high", supportedReasoningEfforts: ["low", "high"] }
  ] } as unknown as CodexAccountStatus;
  codexAccountApi.status = async () => status;
  codexAccountApi.subscribe = () => () => {};
  conversationApi.modes = async () => ({ data: [{ name: "Plan", mode: "plan" }, { name: "Default", mode: "default" }] });
  conversationApi.native = async () => ({ data: [":workspace", ":read-only", ":danger-full-access"].map((id) => ({ id, allowed: true })) });
  conversationApi.approvalRequirements = async () => ({ allowedApprovalPolicies: null, allowedApprovalsReviewers: null });
  Object.defineProperty(window, "confirm", { value: () => true, configurable: true });
  conversationApi.list = async () => ({ threads: [], nextCursor: null });
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] });
  conversationApi.savePreferences = async (value) => value;
  conversationApi.clientState = async () => ({});
  conversationApi.saveClientState = async () => ({ saved: true });
  conversationApi.queued = async () => ({ queued: null });
  conversationApi.skills = async () => ({ skills: [{ name: "sample", path: "/work/sample/SKILL.md", enabled: true }], errors: [] });
  conversationApi.start = async () => ({ thread: { id: "thread", cwd: "/work" } });
  conversationApi.send = async (_id, input) => { sends.push(input); return { turnId: "active", execution: { model: input.model!, effort: input.effort! } }; };
  conversationApi.steer = async (_id, input) => { steers.push(input); return { turnId: "active" }; };
  conversationApi.queue = async (_id, expectedTurnId, input) => { queues.push({ expectedTurnId, input }); return { queued: true }; };
  conversationApi.interrupt = async (_id, expected) => { interrupts.push(expected); return { ok: true }; };
  conversationApi.events = () => () => {};
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const select = async (label: string, value: string) => {
    const native = host.querySelector(`select[aria-label="${label}"]`);
    if (native) { await act(async () => { Object.defineProperty(native, "value", { value, configurable: true, writable: true }); native.dispatchEvent(new window.Event("change", { bubbles: true })); }); return; }
    await act(async () => (host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement).click());
    const labels: Record<string, string> = { two: "第二模型", one: "第一模型", auto: "帮我批准", plan: "计划", queue: "排队下一轮", steer: "追加当前要求", switch: "停止后换模型继续" };
    const option = [...window.document.querySelectorAll('button[role="option"]')].find((button) => button.textContent?.startsWith(labels[value]));
    assert.ok(option, `缺少选项 ${label}/${value}`);
    await act(async () => (option as HTMLButtonElement).click());
    assert.equal(window.document.querySelector('[role="dialog"]'), null);
  };
  const input = async (value: string) => act(async () => { const element = host.querySelector("textarea")!; Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(element, value); element.dispatchEvent(new window.Event("input", { bubbles: true })); });
  const clickSend = async () => act(async () => {
    const button = host.querySelector<HTMLButtonElement>(".conversation__send");
    assert.ok(button && !button.disabled, "输入应可发送");
    button.click();
  });
  try {
    await act(async () => root.render(<ConversationModule bootstrap={{ settings: { projectRoot: "/work" }, projects: [] } as unknown as BootstrapState} selectedProjectId="" />));
    await select("会话模型", "two"); await select("审批方式", "auto");
    await act(async () => host.querySelector<HTMLElement>('summary[aria-label="添加内容与操作"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="计划模式"]')!.click());
    assert.equal(host.querySelector('button[aria-label="计划模式"]')?.getAttribute("aria-pressed"), "true");
    await input("初始任务"); await clickSend();
    assert.equal((sends[0] as { model: string }).model, "two"); assert.equal((sends[0] as { effort: string }).effort, "high"); assert.equal((sends[0] as { mode: string }).mode, "plan");
    assert.equal((sends[0] as { approvalMode: string }).approvalMode, "auto"); assert.equal((sends[0] as { permissions: string }).permissions, ":workspace");
    assert.match(host.querySelector('button[aria-label="会话模型"]')!.textContent!, /第二模型/);
    await input("追加要求"); await clickSend();
    assert.equal((steers[0] as { expectedTurnId: string }).expectedTurnId, "active"); assert.equal("model" in (steers[0] as object), false);
    await input("/sample");
    await act(async () => (host.querySelector('button[role="option"]') as HTMLButtonElement).click());
    await clickSend();
    assert.equal((steers[1] as { text: string }).text, "$sample");
    assert.deepEqual((steers[1] as { skillPaths: unknown[] }).skillPaths, [{ name: "sample", path: "/work/sample/SKILL.md" }]);
    await select("会话模型", "one"); await input("继续剩余任务"); await select("运行中输入方式", "switch"); await clickSend();
    assert.equal((queues[0] as { input: { model: string } }).input.model, "one"); assert.deepEqual(interrupts, ["active"]); assert.equal(sends.length, 1);
    const states = {
      "new:visual:xhs:/work": { draft: "卡片草稿", attachments: [{ type: "mention" as const, path: "/work/cards.docx", name: "cards.docx" }] },
      "new:visual:cover:/work": { draft: "封面草稿", attachments: [{ type: "mention" as const, path: "/work/cover.docx", name: "cover.docx" }] }
    };
    conversationApi.clientState = async () => states;
    const persisted: Array<{ key: string; draft: string }> = [];
    conversationApi.saveClientState = async (key, value) => { persisted.push({ key, draft: value.draft }); return { saved: true }; };
    const bootstrap = { managedCodex: true, screenshotBase: "/work/vendor/screenshots", settings: { projectRoot: "/work" }, projects: [] } as unknown as BootstrapState;
    await act(async () => root.render(<NativeWorkflowModule key="workflow" kind="visual" tool="xhs" bootstrap={bootstrap} workspaceDirectories={[]} selectedProjectId="" active />));
    assert.equal((host.querySelector("textarea") as HTMLTextAreaElement).value, "卡片草稿");
    assert.match(host.querySelector(".conversation__skill-chips")!.textContent!, /cards.docx/);
    await act(async () => root.render(<NativeWorkflowModule key="workflow" kind="visual" tool="cover" bootstrap={bootstrap} workspaceDirectories={[]} selectedProjectId="" active />));
    assert.equal((host.querySelector("textarea") as HTMLTextAreaElement).value, "封面草稿");
    assert.match(host.querySelector(".conversation__skill-chips")!.textContent!, /cover.docx/);
    assert.ok(persisted.some((entry) => entry.key === "new:visual:xhs:/work" && entry.draft === "卡片草稿"));
    await clickSend();
    assert.match((sends[1] as { text: string }).text, /封面草稿/);
    assert.equal(host.querySelector(".conversation__send")?.getAttribute("aria-label"), "暂停");
    assert.match(host.querySelector(".native-workflow__continuation")?.textContent ?? "", /封面/);
    await input("改成漫画"); await clickSend();
    assert.equal((steers.at(-1) as { text: string }).text, "改成漫画");
    await act(async () => root.render(<NativeWorkflowModule key="workflow" kind="visual" tool="xhs" bootstrap={bootstrap} workspaceDirectories={[]} selectedProjectId="" active />));
    assert.ok(!host.querySelector(".native-workflow__continuation"));
    assert.equal((host.querySelector("textarea") as HTMLTextAreaElement).value, "卡片草稿");
    conversationApi.readPage = async (id) => ({ thread: { id, cwd: "/target" }, turns: [], nextCursor: null, eventEpoch: "import", eventCursor: "0" });
    await act(async () => root.render(<ConversationModule key="import" bootstrap={bootstrap} workspaceDirectories={[{ cwd: "/work", name: "旧目录", status: "missing", error: "旧目录不存在" }, { cwd: "/target", name: "导入目标", status: "available" }]} selectedProjectId="" openThreadRequest={{ requestId: "import-1", threadId: "imported", cwd: "/target" }} />));
    await input("继续导入的会话"); await clickSend();
    assert.equal((sends.at(-1) as { text: string }).text, "继续导入的会话");
    assert.doesNotMatch(host.querySelector('[role="alert"]')?.textContent ?? "", /旧目录不存在/);
    conversationApi.nativeCapabilities = async () => ({ actions: nativeActions });
    const oldRect = window.HTMLElement.prototype.getBoundingClientRect;
    Object.defineProperty(window, "innerWidth", { value: 1000, configurable: true }); Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
    window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 10, right: 250, top: 10, bottom: 40, width: 240, height: 200, x: 10, y: 10, toJSON() {} });
    await act(async () => (host.querySelector('button[aria-label="当前会话的更多操作"]') as HTMLButtonElement).click());
    const headerMenu = window.document.querySelector('[role="menu"][aria-label="会话操作"]')!;
    assert.ok(headerMenu, "顶部操作使用临时菜单");
    await act(async () => ([...headerMenu.querySelectorAll("button")].find((button) => button.textContent === "持续目标") as HTMLButtonElement).click());
    assert.equal(window.document.querySelector('[role="menu"]'), null, "打开弹窗后关闭背景菜单");
    window.HTMLElement.prototype.getBoundingClientRect = oldRect;
    const dialog = window.document.querySelector('[role="dialog"][aria-label="持续目标"]')!;
    assert.ok(dialog);
    assert.ok(dialog.querySelector('textarea[aria-label="完整任务目标"]'));
    assert.equal(dialog.querySelector('input[aria-label="会话名称"]'), null, "持续目标不能展示重命名字段");
    assert.ok((dialog.querySelector(".conversation__artifact") as HTMLButtonElement).disabled, "目标未填时不能提交");
    conversationApi.readPage = async (id) => ({ thread: { id, cwd: "/target" }, turns: [{ id: "reply", status: "completed", items: [{ id: "answer", type: "agentMessage", phase: "final_answer", text: "这是会话正文" }] }], nextCursor: null, eventEpoch: "plain", eventCursor: "0" });
    const contentBootstrap = { ...bootstrap, projects: [{ id: "content", name: "测试内容", path: "/target", status: "ready" }] } as unknown as BootstrapState;
    conversationApi.list = async () => ({ threads: [{ id: "other", cwd: "/target", name: "另一个会话", preview: "另一个会话" }], nextCursor: null });
    await act(async () => root.render(<ConversationModule key="plain" bootstrap={contentBootstrap} workspaceDirectories={[]} selectedProjectId="content" openThreadRequest={{ requestId: "plain-1", threadId: "plain", cwd: "/target" }} />));
    assert.match(host.textContent!, /这是会话正文/);
    assert.doesNotMatch(host.textContent!, /保存这段文字|预览存入知识库|确认保存为|查看归档记录/);
    assert.equal(host.querySelector(".conversation__thread-actions"), null, "会话行不保留展开区");
    window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 10, right: 250, top: 10, bottom: 40, width: 240, height: 200, x: 10, y: 10, toJSON() {} });
    const otherRow = [...host.querySelectorAll(".conversation__nav-thread")].find(row => row.querySelector(".conversation__nav-thread-main")?.textContent === "另一个会话")!;
    assert.ok(otherRow);
    const rightClick = new window.Event("contextmenu", { bubbles: true, cancelable: true });
    Object.defineProperty(rightClick, "clientX", { value: 60 }); Object.defineProperty(rightClick, "clientY", { value: 80 });
    await act(async () => otherRow.dispatchEvent(rightClick));
    const rowMenu = window.document.querySelector('[role="menu"]')!;
    await act(async () => ([...rowMenu.querySelectorAll("button")].find(button => button.textContent === "重命名") as HTMLButtonElement).click());
    const rename = window.document.querySelector('[role="dialog"][aria-label="重命名会话"]')!;
    assert.ok(rename); assert.equal(window.document.querySelector('[role="menu"]'), null);
    const renames: unknown[] = [];
    conversationApi.native = async (...args) => { renames.push(args); return {}; };
    const name = rename.querySelector('input[aria-label="会话名称"]')!;
    await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, "新标题"); name.dispatchEvent(new window.Event("input", { bubbles: true })); });
    await act(async () => (rename.querySelector(".conversation__artifact") as HTMLButtonElement).click());
    assert.equal((renames[0] as unknown[])[0], "other", "右键操作绑定所点行，不使用当前会话ID");
    window.HTMLElement.prototype.getBoundingClientRect = oldRect;
  } finally {
    await act(async () => root.unmount()); Object.assign(conversationApi, savedApi); Object.assign(codexAccountApi, savedAccount);
    for (const [key, descriptor] of Object.entries(saved)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  }
});
