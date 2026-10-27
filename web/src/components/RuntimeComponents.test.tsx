import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import type { RuntimeComponentsSnapshot } from "../../../packages/core/src/runtime-component-types.js";
import { workbenchApi } from "../lib/workbench-api.js";
import { RuntimeComponentsCard, RuntimeComponentsProvider } from "./RuntimeComponents.js";

const base: RuntimeComponentsSnapshot = { mode: "light", components: [{ id: "codex", label: "AI 会话", supported: true, state: "not_prepared", message: "首次使用时准备" }] };
async function mount(initial = base, native = true) {
  const original = { get: workbenchApi.runtimeComponents, prepare: workbenchApi.prepareRuntimeComponent };
  let snapshot = structuredClone(initial);
  let listener: ((next: RuntimeComponentsSnapshot) => void) | undefined;
  let reads = 0;
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(window, "location", { value: new URL("http://127.0.0.1:49231"), configurable: true });
  Object.defineProperty(window, "top", { value: window, configurable: true });
  Object.assign(window, { tuyanDesktop: native ? { onRuntimeComponentsChanged: (fn: typeof listener) => { listener = fn; return () => { listener = undefined; }; } } : undefined });
  workbenchApi.runtimeComponents = async () => { reads++; return snapshot; };
  const host = document.createElement("div"); document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  await act(async () => root.render(<RuntimeComponentsProvider><input aria-label="未保存草稿" defaultValue="未保存的工作台名称" /><RuntimeComponentsCard /></RuntimeComponentsProvider>));
  return { host, reads: () => reads, emit: async (next: RuntimeComponentsSnapshot) => { snapshot = next; await act(async () => listener?.(next)); },
    click: async (text: string) => act(async () => { const button = [...document.querySelectorAll("button")].find((node) => node.textContent === text); assert.ok(button, text); button.click(); }),
    close: async () => { await act(async () => root.unmount()); workbenchApi.runtimeComponents = original.get; workbenchApi.prepareRuntimeComponent = original.prepare; } };
}

test("真实进度、核验和失败状态更新，关闭及刷新不重开同一任务，草稿保留", async () => {
  const view = await mount();
  try {
    const running: RuntimeComponentsSnapshot = { ...base, components: [{ ...base.components[0]!, state: "downloading", operationId: "one", message: "正在下载", downloadedBytes: 1024, totalBytes: 2048 }] };
    await view.emit(running);
    assert.ok(document.querySelector('[role="dialog"]'));
    assert.equal(document.querySelector("progress")!.getAttribute("value"), "1024");
    assert.match(document.body.textContent!, /1.0 KB \/ 2.0 KB/);
    await view.click("关闭提示");
    await view.emit({ ...running, components: [{ ...running.components[0]!, state: "verifying", message: "正在核验文件" }] });
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.match(view.host.textContent!, /正在核验文件/);
    await view.click("刷新组件状态");
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.equal(view.host.querySelector("input")!.value, "未保存的工作台名称");
    await view.emit({ ...running, components: [{ ...running.components[0]!, state: "configuring", message: "正在配置组件" }] });
    assert.match(view.host.textContent!, /正在配置组件/);
    await view.emit({ ...running, components: [{ ...running.components[0]!, state: "failed", message: "准备失败", error: { code: "HASH", message: "文件校验失败", retryable: true } }] });
    assert.match(view.host.textContent!, /文件校验失败/);
    assert.ok([...view.host.querySelectorAll("button")].some((item) => item.textContent === "重试准备"));
    await view.emit({ ...running, components: [{ ...running.components[0]!, operationId: "two" }] });
    assert.ok(document.querySelector('[role="dialog"]'));
    assert.equal(view.reads(), 2);
  } finally { await view.close(); }
});

test("复用缓存时的重复核验不弹窗，核验后下载或失败仍明确提示", async () => {
  const view = await mount({ ...base, components: [{ ...base.components[0]!, state: "ready", message: "组件已准备" }] });
  const next = (state: "verifying" | "ready" | "downloading" | "failed", operationId: string): RuntimeComponentsSnapshot => ({ ...base, components: [{ ...base.components[0]!, state, operationId, message: state }] });
  try {
    for (const id of ["cached-one", "cached-two"]) {
      await view.emit(next("verifying", id)); await view.emit(next("ready", id));
      assert.equal(document.querySelector('[role="dialog"]'), null);
    }
    await view.emit(next("verifying", "download")); await view.emit(next("downloading", "download"));
    assert.ok(document.querySelector('[role="dialog"]')); await view.click("关闭提示");
    await view.emit(next("verifying", "broken")); await view.emit(next("failed", "broken"));
    assert.ok(document.querySelector('[role="dialog"]'));
  } finally { await view.close(); }
});

test("准备按钮双击只提交一次，返回真实状态；旧任务重进不弹窗", async () => {
  const view = await mount();
  try {
    let calls = 0;
    let finish!: (value: RuntimeComponentsSnapshot["components"][number]) => void;
    workbenchApi.prepareRuntimeComponent = () => { calls++; return new Promise((resolve) => { finish = resolve; }); };
    const button = [...view.host.querySelectorAll("button")].find((item) => item.textContent === "准备组件")!;
    await act(async () => { button.click(); button.click(); });
    assert.equal(calls, 1);
    await act(async () => finish({ ...base.components[0]!, state: "ready", message: "组件已准备", operationId: "ready" }));
    // GET 是权威重取：服务仍返回未准备时，不能把 POST 的 ready 当作持久化成功。
    assert.match(view.host.textContent!, /首次使用时准备/);
  } finally { await view.close(); }
  const old = await mount({ ...base, components: [{ ...base.components[0]!, state: "downloading", operationId: "old", message: "正在下载" }] });
  try { assert.equal(document.querySelector('[role="dialog"]'), null); }
  finally { await old.close(); }
});

test("完整包不展示下载卡；不支持与读取失败不伪装成功", async () => {
  let view = await mount({ mode: "full", components: [] });
  try { assert.equal(view.host.querySelector('[aria-label="功能组件"]'), null); }
  finally { await view.close(); }
  view = await mount({ ...base, components: [{ ...base.components[0]!, state: "unsupported", supported: false, message: "当前平台不支持" }] });
  try {
    assert.match(view.host.textContent!, /当前平台不支持/);
    assert.equal([...view.host.querySelectorAll("button")].some((item) => item.textContent === "准备组件"), false);
    workbenchApi.runtimeComponents = async () => { throw new Error("offline"); };
    await view.click("刷新组件状态");
    assert.match(view.host.textContent!, /组件状态未能读取/);
    assert.match(view.host.textContent!, /当前平台不支持/);
  } finally { await view.close(); }
});

test("原生事件先打开后关闭，晚到的准备响应不会重开同一提示", async () => {
  const view = await mount();
  try {
    let finish!: (value: RuntimeComponentsSnapshot["components"][number]) => void;
    workbenchApi.prepareRuntimeComponent = () => new Promise((resolve) => { finish = resolve; });
    await view.click("准备组件");
    const running: RuntimeComponentsSnapshot = { ...base, components: [{ ...base.components[0]!, state: "downloading", operationId: "native-first", message: "正在下载" }] };
    await view.emit(running);
    await view.click("关闭提示");
    await act(async () => finish(running.components[0]!));
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.match(view.host.textContent!, /正在下载/);
  } finally { await view.close(); }
});

test("没有原生事件时只在准备中轮询，终态停止；未知大小不伪造进度", async () => {
  const running: RuntimeComponentsSnapshot = { ...base, components: [{ ...base.components[0]!, state: "downloading", operationId: "web", message: "正在下载" }] };
  const view = await mount(running, false);
  try {
    assert.equal(view.host.querySelector("progress")!.hasAttribute("value"), false);
    assert.doesNotMatch(view.host.textContent!, /%/);
    await view.emit({ ...running, components: [{ ...running.components[0]!, state: "ready", message: "文件已准备" }] });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1600)); });
    assert.match(view.host.textContent!, /文件已准备/);
    const reads = view.reads();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1600)); });
    assert.equal(view.reads(), reads);
  } finally { await view.close(); }
});
