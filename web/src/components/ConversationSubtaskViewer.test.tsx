import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { conversationApi } from "../lib/conversation-api.js";
import { ConversationSubtaskViewer } from "./ConversationSubtaskViewer.js";
import type { ConversationPageResult } from "@core/conversation-types.js";

test("子任务拖动和键盘宽度有边界，卸载释放捕获且保持只读", async () => {
  const original = { ...conversationApi };
  conversationApi.readPage = async () => ({ thread: { id: "child", parentThreadId: "parent" }, turns: [], nextCursor: null, eventCursor: 0, eventEpoch: "test", historyMode: "native" });
  conversationApi.events = () => () => {};
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, Event: window.Event, IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const widths: number[] = []; let captured = false; let released = 0;
  try {
    await act(async () => root.render(<ConversationSubtaskViewer childId="child" parentId="parent" width={400} maxWidth={600} onResize={value => widths.push(value)} onClose={() => {}} />));
    const handle = host.querySelector('[role="separator"]') as HTMLElement;
    assert.ok(handle); assert.equal(handle.getAttribute("aria-valuenow"), "400");
    Object.assign(handle, { setPointerCapture: () => { captured = true; }, hasPointerCapture: () => captured, releasePointerCapture: () => { captured = false; released++; } });
    const dispatch = async (type: string, fields: Record<string, unknown>) => act(async () => { const event = new window.Event(type, { bubbles: true, cancelable: true }); for (const [key, value] of Object.entries(fields)) Object.defineProperty(event, key, { value }); handle.dispatchEvent(event); });
    await dispatch("keydown", { key: "ArrowLeft" }); await dispatch("keydown", { key: "Home" }); await dispatch("keydown", { key: "End" });
    assert.deepEqual(widths, [420, 320, 600]);
    await dispatch("pointerdown", { button: 0, pointerId: 1, clientX: 500 }); assert.equal(captured, true);
    await dispatch("pointermove", { pointerId: 1, clientX: -500 }); await dispatch("pointermove", { pointerId: 1, clientX: 1500 });
    assert.deepEqual(widths.slice(-2), [600, 320]);
    assert.equal(host.querySelector("textarea,input,select"), null);
    await act(async () => root.unmount()); assert.equal(released, 1);
  } finally { Object.assign(conversationApi, original); }
});

test("子任务按需页只读、归属拒绝、分页刷新重试和切换迟到隔离", async () => {
  const original = { ...conversationApi };
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, Event: window.Event, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const calls: Array<{ id: string; cursor?: string }> = [];
  const events: Array<{ id: string; receive: Parameters<typeof conversationApi.events>[1]; closed: boolean }> = [];
  conversationApi.events = (id, receive) => { const entry = { id, receive, closed: false }; events.push(entry); return () => { entry.closed = true; }; };
  let fail = false; let invalid = ""; let late: ((value: ConversationPageResult) => void) | undefined;
  const page = (id: string, older = false): ConversationPageResult => ({ thread: { id, parentThreadId: "parent", cwd: "/other-cwd" }, turns: [{ id: older ? "older" : "new", status: "completed", items: [
    { id: "message", type: "agentMessage", text: older ? "更早正文" : `正文 ${id} [文件](file:///private/test) [网页](https://example.invalid)`, path: "/other/result.md", truncated: !older },
    { id: "image", type: "imageView", mediaUrl: `/api/conversations/${id}/media/native` },
    { id: "foreign", type: "imageView", mediaUrl: "/api/conversations/foreign/media/native" }
  ] }], nextCursor: older ? null : "older-cursor", eventCursor: 0, eventEpoch: "fixture", historyMode: "native" });
  conversationApi.readPage = async (id, options = {}) => {
    calls.push({ id, cursor: options.cursor });
    if (id === "slow") return new Promise((resolve) => { late = resolve; });
    if (fail) { fail = false; throw new Error("合成读取失败"); }
    const result = page(id, Boolean(options.cursor));
    if (invalid === "id") result.thread.id = "other";
    if (invalid === "missing") delete result.thread.parentThreadId;
    if (invalid === "conflict") result.thread.source = { subAgent: { thread_spawn: { parent_thread_id: "other" } } };
    return result;
  };
  conversationApi.readItemDetail = async (id) => ({ text: JSON.stringify({ id: "message", type: "agentMessage", text: `完整正文 ${id}` }), nextOffset: null, detailMode: "fullThreadRead" });
  const opened: string[] = [];
  const render = async (id: string, parentCwd = "/other-cwd") => { await act(async () => root.render(<ConversationSubtaskViewer key={`${id}:${parentCwd}`} childId={id} parentId="parent" parentCwd={parentCwd} onOpen={(value) => opened.push(value)} onClose={() => {}} />)); };
  const click = async (label: string) => { const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent === label); assert.ok(button, label); await act(async () => button.click()); };
  try {
    assert.equal(calls.length, 0);
    await render("child");
    assert.equal(calls.length, 1);
    assert.match(host.textContent!, /只读 · 截至本次读取/);
    assert.match(host.textContent!, /实时更新已连接/);
    await click("打开此会话"); assert.deepEqual(opened, ["child"]);
    const live = events.at(-1)!;
    await act(async () => live.receive({ method: "item/agentMessage/delta", params: { threadId: "child", turnId: "live-turn", itemId: "live-message", delta: "实时回复" }, eventId: "fixture:1", sequence: 1, epoch: "fixture" }));
    assert.match(host.textContent!, /实时回复/);
    await act(async () => live.receive({ method: "item/agentMessage/delta", params: { threadId: "foreign", turnId: "live-turn", itemId: "foreign", delta: "外部回复" }, eventId: "fixture:2", sequence: 2, epoch: "fixture" }));
    assert.doesNotMatch(host.textContent!, /外部回复/);
    const beforeTerminal = calls.length;
    await act(async () => live.receive({ method: "turn/completed", params: { threadId: "child", turn: { id: "live-turn", status: "completed" } } }));
    assert.equal(calls.length, beforeTerminal + 1); assert.equal(live.closed, true);
    const beforeGap = calls.length;
    await act(async () => events.at(-1)!.receive({ method: "history/gap", params: { threadId: "child" } }));
    assert.equal(calls.length, beforeGap + 1);
    await render("child", "/different-cwd");
    assert.ok(![...host.querySelectorAll("button")].some((node) => node.textContent === "打开此会话"));
    await render("child");
    assert.equal(host.querySelector("a"), null);
    assert.equal(host.querySelector("input,textarea,select"), null);
    assert.equal(host.querySelector(".conversation__artifact"), null);
    await click("读取完整详情");
    assert.match(host.textContent!, /完整正文 child/);
    assert.doesNotMatch(host.textContent!, /保存这段文字/);
    for (const toggle of [...host.querySelectorAll<HTMLButtonElement>(".conversation__timeline-toggle")]) await act(async () => toggle.click());
    assert.deepEqual([...host.querySelectorAll("img")].map((node) => node.getAttribute("src")), ["/api/conversations/child/media/native"]);
    fail = true; await click("读取更早记录"); assert.match(host.textContent!, /合成读取失败/);
    await click("重试"); assert.equal(calls.at(-1)?.cursor, "older-cursor"); assert.match(host.textContent!, /更早正文/);
    fail = true; await click("刷新子任务"); await click("重试"); assert.equal(calls.at(-1)?.cursor, undefined);
    for (const kind of ["id", "missing", "conflict"]) {
      invalid = kind; await click("刷新子任务"); assert.match(host.textContent!, /归属待核实/); assert.doesNotMatch(host.textContent!, /正文 child/);
    }
    invalid = ""; await render("slow"); await render("next");
    await act(async () => late!(page("slow"))); assert.match(host.textContent!, /正文 next/); assert.doesNotMatch(host.textContent!, /正文 slow/);
    await render("slow"); const pending = late!;
    await act(async () => root.unmount()); await act(async () => pending(page("slow"))); assert.equal(host.textContent, "");
    assert.ok(events.every((entry) => entry.closed));
  } finally { Object.assign(conversationApi, original); }
});
