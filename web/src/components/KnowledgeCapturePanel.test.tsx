import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { KnowledgeCapturePanel } from "./KnowledgeCapturePanel.js";
import { KnowledgeContentModule } from "./modules/KnowledgeContentModule.js";
import { conversationApi, type KnowledgePreparationHandoff } from "../lib/conversation-api.js";
import { knowledgeApi } from "../lib/knowledge-api.js";

test("知识管理可见记录入口只创建已登记目录的只读准备会话，未自动发稿或入库", async () => {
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
  function Flow() { const [open, setOpen] = React.useState(false); return open ? <KnowledgeCapturePanel directories={["/registered-preparation"]} onPreparation={value => handoffs.push(value)} /> : <KnowledgeContentModule onSettings={() => {}} onCapture={() => setOpen(true)} />; }
  try {
    await act(async () => root.render(<Flow />)); await act(async () => button("记录信息").click());
    assert.equal(button("进入整理会话").disabled, true); assert.equal(starts.length, 0);
    const input = host.querySelector<HTMLTextAreaElement>('[aria-label="信息正文"]')!;
    await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, "需要记录的事实"); input.dispatchEvent(new window.Event("input", { bubbles: true })); });
    assert.equal(button("进入整理会话").disabled, false);
    await act(async () => { button("进入整理会话").click(); button("进入整理会话").click(); });
    assert.equal(starts.length, 1); assert.equal(handoffs.length, 1); assert.equal(handoffs[0].link.cwd, "/registered-preparation"); assert.match(handoffs[0].intent, /需要记录的事实/);
    assert.equal((starts[0] as { preparation: { workflowId: string } }).preparation.workflowId, "obsidian-capture");
  } finally { await act(async () => root.unmount()); Object.assign(conversationApi, original); Object.assign(knowledgeApi, originalKnowledge); }
});
