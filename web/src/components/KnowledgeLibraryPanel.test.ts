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
  let status: KnowledgeStatus = { configured: true, connection: { root: "/fixture/vault", allowedDirectories: ["已有范围"], enabled: false, readonly: true }, health: { ok: true } };
  knowledgeApi.status = async () => { calls.push("status"); return status; };
  knowledgeApi.register = async (connection) => { saved.push(connection); status = { configured: true, connection, health: { ok: true } }; return status; };
  knowledgeApi.remove = async () => { calls.push("remove"); return { configured: false, connection: null, health: { ok: false } }; };
  knowledgeApi.search = async () => { throw new Error("设置不应触发搜索"); };
  knowledgeApi.list = async (directory) => { calls.push(`list:${directory}`); return { entries: [{ path: "项目/工作台/说明.md", name: "说明.md", type: "file" }], scanned: 1, truncated: false }; };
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
  async function submit(index: number) { await act(async () => host.querySelectorAll("form")[index]!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }))); }
  try {
    await act(async () => root.render(React.createElement(KnowledgeLibraryPanel)));
    assert.deepEqual(calls, ["status"]); assert.equal(saved.length, 0);
    assert.match(host.textContent!, /已有范围/);
    assert.equal(saved.length, 0);
    workbenchApi.pickProjectDirectory = async () => ({ path: "/fixture/outside" });
    await act(async () => button("选择允许读取的文件夹").click());
    assert.match(host.querySelector('[role="alert"]')!.textContent!, /知识库内/);
    assert.match(host.textContent!, /已有范围/); assert.equal(saved.length, 0);
    workbenchApi.pickProjectDirectory = async () => ({ path: "/fixture/vault/项目/工作台" });
    await act(async () => button("选择允许读取的文件夹").click()); await submit(0);
    assert.deepEqual(saved[0], { root: "/fixture/vault", allowedDirectories: ["已有范围", "项目/工作台"], enabled: false, readonly: true });
    assert.equal(host.querySelector('[aria-label="知识库检索"]'), null);
    const toggle = field("开启只读连接");
    await act(async () => { toggle.checked = true; toggle.dispatchEvent(new window.Event("click", { bubbles: true })); });
    assert.equal(saved.length, 1); await submit(0); assert.equal(saved[1]?.enabled, true);
    assert.equal(host.querySelector('[aria-label="搜索知识库内容"]'), null);
    assert.match(host.textContent!, /新建创作会话/);
    assert.equal(calls.some((call) => /^(?:list|read|search):/.test(call)), false);
    await act(async () => button("移出连接").click()); assert.ok(calls.includes("remove"));
    assert.match(host.textContent!, /原库文件保持原样/); assert.equal(host.querySelectorAll(".knowledge-folder-list li").length, 0);
    assert.equal(field("开启只读连接").checked, false);
    knowledgeApi.status = async () => ({ configured: true, connection: saved[1]!, health: { ok: false, error: "知识库已移动" } });
    await act(async () => button("刷新连接状态").click()); assert.match(host.textContent!, /知识库已移动/); assert.equal(host.querySelector('[aria-label="知识库检索"]'), null);
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeApi, original); workbenchApi.pickProjectDirectory = originalPick; }
});

test('多知识库设置明确激活项，编辑与登记保留各库范围，撤销指定库', async () => {
  const originalStatus = knowledgeApi.status;
  const originalPick = workbenchApi.pickProjectDirectory;
  const a = { id: 'a', root: '/fixture/a', allowedDirectories: ['范围A'], enabled: true, readonly: true as const, health: { ok: true } };
  const b = { id: 'b', root: '/fixture/b', allowedDirectories: ['范围B'], enabled: true, readonly: true as const, health: { ok: true } };
  const data = { activeId: 'a' as string | null, libraries: [a, b] };
  const status = (): KnowledgeStatus => ({ configured: data.activeId !== null, connection: data.libraries.find(item => item.id === data.activeId) ?? null, health: { ok: true } });
  const calls: string[] = [];
  knowledgeApi.status = async () => status();
  const registryApi = {
    list: async () => ({ activeId: data.activeId, libraries: [...data.libraries] }),
    register: async (connection: KnowledgeConnection) => { calls.push(`register:${connection.root}:${connection.allowedDirectories.join(',')}`); return status(); },
    activate: async (id: string) => { calls.push(`activate:${id}`); data.activeId = id; return status(); },
    remove: async (id: string) => { calls.push(`remove:${id}`); data.libraries = data.libraries.filter(item => item.id !== id); if (data.activeId === id) data.activeId = null; return status(); }
  };
  const { window } = parseHTML('<html><body></body></html>');
  globalThis.window = window as typeof globalThis.window; globalThis.document = window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement; globalThis.HTMLInputElement = window.HTMLInputElement; globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
  globalThis.Event = window.Event; globalThis.MouseEvent = window.MouseEvent; globalThis.Node = window.Node; globalThis.React = React;
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true });
  const host = window.document.createElement('div'); window.document.body.append(host);
  const { createRoot } = await import('react-dom/client'); const root = createRoot(host);
  const row = (name: string) => [...host.querySelectorAll('[aria-label="已登记知识库"] li')].find(item => item.textContent?.includes(name))!;
  const buttonIn = (entry: Element, name: string) => [...entry.querySelectorAll('button')].find(item => item.textContent === name)!;
  try {
    await act(async () => root.render(React.createElement(KnowledgeLibraryPanel, { registryApi })));
    assert.match(row('/fixture/a').textContent!, /当前激活/); assert.match(row('/fixture/b').textContent!, /未激活/); assert.equal(calls.length, 0);
    await act(async () => buttonIn(row('/fixture/b'), '编辑读取范围').click());
    assert.equal((host.querySelector('[aria-label="知识库根目录"]') as HTMLInputElement).value, '/fixture/b');
    assert.match(host.querySelector('.knowledge-folder-list')!.textContent!, /范围B/); assert.doesNotMatch(host.querySelector('.knowledge-folder-list')!.textContent!, /范围A/);
    await act(async () => host.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
    assert.equal(calls.join('|'), 'register:/fixture/b:范围B');
    await act(async () => buttonIn(row('/fixture/b'), '设为当前知识库').click());
    assert.match(row('/fixture/b').textContent!, /当前激活/); assert.ok(calls.includes('activate:b'));
    await act(async () => buttonIn(row('/fixture/a'), '撤销此库连接').click());
    assert.ok(calls.includes('remove:a')); assert.equal(host.querySelectorAll('[aria-label="已登记知识库"] li').length, 1);
    assert.match(host.textContent!, /原库文件保持原样/);
  } finally { await act(async () => root.unmount()); knowledgeApi.status = originalStatus; workbenchApi.pickProjectDirectory = originalPick; }
});
