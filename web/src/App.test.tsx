import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { SIDEBAR_MODULES } from "@core/sidebar-navigation.js";
import type { BootstrapState } from "./shared/contracts.js";
import { workbenchApi } from "./lib/workbench-api.js";
import { EMPTY_SETTINGS } from "./lib/presets.js";
import { socialResearchApi } from "./lib/social-research-api.js";
import { operationsFeedbackApi } from "./lib/operations-feedback-api.js";

function setupBrowserEnv() {
  const { window } = parseHTML("<html><body></body></html>");
  window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "localhost", port: "3722" } });
  Object.assign(globalThis, {
    window,
    document: window.document,
    React,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    Event: window.Event,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
    localStorage: { getItem: () => null, setItem() {} },
  });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  return window;
}

function mockRongjingWorkspace(context: test.TestContext) {
  context.mock.method(workbenchApi, "getRongjingWorkspace", async () => ({
    available: false,
    capabilities: {
      templates: false, createTemplate: false, editTemplate: false, deleteTemplate: false,
      autoDetect: false, templatePreview: false, imageBatch: false, batchComposite: false,
      collage: false, collageTemplates: false, office: false, pageVideo: false,
      pageVideoPreview: false, musicLibrary: false, backup: false, restore: false,
      cacheCleanup: false, clearData: false,
    } as any,
    templates: [],
    message: "合成夹具未连接图片服务",
  }));
  context.mock.method(workbenchApi, "getRongjingSettings", async () => ({
    ai: { baseUrl: "https://example.test/v1", model: "sample", apiKeyConfigured: false },
    cache: { autoCleanup: false, retentionDays: 30 },
    capabilities: { secretStorage: false, cacheCleanup: false, backup: false, restore: false, clearData: false, skillInstall: false },
  }));
}

test("业务空间集成：默认首页为笔记制作，侧栏仅展示 4 个纯业务主模块且运营数据读取固定来源", async context => {
  const cssHook = registerHooks({
    load(url, hookContext, nextLoad) {
      return url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : nextLoad(url, hookContext);
    },
  });
  setupBrowserEnv();
  const project = (id: string, path: string) => ({
    id, name: id, path, status: "active", primaryLanguage: "zh-CN",
    createdAt: "2026-10-28T00:00:00Z", updatedAt: "2026-10-28T00:00:00Z", lastOpenedAt: "2026-10-28T00:00:00Z",
  });
  const registered = project("registered", "/fixture/registered");
  const keys = ["research", "feedback", "video", "rongjing", "products", "mobile", "publishing", "knowledge", "creation"];
  const businessWorkspaces = Object.fromEntries(keys.map(key => [key, project(`business-${key}`, `/fixture/business/${key}`)]));
  const state = {
    managedCodex: false,
    settings: { ...EMPTY_SETTINGS, projectRoot: registered.path },
    projects: [registered],
    businessWorkspaces,
    groups: [],
    extensions: [],
    tasks: [],
    environment: { providers: { items: [] }, imageProviders: { items: [] } },
  } as unknown as BootstrapState;

  mockRongjingWorkspace(context);
  context.mock.method(workbenchApi, "bootstrap", async () => state);
  context.mock.method(workbenchApi, "listWorkspaceDirectories", async () => [{ cwd: "/fixture/unregistered", name: "普通目录", status: "available" as const }]);
  const feedbackReads: string[] = [];
  context.mock.method(operationsFeedbackApi, "view", async (id: string) => {
    feedbackReads.push(id);
    return { accounts: [], publications: [], summaries: [], snapshotCount: 0, collectionPlans: [] };
  });
  context.mock.method(socialResearchApi, "radarDashboard", async () => ({
    available: false, refreshing: false, scriptAvailable: false,
    schedule: { configured: false, label: "未配置" }, dashboard: null, runState: null, hotTopics: null,
  }));

  const { App } = await import("./App.js");
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const click = async (selector: string, label: string) => {
    const button = [...host.querySelectorAll<HTMLButtonElement>(selector)].find(node => node.textContent?.includes(label));
    assert.ok(button, label);
    await act(async () => button.click());
  };
  try {
    await act(async () => root.render(<App />));
    const navLabels = [...host.querySelectorAll(".nav-rail__group-btn:not(.nav-rail__settings-btn)")].map(node => node.textContent?.trim());
    assert.deepEqual(navLabels, [SIDEBAR_MODULES.rongjing, SIDEBAR_MODULES.zhifa, SIDEBAR_MODULES.products, SIDEBAR_MODULES.research]);
    assert.equal(host.querySelector(".nav-rail__connection-dots"), null);
    assert.ok(host.querySelector('[aria-label="笔记制作"]'));

    await click(".nav-rail__group-btn", SIDEBAR_MODULES.research);
    assert.ok(host.querySelector(".ops-feedback"));
    assert.deepEqual(feedbackReads, ["business-feedback"]);

    await click(".nav-rail__settings-btn", "设置");
    const settingNavLabels = [...host.querySelectorAll(".studio-settings-nav button")].map(node => node.textContent?.trim());
    assert.deepEqual(settingNavLabels, ["项目管理", "发布与店铺", "外部连接", "制作与排期", "关于与更新"]);
  } finally {
    await act(async () => root.unmount());
    cssHook.deregister();
  }
});

test("首次启动成功不提交无法连接帧，笔记制作移除 AI 背景，真正读取失败仍可重试恢复", async context => {
  const cssHook = registerHooks({
    load(url, hookContext, nextLoad) {
      return url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : nextLoad(url, hookContext);
    },
  });
  const window = setupBrowserEnv();
  const state = {
    managedCodex: false,
    settings: { ...EMPTY_SETTINGS, projectRoot: "/fixture" },
    projects: [],
    groups: [],
    extensions: [],
    tasks: [],
    environment: { providers: { items: [] }, imageProviders: { items: [] } },
  } as unknown as BootstrapState;

  let finish!: (value: BootstrapState) => void;
  let bootstrapImpl: () => Promise<BootstrapState> = () => new Promise(resolve => { finish = resolve; });
  context.mock.method(workbenchApi, "bootstrap", () => bootstrapImpl());
  context.mock.method(workbenchApi, "listWorkspaceDirectories", async () => []);
  mockRongjingWorkspace(context);

  const { App } = await import("./App.js");
  const { createRoot } = await import("react-dom/client");
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const frames: string[] = [];
  const observer = new window.MutationObserver(records => {
    for (const record of records) {
      for (const node of [...record.addedNodes, ...record.removedNodes]) frames.push(node.textContent ?? "");
    }
  });
  observer.observe(host, { childList: true, subtree: true });
  let root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    assert.ok(host.querySelector(".splash-loader"));
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    finish(state);
    for (let i = 0; i < 100 && !host.querySelector(".app-shell-v2"); i++) {
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    assert.ok(host.querySelector(".app-shell-v2"));
    assert.equal(host.querySelector('[aria-controls="visual-tool-navigation"]'), null);

    bootstrapImpl = async () => state;
    const clickNav = async (name: string) => {
      const button = [...host.querySelectorAll<HTMLButtonElement>(".nav-rail button")].find(value => value.textContent?.trim() === name);
      assert.ok(button, name);
      await act(async () => button.click());
    };
    const rongjing = host.querySelector('[aria-label="笔记制作"]');
    assert.ok(rongjing);
    assert.equal([...rongjing.querySelectorAll<HTMLButtonElement>(".rj-nav button")].some(value => value.textContent === "AI 背景"), false);

    const batch = [...rongjing.querySelectorAll<HTMLButtonElement>(".rj-nav button")].find(value => value.textContent === "批量导出");
    assert.ok(batch);
    await act(async () => batch.click());
    await clickNav(SIDEBAR_MODULES.zhifa);
    assert.equal(rongjing.parentElement?.hasAttribute("hidden"), true);
    await clickNav(SIDEBAR_MODULES.rongjing);
    assert.equal(batch.getAttribute("aria-current"), "page");

    assert.equal(frames.some(frame => frame.includes("工作台暂时无法连接")), false, frames.join("\n"));

    await act(async () => root.unmount());
    frames.length = 0;
    bootstrapImpl = async () => { throw new Error("启动读取连接中断"); };
    root = createRoot(host);
    await act(async () => root.render(<App />));
    assert.match(host.textContent!, /工作台暂时无法连接.*启动读取连接中断/s);

    bootstrapImpl = () => new Promise(resolve => { finish = resolve; });
    const retry = [...host.querySelectorAll("button")].find(button => button.textContent === "重试连接")!;
    await act(async () => retry.click());
    assert.ok(host.querySelector(".splash-loader"));
    frames.length = 0;
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    finish(state);
    for (let i = 0; i < 100 && !host.querySelector(".app-shell-v2"); i++) {
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    assert.ok(host.querySelector(".app-shell-v2"));
    assert.equal(frames.some(frame => frame.includes("工作台暂时无法连接")), false, frames.join("\n"));
  } finally {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    await act(async () => root.unmount());
    observer.disconnect();
    cssHook.deregister();
  }
});
