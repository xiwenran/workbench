import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import type { BrowserAutomationStatus } from "../../../packages/core/src/browser-automation-types.js";
import { BrowserAutomationSettings } from "./BrowserAutomationSettings.js";

const off: BrowserAutomationStatus = { available: true, enabled: false, state: "off", occupied: false, version: "0.0.84", message: "" };
type Request = { path: string; method: string; body?: Record<string, unknown> };
async function mount(handler: (request: Request) => BrowserAutomationStatus | Promise<BrowserAutomationStatus>) {
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  const oldFetch = globalThis.fetch;
  const requests: Request[] = [];
  globalThis.fetch = (async (url, init) => {
    const request = { path: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined };
    requests.push(request);
    return new Response(JSON.stringify(await handler(request)), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  const host = document.createElement("div"); document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  await act(async () => root.render(<BrowserAutomationSettings />));
  return { host, requests, button: (text: string) => {
    const value = [...host.querySelectorAll("button")].find(item => item.textContent === text);
    assert.ok(value, `缺少按钮：${text}`); return value;
  }, close: async () => { await act(async () => root.unmount()); globalThis.fetch = oldFetch; } };
}

test("首次只读，连接等待页面选择，刷新显示服务真实状态", async () => {
  let current = off;
  const view = await mount(request => {
    if (request.body?.action === "connect") current = { ...off, enabled: true, state: "waiting_page" };
    return current;
  });
  try {
    assert.equal(view.requests.length, 1); assert.equal(view.requests[0]!.method, "GET");
    await act(async () => view.button("连接浏览器").click());
    assert.match(view.host.textContent!, /已允许连接，等待在 Chrome 中选择页面/);
    assert.doesNotMatch(view.host.querySelector('[role="status"]')!.textContent!, /页面已连接/);
    current = { ...current, state: "connected" };
    await act(async () => view.button("刷新状态").click());
    assert.match(view.host.querySelector('[role="status"]')!.textContent!, /页面已连接/);
    assert.ok(view.host.querySelector('a[href^="https://chromewebstore.google.com/"]'));
    assert.match(view.host.textContent!, /会提供给 AI 处理/);
  } finally { await view.close(); }
});

test("暂停、恢复和断开采用真实结果，不假报连接", async () => {
  const actions: unknown[] = [];
  const view = await mount(request => {
    const action = request.body?.action;
    if (action) actions.push(action);
    if (action === "pause") return { ...off, enabled: true, state: "paused" };
    if (action === "resume") return { ...off, enabled: true, state: "waiting_page" };
    if (action === "disconnect") return off;
    return { ...off, enabled: true, state: "connected" };
  });
  try {
    await act(async () => view.button("暂停").click());
    assert.match(view.host.querySelector('[role="status"]')!.textContent!, /已暂停/);
    await act(async () => view.button("恢复").click());
    assert.match(view.host.querySelector('[role="status"]')!.textContent!, /等待在 Chrome/);
    await act(async () => view.button("断开").click());
    assert.match(view.host.querySelector('[role="status"]')!.textContent!, /未连接/);
    assert.deepEqual(actions, ["pause", "resume", "disconnect"]);
  } finally { await view.close(); }
});

test("配置保存真实值，刷新保留未保存的资料目录", async () => {
  let current = { ...off, profileDirectory: "Default" };
  const view = await mount(request => {
    if (request.method === "PUT") current = { ...current, ...request.body };
    return current;
  });
  try {
    const input = view.host.querySelector('input[aria-label="Chrome 个人资料目录"]')! as HTMLInputElement;
    await act(async () => {
      input.value = "Profile 1";
      const props = Object.keys(input).find(key => key.startsWith("__reactProps"))!;
      (input as unknown as Record<string, { onChange: (event: unknown) => void }>)[props]!.onChange({ target: { value: "Profile 1" } });
    });
    await act(async () => view.button("刷新状态").click());
    assert.equal(input.value, "Profile 1");
    await act(async () => view.button("保存个人资料").click());
    assert.deepEqual(view.requests.at(-1)!.body, { enabled: false, profileDirectory: "Profile 1" });
    assert.equal(view.button("保存个人资料").disabled, true);
    const toggle = view.host.querySelector('[role="switch"]')! as HTMLInputElement;
    await act(async () => {
      const props = Object.keys(toggle).find(key => key.startsWith("__reactProps"))!;
      (toggle as unknown as Record<string, { onChange: (event: unknown) => void }>)[props]!.onChange({ target: { checked: true } });
    });
    assert.deepEqual(view.requests.at(-1)!.body, { enabled: true, profileDirectory: "Profile 1" });
  } finally { await view.close(); }
});

test("不可用时只允许刷新；失败可见，在途点击不会重复提交", async () => {
  let view = await mount(() => ({ ...off, available: false, state: "unavailable" }));
  try {
    assert.equal(view.host.querySelectorAll("button").length, 2);
    assert.equal(view.button("保存个人资料").disabled, true);
    assert.equal((view.host.querySelector('[role="switch"]')! as HTMLInputElement).disabled, true);
  } finally { await view.close(); }
  let reject!: (error: Error) => void;
  view = await mount(request => request.method === "POST" ? new Promise((_, fail) => { reject = fail; }) : off);
  try {
    const button = view.button("连接浏览器");
    await act(async () => { button.click(); button.click(); });
    assert.equal(view.requests.filter(request => request.method === "POST").length, 1);
    assert.equal(view.button("刷新状态").disabled, true);
    await act(async () => reject(new Error("private detail")));
    assert.match(view.host.querySelector('[role="alert"]')!.textContent!, /状态未能确认/);
    assert.doesNotMatch(view.host.textContent!, /private detail/);
    assert.equal(view.button("连接浏览器").disabled, false);
  } finally { await view.close(); }
});

test("卸载后在途请求返回不写入已卸载页面", async () => {
  let resolve!: (value: BrowserAutomationStatus) => void;
  const view = await mount(() => new Promise(done => { resolve = done; }));
  await view.close();
  await act(async () => resolve({ ...off, enabled: true, state: "connected" }));
  assert.equal(view.host.textContent, "");
});
