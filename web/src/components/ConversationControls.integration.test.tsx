import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { conversationApi } from "../lib/conversation-api.js";
import { codexAccountApi } from "../lib/codex-account-api.js";
import { ConversationModule } from "./modules/ConversationModule.js";
import { ConversationTimeline } from "./ConversationTimeline.js";
import type { BootstrapState } from "../shared/contracts.js";
import type { CodexAccountStatus } from "@core/codex-account-types.js";

test("routine checks stay in one diagnostic entry across messages while failures stay visible", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "React");
  Object.defineProperty(globalThis, "React", { value: React, configurable: true, writable: true });
  try {
  const html = renderToStaticMarkup(<ConversationTimeline onArtifact={() => {}} entries={[
    { key: "one", turnId: "t", item: { type: "hookRun", status: "completed", hookName: "pretool" } },
    { key: "message", turnId: "t", item: { type: "agentMessage", text: "正在处理资料" } },
    { key: "two", turnId: "t", item: { type: "hookRun", status: "completed", hookName: "pretool" } },
    { key: "bad", turnId: "t", item: { type: "hookRun", status: "failed", statusMessage: "权限不足" } }
  ]} />);
  assert.equal(html.split("<summary>检查记录</summary>").length - 1, 1);
  assert.match(html, /正在处理资料/); assert.match(html, /权限不足/);
  assert.doesNotMatch(html, /执行详情 ·|最近 100/);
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
  const select = async (label: string, value: string) => act(async () => { const element = host.querySelector(`select[aria-label="${label}"]`)!; Object.defineProperty(element, "value", { value, configurable: true, writable: true }); element.dispatchEvent(new window.Event("change", { bubbles: true })); });
  const input = async (value: string) => act(async () => { const element = host.querySelector("textarea")!; Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(element, value); element.dispatchEvent(new window.Event("input", { bubbles: true })); });
  const clickSend = async () => act(async () => (host.querySelector('button[aria-label="发送"]') as unknown as HTMLButtonElement).click());
  try {
    await act(async () => root.render(<ConversationModule bootstrap={{ settings: { projectRoot: "/work" }, projects: [] } as unknown as BootstrapState} selectedProjectId="" />));
    await select("会话模型", "two"); await select("审批方式", "auto"); await select("会话模式", "plan"); await input("初始任务"); await clickSend();
    assert.equal((sends[0] as { model: string }).model, "two"); assert.equal((sends[0] as { effort: string }).effort, "high"); assert.equal((sends[0] as { mode: string }).mode, "plan");
    assert.equal((sends[0] as { approvalMode: string }).approvalMode, "auto"); assert.equal((sends[0] as { permissions: string }).permissions, ":workspace");
    assert.equal((host.querySelector('select[aria-label="会话模型"]') as HTMLSelectElement).value, "two");
    await input("追加要求"); await clickSend();
    assert.equal((steers[0] as { expectedTurnId: string }).expectedTurnId, "active"); assert.equal("model" in (steers[0] as object), false);
    await input("/sample");
    await act(async () => (host.querySelector('button[role="option"]') as HTMLButtonElement).click());
    await clickSend();
    assert.equal((steers[1] as { text: string }).text, "$sample");
    assert.deepEqual((steers[1] as { skillPaths: unknown[] }).skillPaths, [{ name: "sample", path: "/work/sample/SKILL.md" }]);
    await select("会话模型", "one"); await select("运行中输入方式", "switch"); await input("继续剩余任务"); await clickSend();
    assert.equal((queues[0] as { input: { model: string } }).input.model, "one"); assert.deepEqual(interrupts, ["active"]); assert.equal(sends.length, 1);
  } finally {
    await act(async () => root.unmount()); Object.assign(conversationApi, savedApi); Object.assign(codexAccountApi, savedAccount);
    for (const [key, descriptor] of Object.entries(saved)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  }
});
