import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { knowledgeApi } from "../../lib/knowledge-api.js";
import { KnowledgeModule } from "./KnowledgeModule.js";

test("知识模块展示规则用途与来源，点击才读原文，未接入流程不伪造执行", async () => {
  const original = { ...knowledgeApi }; const reads: string[] = []; let fail = false;
  const rule = { id: "obsidian-capture" as const, name: "目录、模板与记录", purpose: "说明目录与记录流程", sourcePath: "/fixture/skills/obsidian-capture/SKILL.md", readable: true, execution: "pending" as const, sha256: "a".repeat(64), bytes: 100 };
  knowledgeApi.workflowRules = async () => ({ rules: [rule, { ...rule, id: "obsidian-lint", name: "巡检", readable: false, error: "原规则不存在" }] });
  knowledgeApi.workflowRule = async (id) => { reads.push(id); if (fail) throw new Error("规则已移走"); return { ...rule, sha256: "b".repeat(64), content: "# 只读原规则<script>不执行</script>" }; };
  knowledgeApi.status = async () => ({ configured: false, connection: null, health: { ok: false } });
  const { window } = parseHTML("<html><body></body></html>");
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
    assert.match(host.textContent!, /版本摘要 aaaaaaaaaaaa.*流程执行待接入/);
    assert.match(host.textContent!, /未执行其中的脚本/);
    assert.match(host.textContent!, /基础只读巡检已接入/);
    assert.match(host.textContent!, /资料入库、沉淀和主动发现仍待接入/);
    assert.equal((host.querySelector('[aria-label="查看原规则 巡检"]') as HTMLButtonElement).disabled, true);
    const view = () => host.querySelector('[aria-label="查看原规则 目录、模板与记录"]') as HTMLButtonElement;
    await act(async () => view().click()); assert.deepEqual(reads, ["obsidian-capture"]);
    assert.equal(host.querySelector("code")?.textContent, "# 只读原规则<script>不执行</script>"); assert.equal(host.querySelector("script"), null);
    assert.match(host.textContent!, /版本摘要 bbbbbbbbbbbb/);
    fail = true; await act(async () => view().click()); assert.match(host.textContent!, /规则读取失败：规则已移走/);
    assert.equal(host.querySelector('[aria-label="原规则只读预览"]'), null);
    await act(async () => button("搜索与阅读").click()); assert.match(host.textContent!, /尚未连接知识库/);
    assert.ok(host.querySelector('[aria-label="知识库搜索与阅读"]'));
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeApi, original); }
});
