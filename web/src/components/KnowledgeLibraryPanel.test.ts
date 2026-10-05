import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { knowledgeApi, type KnowledgeConnection, type KnowledgeStatus } from "../lib/knowledge-api.js";
import { workbenchApi } from "../lib/workbench-api.js";
import { KnowledgeLibraryPanel } from "./KnowledgeLibraryPanel.js";

test("知识库设置仅配置连接与授权，业务浏览转至知识管理，移出不改原库", async () => {
  const original = { ...knowledgeApi };
  const originalPick = workbenchApi.pickProjectDirectory;
  const calls: string[] = [];
  const saved: KnowledgeConnection[] = [];
  let status: KnowledgeStatus = { configured: false, connection: null, health: { ok: false } };
  knowledgeApi.status = async () => { calls.push("status"); return status; };
  knowledgeApi.register = async (connection) => { saved.push(connection); status = { configured: true, connection, health: { ok: true } }; return status; };
  knowledgeApi.remove = async () => { calls.push("remove"); return { configured: false, connection: null, health: { ok: false } }; };
  knowledgeApi.search = async () => { throw new Error("设置不应触发搜索"); };
  knowledgeApi.list = async (directory) => { calls.push(`list:${directory}`); return { entries: [{ path: "项目/图言/说明.md", name: "说明.md", type: "file" }], scanned: 1, truncated: false }; };
  knowledgeApi.read = async (path) => { calls.push(`read:${path}`); return { path, name: "说明.md", content: "# 原文\n<script>不可执行</script>", size: 42, modifiedAt: "2026-10-04T01:00:00Z" }; };
  workbenchApi.pickProjectDirectory = async () => { calls.push("pick"); return { path: "/fixture/vault" }; };
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  globalThis.window = window as typeof globalThis.window; globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement; globalThis.HTMLInputElement = window.HTMLInputElement; globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
  globalThis.Event = window.Event; globalThis.MouseEvent = window.MouseEvent; globalThis.Node = window.Node;
  globalThis.React = React; Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll("button")].find((entry) => entry.textContent === text)!;
  const field = (label: string) => host.querySelector(`[aria-label="${label}"]`) as HTMLInputElement;
  async function input(label: string, value: string) {
    const node = field(label);
    if (node.tagName === "INPUT" && !node.type) node.type = "text";
    const prototype = node.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    await act(async () => { Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(node, value); node.dispatchEvent(new window.Event("input", { bubbles: true })); });
  }
  async function submit(index: number) { await act(async () => host.querySelectorAll("form")[index]!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }))); }
  try {
    await act(async () => root.render(React.createElement(KnowledgeLibraryPanel)));
    assert.deepEqual(calls, ["status"]); assert.equal(saved.length, 0);
    assert.equal(field("开启只读连接").checked, false); assert.equal(button("保存连接").disabled, true);
    await act(async () => button("选择知识库文件夹").click());
    assert.equal(field("知识库根目录").value, "/fixture/vault"); assert.equal(field("允许读取的相对目录").value, "");
    assert.equal(button("保存连接").disabled, true); assert.equal(saved.length, 0);
    await input("允许读取的相对目录", "项目/图言\n项目/图言"); await submit(0);
    assert.deepEqual(saved[0], { root: "/fixture/vault", allowedDirectories: ["项目/图言"], enabled: false, readonly: true });
    assert.equal(host.querySelector('[aria-label="知识库检索"]'), null);
    const toggle = field("开启只读连接");
    await act(async () => { toggle.checked = true; toggle.dispatchEvent(new window.Event("click", { bubbles: true })); });
    assert.equal(saved.length, 1); await submit(0); assert.equal(saved[1]?.enabled, true);
    assert.equal(host.querySelector('[aria-label="搜索知识库内容"]'), null);
    assert.match(host.textContent!, /搜索与阅读请使用左侧「知识管理」/);
    assert.equal(calls.some((call) => /^(?:list|read|search):/.test(call)), false);
    await act(async () => button("移出连接").click()); assert.ok(calls.includes("remove"));
    assert.match(host.textContent!, /原库文件保持原样/); assert.equal(field("允许读取的相对目录").value, "");
    assert.equal(field("开启只读连接").checked, false);
    knowledgeApi.status = async () => ({ configured: true, connection: saved[1]!, health: { ok: false, error: "知识库已移动" } });
    await act(async () => button("刷新连接状态").click()); assert.match(host.textContent!, /知识库已移动/); assert.equal(host.querySelector('[aria-label="知识库检索"]'), null);
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeApi, original); workbenchApi.pickProjectDirectory = originalPick; }
});
