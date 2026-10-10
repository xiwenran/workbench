import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { conversationApi } from "../lib/conversation-api.js";
import { nativeActions, nativeParams } from "@core/conversation-native-actions.js";
import { ConversationNativePanel } from "./ConversationNativePanel.js";
import { ConversationVoice } from "./ConversationVoice.js";
import { ConversationApproval } from "./ConversationApproval.js";

async function mount() {
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { value: new URL("http://127.0.0.1:48231/"), configurable: true });
  const values = { window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement, Event: window.Event, React, IS_REACT_ACT_ENVIRONMENT: true };
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  return { window, host, root, async close() {
    await act(async () => root.unmount());
    for (const [key, descriptor] of Object.entries(saved)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  } };
}

test("管理列表真实游标能读第二页，切换操作不会沿用旧字段", async () => {
  const original = { ...conversationApi }, view = await mount();
  const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
  conversationApi.nativeCapabilities = async () => ({ actions: nativeActions });
  conversationApi.native = async (_thread, id, input = {}) => {
    nativeParams(nativeActions.find((entry) => entry.id === id)!, input, "thread");
    calls.push({ action: id, input });
    return id === "sections" ? { data: [{ id: input.cursor ? "second" : "first", name: input.cursor ? "第二页" : "第一页" }], nextCursor: input.cursor ? null : "next" } : {};
  };
  const select = async (id: string) => act(async () => {
    const node = view.host.querySelector("select")!;
    Object.defineProperty(node, "value", { value: id, configurable: true }); node.dispatchEvent(new view.window.Event("change", { bubbles: true }));
  });
  const click = async (label: string) => act(async () => {
    const node = [...view.host.querySelectorAll("button")].find((entry) => entry.textContent === label); assert.ok(node, label); node.click();
  });
  try {
    await act(async () => view.root.render(<ConversationNativePanel threadId="thread" onClose={() => {}} onThread={() => {}} onRefresh={() => {}} onReview={async () => {}} />));
    await select("sections"); await click("查看分区"); await click("读取下一页");
    assert.equal(calls.at(-1)?.input.cursor, "next"); assert.match(view.host.textContent!, /第二页/);
    await click("选用此项"); await select("section-delete");
    assert.equal(view.host.querySelector("input")?.value, "", "删除操作必须重新明确所选对象");
  } finally { Object.assign(conversationApi, original); await view.close(); }
});

test("语音切换会话会释放设备、停止原线程并恢复新线程入口", async () => {
  const original = { ...conversationApi }, view = await mount();
  const previousPeer = Object.getOwnPropertyDescriptor(globalThis, "RTCPeerConnection");
  let stoppedTracks = 0, closedPeers = 0;
  const calls: Array<{ id: string; action: string }> = [];
  class Peer {
    addTrack() {} createDataChannel() {} async createOffer() { return { sdp: "fixture" }; }
    async setLocalDescription() {} close() { closedPeers++; }
  }
  Object.defineProperty(globalThis, "RTCPeerConnection", { value: Peer, configurable: true });
  Object.defineProperty(globalThis, "navigator", { value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() { stoppedTracks++; } }] }) } }, configurable: true });
  conversationApi.events = () => () => {};
  conversationApi.realtime = async (id, action) => { calls.push({ id, action }); return {}; };
  try {
    await act(async () => view.root.render(<ConversationVoice threadId="first" disabled={false} />));
    await act(async () => view.host.querySelector("button")!.click());
    assert.match(view.host.textContent!, /取消语音连接/);
    await act(async () => view.root.render(<ConversationVoice threadId="second" disabled={false} />));
    assert.equal(stoppedTracks, 1); assert.equal(closedPeers, 1);
    assert.deepEqual(calls, [{ id: "first", action: "start" }, { id: "first", action: "stop" }]);
    assert.match(view.host.textContent!, /🎙 语音/);
    await act(async () => view.host.querySelector("button")!.click());
    assert.deepEqual(calls.at(-1), { id: "second", action: "start" });
  } finally {
    await view.close(); Object.assign(conversationApi, original);
    if (previousPeer) Object.defineProperty(globalThis, "RTCPeerConnection", previousPeer); else Reflect.deleteProperty(globalThis, "RTCPeerConnection");
  }
});

test("新旧原生审批按钮都使用对应协议的批准和拒绝值", async () => {
  const view = await mount();
  try {
    for (const method of ["execCommandApproval", "applyPatchApproval", "item/commandExecution/requestApproval", "item/fileChange/requestApproval"]) {
      const replies: unknown[] = [], legacy = method === "execCommandApproval" || method === "applyPatchApproval";
      await act(async () => view.root.render(<ConversationApproval key={method} approval={{ requestId: method, connectionNonce: "fixture", method, params: {} }} onRespond={async (value) => { replies.push(value); }} />));
      for (const label of ["批准本次", "拒绝"]) await act(async () => [...view.host.querySelectorAll("button")].find((node) => node.textContent === label)!.click());
      assert.deepEqual(replies, [{ decision: legacy ? "approved" : "accept" }, { decision: legacy ? "abort" : "decline" }]);
    }
  } finally { await view.close(); }
});
