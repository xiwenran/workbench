import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { conversationApi } from "../lib/conversation-api.js";
import { ArchivedConversationsPanel } from "./ArchivedConversationsPanel.js";

test("设置归档面板按需读取、使用原生分页，恢复后打开原会话及目录", async () => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { value: new URL("http://127.0.0.1:48231/") });
  const globals = { window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement, Event: window.Event, React, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.fromEntries(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const api = { ...conversationApi };
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const requests: Array<string | undefined> = [], opened: string[][] = [], restored: string[] = [];
  conversationApi.list = async (_cwd, cursor, _scan, filter) => {
    assert.equal(filter?.archived, true); requests.push(cursor);
    return { threads: [{ id: cursor ? "b" : "a", cwd: "/work", preview: cursor ? "归档二" : "归档一" }], nextCursor: cursor ? null : "page2" };
  };
  conversationApi.native = async (id, action) => { assert.equal(action, "restore"); restored.push(id); return { thread: { id, cwd: "/work" } }; };
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const click = async (label: string) => act(async () => { const button = [...window.document.querySelectorAll("button")].find((node) => node.textContent === label); assert.ok(button); button.click(); });
  try {
    await act(async () => root.render(<ArchivedConversationsPanel onOpen={(id, cwd) => opened.push([id, cwd])} />));
    assert.equal(requests.length, 0, "设置初始化不自动加载归档历史");
    await click("查看归档记录"); assert.deepEqual(requests, [undefined]);
    await click("读取更多归档会话"); assert.deepEqual(requests, [undefined, "page2"]);
    assert.match(window.document.body.textContent!, /归档一/); assert.match(window.document.body.textContent!, /归档二/);
    await act(async () => window.document.querySelector<HTMLButtonElement>('[aria-label="关闭弹窗"]')!.click());
    assert.equal(window.document.querySelector('[role="dialog"]'), null);
    await click("查看归档记录");
    await click("恢复并打开"); assert.deepEqual(restored, ["a"]); assert.deepEqual(opened, [["a", "/work"]]);
  } finally {
    await act(async () => root.unmount()); Object.assign(conversationApi, api);
    for (const [key, descriptor] of Object.entries(previous)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  }
});

test("归档面板：多选后先列出标题二次确认，只永久删除所选，失败项保留", async () => {
  const { window } = parseHTML("<html><body></body></html>");
  const globals = { window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement, Event: window.Event, React, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.fromEntries(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const api = { ...conversationApi };
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const deleted: string[] = [];
  conversationApi.list = async () => ({ threads: [{ id: "a", cwd: "/w", preview: "归档甲" }, { id: "b", cwd: "/w", preview: "归档乙" }, { id: "c", cwd: "/w", preview: "归档丙" }], nextCursor: null });
  conversationApi.native = async (id, action) => { assert.equal(action, "delete"); if (id === "c") throw new Error("失败"); deleted.push(id); return {}; };
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const click = async (label: string) => act(async () => { const button = [...window.document.querySelectorAll("button")].find((node) => node.textContent?.startsWith(label)); assert.ok(button, label); button.click(); });
  try {
    await act(async () => root.render(<ArchivedConversationsPanel onOpen={() => undefined} />));
    await click("查看归档记录");
    assert.equal(window.document.querySelector<HTMLButtonElement>(".sc__danger")!.disabled, true, "未选择时不能删除");
    const boxes = [...window.document.querySelectorAll<HTMLInputElement>('article input[type="checkbox"]')];
    await act(async () => boxes[0]!.click()); await act(async () => boxes[2]!.click());
    await click("彻底删除所选");
    assert.match(window.document.body.textContent!, /永久删除下面 2 条/); assert.match(window.document.body.textContent!, /不会进入废纸篓/);
    assert.deepEqual(deleted, [], "确认前不删除任何记录");
    await click("永久删除 2 条");
    assert.deepEqual(deleted, ["a"], "只删所选且成功的");
    assert.doesNotMatch(window.document.body.textContent!, /归档甲/); assert.match(window.document.body.textContent!, /归档乙/); assert.match(window.document.body.textContent!, /归档丙/);
    assert.match(window.document.body.textContent!, /1 条删除失败/);
  } finally {
    await act(async () => root.unmount()); Object.assign(conversationApi, api);
    for (const [key, descriptor] of Object.entries(previous)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  }
});
