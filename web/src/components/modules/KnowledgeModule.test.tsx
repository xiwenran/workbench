import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { knowledgeApi } from "../../lib/knowledge-api.js";
import { KnowledgeModule } from "./KnowledgeModule.js";
import { conversationApi } from "../../lib/conversation-api.js";
import { knowledgeMaintenanceApi, KnowledgeMaintenanceApiError } from "../../lib/knowledge-maintenance-api.js";
const companion = { id: "writing-methodology" as const, name: "写作规范", sourcePath: "/fixture/home/Obsidian/PersonalWiki/规范/写作方法论.md", readable: true, sha256: "c".repeat(64), bytes: 120 };

test("知识模块两维护薄入口实际触发panel，无项目仍按库授权显示缺项，关闭/Esc与项目切换隔离", async () => {
  const original = { ...knowledgeApi }, maintenanceOriginal = { ...knowledgeMaintenanceApi }; const calls: string[] = [];
  knowledgeApi.workflowRules = async () => ({ rules: [], companion }); knowledgeApi.status = async () => ({ configured: false, connection: null, health: { ok: false } });
  knowledgeMaintenanceApi.publicationInspect = async () => { calls.push("publication"); throw new KnowledgeMaintenanceApiError("缺少本次流程授权：分享/已发布、关于我/个人简介.md。尚未读取目标正文。", "MAINTENANCE_PERMISSION_MISSING", undefined, ["分享/已发布", "关于我/个人简介.md"]); };
  knowledgeMaintenanceApi.profileInspect = async () => { calls.push("profile"); throw new KnowledgeMaintenanceApiError("缺少本次流程授权：关于我/项目总览.md、关于我/任务看板.md。尚未读取目标正文。", "MAINTENANCE_PERMISSION_MISSING", undefined, ["关于我/项目总览.md", "关于我/任务看板.md"]); };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null; Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } }); Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true }); Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"), root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === text)!;
  try {
    await act(async () => root.render(<KnowledgeModule />)); assert.deepEqual(calls, []);
    await act(async () => button("归档已发布文章").click()); assert.deepEqual(calls, ["publication"]); assert.ok(document.querySelector('[role="dialog"][aria-label="归档已发布文章"]')); assert.ok(document.querySelector('[aria-label="已发布文章归档"]')); assert.match(document.body.textContent!, /分享\/已发布.*个人简介.md.*尚未读取目标正文/);
    await act(async () => (document.querySelector('[aria-label="关闭弹窗"]') as HTMLButtonElement).click()); assert.equal(document.querySelector('[role="dialog"]'), null);
    await act(async () => button("维护项目总览与任务看板").click()); assert.deepEqual(calls, ["publication", "profile"]); assert.ok(document.querySelector('[aria-label="个人项目与任务维护"]')); assert.match(document.body.textContent!, /项目总览.md.*任务看板.md.*尚未读取目标正文/);
    const dialog = document.querySelector('[role="dialog"]')!; await act(async () => { const event = new window.Event("keydown", { bubbles: true, cancelable: true }); Object.defineProperty(event, "key", { value: "Escape" }); dialog.dispatchEvent(event); }); assert.equal(document.querySelector('[role="dialog"]'), null);
    await act(async () => button("归档已发布文章").click()); await act(async () => root.render(<KnowledgeModule projectId="other" />)); assert.equal(document.querySelector('[role="dialog"]'), null); assert.equal(document.querySelector('[aria-label="已发布文章归档"]'), null);
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeApi, original); Object.assign(knowledgeMaintenanceApi, maintenanceOriginal); }
});

test("知识模块展示规则用途与来源，点击才读原文，未接入流程不伪造执行", async () => {
  const original = { ...knowledgeApi }; const reads: string[] = []; let fail = false;
  const rule = { id: "obsidian-capture" as const, name: "目录、模板与记录", purpose: "说明目录与记录流程", sourcePath: "/fixture/skills/obsidian-capture/SKILL.md", readable: true, execution: "pending" as const, sha256: "a".repeat(64), bytes: 100 };
  knowledgeApi.workflowRules = async () => ({ rules: [rule, { ...rule, id: "obsidian-lint", name: "巡检", readable: false, error: "原规则不存在" }], companion });
  knowledgeApi.workflowRule = async (id) => { reads.push(id); if (fail) throw new Error("规则已移走"); return { ...rule, sha256: "b".repeat(64), content: "# 只读原规则<script>不执行</script>" }; };
  knowledgeApi.status = async () => ({ configured: false, connection: null, health: { ok: false } });
  const { window } = parseHTML("<html><body></body></html>");
  window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll("button")].find((entry) => entry.textContent === text)!;
  try {
    await act(async () => root.render(<KnowledgeModule />));
    assert.ok(host.querySelector(".studio-settings-main__header h3")); assert.ok(host.querySelector(".studio-settings-main__body"));
    assert.deepEqual(reads, []); assert.match(host.textContent!, /说明目录与记录.*来源：\/fixture/);
    assert.match(host.textContent!, /版本摘要 aaaaaaaaaaaa.*只读准备/);
    assert.match(host.textContent!, /未执行其中的脚本/);
    assert.match(host.querySelector('[aria-label="写作规范来源"]')?.textContent!, /写作规范可用.*写作方法论.md.*SHA-256/);
    assert.match(host.textContent!, /基础只读巡检已接入/);
    assert.match(host.textContent!, /本地正文可先判断去向.*收件箱可审阅建议并逐条确认.*网页抓取和主动发现尚未接入/);
    assert.equal((host.querySelector('[aria-label="查看原规则 巡检"]') as HTMLButtonElement).disabled, true);
    const view = () => host.querySelector('[aria-label="查看原规则 目录、模板与记录"]') as HTMLButtonElement;
    await act(async () => view().click()); assert.deepEqual(reads, ["obsidian-capture"]);
    assert.equal(host.querySelector("code")?.textContent, "# 只读原规则<script>不执行</script>"); assert.equal(host.querySelector("script"), null);
    assert.match(host.textContent!, /版本摘要 bbbbbbbbbbbb/);
    fail = true; await act(async () => view().click()); assert.match(host.textContent!, /规则已移走/);
    assert.equal(host.querySelector('[aria-label="原规则只读预览"]'), null);
    await act(async () => button("搜索与阅读").click()); assert.match(host.textContent!, /尚未连接知识库/);
    assert.ok(host.querySelector('[aria-label="知识库搜索与阅读"]'));
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeApi, original); }
});

test("整理入口重复点击只创建一次，失败保留意图并用同一请求重试，无连接不创建", async () => {
  const original = { ...knowledgeApi }; const start = conversationApi.start;
  const rule = { id: "obsidian-intake" as const, name: "资料整理", purpose: "确认去向", sourcePath: "/fixture/intake/SKILL.md", readable: true, execution: "pending" as const, sha256: "a".repeat(64), bytes: 100 };
  const connection = { root: "/fixture/wiki", allowedDirectories: ["收件箱"], enabled: true, readonly: true as const };
  let connected = true; let fail = true; let companionReadable = true; const requests: string[] = []; const handoffs: string[] = [];
  knowledgeApi.workflowRules = async () => ({ rules: [rule], companion: { ...companion, readable: companionReadable, ...(companionReadable ? {} : { error: "写作规范文件不存在" }) } });
  knowledgeApi.status = async () => ({ configured: connected, connection: connected ? connection : null, health: { ok: connected } });
  conversationApi.start = async (input) => {
    assert.equal(input.mode, "knowledgePreparation"); assert.ok(input.preparation);
    requests.push(input.preparation.requestId);
    if (fail) throw new Error("原技能已停用");
    return { thread: { id: "prepared", cwd: input.cwd }, link: { threadId: "prepared", cwd: input.cwd, createdAt: "now", preparation: {
      mode: "knowledgePreparation", contractVersion: 1, engineVersion: "0.160.0", requestId: input.preparation.requestId, workflowId: rule.id, connection, rule: { name: "obsidian-intake", path: rule.sourcePath, sha256: rule.sha256 }, companion: { id: companion.id, path: companion.sourcePath, sha256: companion.sha256, bytes: companion.bytes }
    } } };
  };
  const { window } = parseHTML("<html><body></body></html>");
  window.document.oninput = null;
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  try {
    await act(async () => root.render(<KnowledgeModule cwd="/workspace" onPreparation={(value) => handoffs.push(value.intent)} />));
    const textarea = host.querySelector("textarea")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => { setter.call(textarea, "确认这段资料的去向"); textarea.dispatchEvent(new window.Event("input", { bubbles: true })); });
    const button = host.querySelector('[aria-label="进入整理会话 资料整理"]') as HTMLButtonElement;
    await act(async () => { button.click(); button.click(); });
    assert.equal(requests.length, 1); assert.deepEqual(handoffs, []);
    assert.equal(textarea.value, "确认这段资料的去向"); assert.match(host.textContent!, /原技能已停用/);
    fail = false; await act(async () => button.click());
    assert.equal(requests[0], requests[1]); assert.deepEqual(handoffs, ["确认这段资料的去向"]);
    connected = false; await act(async () => button.click());
    assert.equal(requests.length, 2); assert.match(host.textContent!, /尚未连接知识库/);
    companionReadable = false;
    const refresh = [...host.querySelectorAll("button")].find((entry) => entry.textContent === "刷新规则来源")!;
    await act(async () => refresh.click());
    assert.equal(button.disabled, true); assert.match(host.textContent!, /写作规范缺失或不可读取.*写作规范文件不存在/);
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeApi, original); conversationApi.start = start; }
});
