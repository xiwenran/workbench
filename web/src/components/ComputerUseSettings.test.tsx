import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import type { ComputerUseStatus } from "../../../packages/core/src/computer-use-types.js";
import { ComputerUseSettings } from "./ComputerUseSettings.js";

const off: ComputerUseStatus = { available: true, enabled: false, state: "off", accessibility: "granted", screenCapture: "granted" };
type Bridge = Partial<NonNullable<Window["tuyanDesktop"]>>;
async function mount(bridge?: Bridge) {
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(window, "location", { value: new URL("http://127.0.0.1:49231"), configurable: true });
  Object.defineProperty(window, "top", { value: window, configurable: true });
  Object.assign(window, { tuyanDesktop: bridge });
  const host = document.createElement("div"); document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  await act(async () => root.render(<ComputerUseSettings />));
  return { host, button: (text: string) => {
    const button = [...host.querySelectorAll("button")].find(item => item.textContent === text);
    assert.ok(button, `缺少按钮：${text}`); return button;
  }, close: () => act(async () => root.unmount()) };
}

test("首次只读，刷新及暂停恢复后读取宿主真实状态", async () => {
  let current: ComputerUseStatus = { ...off, enabled: true, state: "ready" }, reads = 0; const changes: boolean[] = [];
  const view = await mount({ computerUseStatus: async () => { reads++; return current; }, setComputerUseEnabled: async enabled => { changes.push(enabled); current = { ...off, enabled, state: enabled ? "ready" : "off" }; return current; } });
  try {
    assert.equal(reads, 1); assert.deepEqual(changes, []);
    assert.match(view.host.textContent!, /已接入，会话可按需调用/);
    assert.match(view.host.textContent!, /重启工作台后恢复默认准备/);
    await act(async () => view.button("刷新状态").click()); assert.equal(reads, 2);
    await act(async () => view.button("暂停电脑操作").click());
    assert.match(view.host.textContent!, /已暂停/); assert.equal(reads, 3);
    await act(async () => view.button("恢复电脑操作").click());
    assert.match(view.host.textContent!, /已接入，会话可按需调用/); assert.equal(reads, 4); assert.deepEqual(changes, [false, true]);
  } finally { await view.close(); }
});

test("恢复结果仍为暂停时不假报已接入", async () => {
  let changes = 0;
  const view = await mount({ computerUseStatus: async () => off, setComputerUseEnabled: async () => { changes++; return off; } });
  try {
    await act(async () => view.button("恢复电脑操作").click());
    assert.equal(changes, 1); assert.match(view.host.textContent!, /已暂停/);
  } finally { await view.close(); }
});

test("缺权限提供对应入口，跳转后刷新状态", async () => {
  let reads = 0; const opened: string[] = [];
  const view = await mount({ computerUseStatus: async () => { reads++; return { ...off, enabled: true, state: "permission_required", accessibility: "required", screenCapture: "required" }; }, setComputerUseEnabled: async () => off, openComputerUsePermissions: async kind => { opened.push(kind); } });
  try {
    assert.match(view.host.textContent!, /需要系统权限后才能操作应用/);
    await act(async () => view.button("设置辅助功能权限").click());
    await act(async () => view.button("设置屏幕读取权限").click());
    assert.deepEqual(opened, ["accessibility", "screen"]); assert.equal(reads, 3);
  } finally { await view.close(); }
});

test("网页与缺资源明确区分，均不提供恢复按钮", async () => {
  let view = await mount();
  try { assert.match(view.host.textContent!, /仅桌面版可用/); assert.equal(view.host.querySelectorAll("button").length, 0); }
  finally { await view.close(); }
  view = await mount({ computerUseStatus: async () => ({ ...off, available: false, state: "unavailable" }), setComputerUseEnabled: async () => off });
  try { assert.match(view.host.textContent!, /本安装包不含电脑操作组件/); assert.equal(view.host.querySelectorAll("button").length, 1); }
  finally { await view.close(); }
});

test("异步操作期间阻止重复点击，失败可见且可重试", async () => {
  let changes = 0;
  let rejectChange!: (error: Error) => void;
  const view = await mount({ computerUseStatus: async () => off, setComputerUseEnabled: () => { changes++; return new Promise((_, reject) => { rejectChange = reject; }); } });
  try {
    const button = view.button("恢复电脑操作");
    await act(async () => { button.click(); button.click(); });
    assert.equal(changes, 1); assert.equal(button.disabled, true); assert.equal(view.button("刷新状态").disabled, true);
    await act(async () => rejectChange(new Error("private internal detail")));
    assert.match(view.host.querySelector('[role="alert"]')!.textContent!, /状态未能确认/);
    assert.doesNotMatch(view.host.textContent!, /private internal detail/);
    await act(async () => view.button("刷新状态").click()); assert.match(view.host.textContent!, /已暂停/);
  } finally { await view.close(); }
});

test("初次状态查询失败时提供刷新入口", async () => {
  const view = await mount({ computerUseStatus: async () => { throw new Error("read failed"); }, setComputerUseEnabled: async () => off });
  try { assert.match(view.host.textContent!, /状态待确认/); assert.ok(view.host.querySelector('[role="alert"]')); assert.equal(view.button("刷新状态").disabled, false); }
  finally { await view.close(); }
});

test("恢复异常后重新读取，保留宿主实际状态及暂停入口，展示宿主失败原因", async () => {
  let reads = 0;
  const view = await mount({
    computerUseStatus: async () => ++reads === 1 ? off : { ...off, enabled: true, state: "error", error: "电脑操作组件连接失败，请恢复电脑操作。" },
    setComputerUseEnabled: async () => { throw new Error("enable failed"); },
  });
  try {
    await act(async () => view.button("恢复电脑操作").click());
    assert.equal(reads, 2);
    assert.equal(view.button("暂停电脑操作").disabled, false);
    assert.match(view.host.textContent!, /电脑操作组件连接失败，请恢复电脑操作/);
  } finally { await view.close(); }
});
