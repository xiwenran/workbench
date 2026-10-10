import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { conversationApi } from "../lib/conversation-api.js";
import { nativeActions, nativeParams } from "@core/conversation-native-actions.js";
import { ConversationNativePanel } from "./ConversationNativePanel.js";
import { ConversationVoice } from "./ConversationVoice.js";
import { ConversationApproval } from "./ConversationApproval.js";
import { ConversationVisualInput } from "./ConversationVisualInput.js";

async function mount() {
  const { window } = parseHTML("<html><body></body></html>");
  window.document.oninput = null;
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

test("官方插件搜索结果保留远端来源，查看说明和准备安装不自动执行安装", async () => {
  const original = { ...conversationApi }, view = await mount();
  const plugin = { id: "creative-production@openai-curated-remote", remotePluginId: "Plugin_fixture_creative", name: "creative-production", installed: false, source: { type: "remote" } };
  const local = { id: "local-creative@local-source", name: "local-creative", installed: true, source: { type: "local", path: "/fixture/local-creative" } };
  const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
  const prompts: string[] = []; let allow = false;
  const searchAction = { id: "plugins-search", group: "插件", label: "搜索官方插件", method: "plugin/search", fields: [{ key: "searchTerm", label: "插件关键词", required: true }] };
  conversationApi.nativeCapabilities = async () => ({ actions: [...nativeActions.filter((entry) => entry.id !== "plugins-search"), searchAction] });
  conversationApi.native = async (_id, action, input = {}) => {
    calls.push({ action, input });
    return action === "plugins-search" ? { data: [{ marketplaceName: "openai-curated-remote", marketplacePath: null, plugin }], nextCursor: null }
      : action === "plugins" ? { marketplaces: [{ name: "local-source", path: "/fixture/marketplace.json", plugins: [local] }] }
      : action === "plugin-read" ? { plugin: { marketplaceName: input.marketplacePath ? "local-source" : "openai-curated-remote", marketplacePath: input.marketplacePath ?? null, summary: input.marketplacePath ? local : plugin } } : {};
  };
  view.window.confirm = (message) => { prompts.push(message); return allow; };
  const click = async (label: string) => act(async () => {
    const button = [...view.host.querySelectorAll("button")].find((node) => node.textContent === label); assert.ok(button, label); button.click();
  });
  try {
    await act(async () => view.root.render(<ConversationNativePanel threadId="thread" initialAction="plugins-search" onClose={() => {}} onThread={() => {}} onRefresh={() => {}} onReview={async () => {}} />));
    await act(async () => {
      const input = view.host.querySelector('input[aria-label="插件关键词"]'); assert.ok(input);
      Object.defineProperty(input, "value", { value: "creative-production", configurable: true });
      input.dispatchEvent(new view.window.Event("input", { bubbles: true }));
    });
    await click("搜索官方插件");
    assert.equal(calls[0].input.searchTerm, "creative-production");
    await click("查看插件说明");
    assert.equal(calls.length, 1);
    await click("查看插件说明");
    assert.deepEqual(calls[1], { action: "plugin-read", input: { pluginName: "Plugin_fixture_creative", remoteMarketplaceName: "openai-curated-remote" } });
    await click("准备安装此插件");
    assert.equal(calls.length, 2);
    await click("安装所选插件");
    assert.equal(calls.length, 2);
    assert.match(prompts[0], /当前账户.*其他客户端/);
    allow = true; await click("安装所选插件");
    assert.deepEqual(calls[2], { action: "plugin-install", input: { confirmed: true, pluginName: "Plugin_fixture_creative", remoteMarketplaceName: "openai-curated-remote" } });
    await act(async () => {
      const select = view.host.querySelector("select")!;
      Object.defineProperty(select, "value", { value: "plugins", configurable: true }); select.dispatchEvent(new view.window.Event("change", { bubbles: true }));
    });
    await click("查看本地插件目录"); await click("查看插件说明"); await click("查看插件说明");
    assert.deepEqual(calls.at(-1), { action: "plugin-read", input: { pluginName: "local-creative", marketplacePath: "/fixture/marketplace.json" } });
  } finally { Object.assign(conversationApi, original); await view.close(); }
});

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

test("窗口快照需明确读取并预览，关闭中的保存不自动附加", async () => {
  const view = await mount();
  Object.defineProperty(view.window, "top", { value: view.window, configurable: true });
  const previous = Object.getOwnPropertyDescriptor(view.window, "tuyanDesktop");
  let enumerated = 0, captured = 0, closed = 0, attached = 0;
  let finish: (() => void) | undefined;
  const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6AAAAAElFTkSuQmCC";
  Object.defineProperty(view.window, "tuyanDesktop", { configurable: true, value: {
    listSnapshotWindows: async () => { enumerated++; return [{ token: "fixture-ticket", name: "合成窗口" }]; },
    captureSnapshotWindow: async (token: string) => { assert.equal(token, "fixture-ticket"); captured++; return image; },
    cancelSnapshotSelection: async () => { closed++; }
  } });
  const click = async (label: string) => act(async () => { const node = [...view.host.querySelectorAll("button")].find((entry) => entry.textContent === label); assert.ok(node, label); node.click(); });
  try {
    await act(async () => view.root.render(<ConversationVisualInput kind="snapshot" onClose={() => {}} onAttach={async (_data, _kind, active) => { await new Promise<void>((resolve) => { finish = resolve; }); if (active()) attached++; return active(); }} />));
    assert.equal(enumerated, 0); assert.equal(captured, 0);
    await click("选择应用窗口");
    await act(async () => { const node = view.host.querySelector("select")!; Object.defineProperty(node, "value", { value: "fixture-ticket", configurable: true }); node.dispatchEvent(new view.window.Event("change", { bubbles: true })); });
    await click("读取一次快照"); assert.equal(captured, 1); assert.equal(view.host.querySelector("img")?.getAttribute("src"), image);
    await click("保存并附加");
    await act(async () => view.root.unmount()); assert.equal(closed, 1);
    await act(async () => finish!()); assert.equal(attached, 0);
  } finally {
    if (previous) Object.defineProperty(view.window, "tuyanDesktop", previous); else Reflect.deleteProperty(view.window, "tuyanDesktop");
    await view.close();
  }
});
