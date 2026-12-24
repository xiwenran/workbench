import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { SIDEBAR_MODULES } from "@core/sidebar-navigation.js";
import type { BootstrapState } from "./shared/contracts.js";
import { codexAccountApi } from "./lib/codex-account-api.js";
import { conversationApi } from "./lib/conversation-api.js";
import { workbenchApi } from "./lib/workbench-api.js";
import { EMPTY_SETTINGS } from "./lib/presets.js";
import { socialResearchApi } from "./lib/social-research-api.js";
import { operationsFeedbackApi } from "./lib/operations-feedback-api.js";
import { localCliApi, resetLocalCliStoreForTests, type LocalCliStatusSnapshot } from "./lib/local-cli-api.js";

function sampleLocalCliStatus(activeStatus: "ready" | "needs_login" | "not_installed" = "ready"): LocalCliStatusSnapshot {
  return {
    ok: true,
    activeCli: "codex",
    executionMode: "auto",
    clients: [
      { id: "codex", label: "Codex CLI", status: activeStatus, version: "0.99.0", loginCommand: "codex login", skillsDir: "~/.codex/skills", detail: "" },
      { id: "agy", label: "Antigravity CLI", status: "not_installed", version: null, loginCommand: "agy auth login", skillsDir: "~/.gemini/config/skills", detail: "" },
      { id: "grok", label: "Grok CLI", status: "not_installed", version: null, loginCommand: "grok auth login", skillsDir: "~/.grok/skills", detail: "" },
    ],
  };
}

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

test("业务空间集成：切换已登记和普通 AI 目录后运营数据仍读取固定来源，侧栏仅展示 5 个精简主模块", async context => {
  const cssHook = registerHooks({
    load(url, hookContext, nextLoad) {
      return url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : nextLoad(url, hookContext);
    },
  });
  setupBrowserEnv();
  resetLocalCliStoreForTests();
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

  context.mock.method(localCliApi, "status", async () => sampleLocalCliStatus("ready"));
  context.mock.method(workbenchApi, "bootstrap", async () => state);
  context.mock.method(workbenchApi, "listWorkspaceDirectories", async () => [{ cwd: "/fixture/unregistered", name: "普通目录", status: "available" as const }]);
  context.mock.method(codexAccountApi, "subscribe", () => () => {});
  context.mock.method(conversationApi, "list", async () => ({ threads: [], nextCursor: null }));
  context.mock.method(conversationApi, "preferences", async () => ({ pinnedThreads: [], collapsedCwds: [] }));
  context.mock.method(conversationApi, "savePreferences", async (input: unknown) => input as any);
  context.mock.method(conversationApi, "clientState", async () => ({}));
  context.mock.method(conversationApi, "saveClientState", async () => ({}));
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
  const mainConversation = () => host.querySelector(".conversation:not(.conversation--embedded)")!;
  try {
    await act(async () => root.render(<App />));
    const navLabels = [...host.querySelectorAll(".nav-rail__group-btn:not(.nav-rail__settings-btn)")].map(node => node.textContent?.trim());
    assert.deepEqual(navLabels, ["AI 对话", SIDEBAR_MODULES.rongjing, SIDEBAR_MODULES.zhifa, SIDEBAR_MODULES.products, SIDEBAR_MODULES.research]);
    assert.equal(navLabels.some(label => /知识库|文字工具|历史记录|技能管理/.test(label ?? "")), false);
    assert.equal(mainConversation().querySelector('.conversation__nav-project-toggle[title="/fixture/business/knowledge"]'), null);
    assert.equal(mainConversation().querySelector('.conversation__nav-project-toggle[title="/fixture/business/creation"]'), null);
    assert.equal(mainConversation().querySelector(".conversation__header .local-cli-bar"), null);
    assert.equal(mainConversation().querySelector(".conversation__env-toggle"), null);

    await click(".nav-rail__group-btn", SIDEBAR_MODULES.research);
    assert.deepEqual(feedbackReads, ["business-feedback"]);

    for (const directory of ["/fixture/unregistered", registered.path]) {
      await click(".nav-rail__group-btn", "AI 对话");
      const choose = mainConversation().querySelector<HTMLButtonElement>(`.conversation__nav-project-toggle[title="${directory}"]`);
      assert.ok(choose, directory);
      await act(async () => choose.click());
      assert.equal(mainConversation().querySelector(".conversation__cwd-trigger")?.getAttribute("title"), directory);
      await click(".nav-rail__group-btn", SIDEBAR_MODULES.research);
      assert.ok(host.querySelector(".ops-feedback"));
      assert.equal(feedbackReads.at(-1), "business-feedback");
    }
    assert.ok(feedbackReads.every(id => id === "business-feedback"));
  } finally {
    await act(async () => root.unmount());
    resetLocalCliStoreForTests();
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
  resetLocalCliStoreForTests();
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
  context.mock.method(localCliApi, "status", async () => sampleLocalCliStatus("ready"));
  context.mock.method(workbenchApi, "bootstrap", () => bootstrapImpl());
  context.mock.method(workbenchApi, "listWorkspaceDirectories", async () => []);
  context.mock.method(codexAccountApi, "subscribe", () => () => {});
  context.mock.method(conversationApi, "list", async () => ({ threads: [], nextCursor: null }));
  context.mock.method(conversationApi, "preferences", async () => ({ pinnedThreads: [], collapsedCwds: [] }));
  context.mock.method(conversationApi, "savePreferences", async (input: unknown) => input as any);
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
    await clickNav(SIDEBAR_MODULES.rongjing);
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
    resetLocalCliStoreForTests();
    cssHook.deregister();
  }
});

test("侧栏底部显示本机 CLI 引擎状态，待登录与已就绪文案与设置入口一致", async context => {
  const cssHook = registerHooks({
    load(url, hookContext, nextLoad) {
      return url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : nextLoad(url, hookContext);
    },
  });
  setupBrowserEnv();
  resetLocalCliStoreForTests();
  let resolveCli!: (value: LocalCliStatusSnapshot) => void;
  const statusCalls: boolean[] = [];
  const selectCalls: Array<{ cli?: string; executionMode?: string }> = [];
  context.mock.method(localCliApi, "status", (refresh?: boolean) => {
    statusCalls.push(Boolean(refresh));
    if (statusCalls.length === 1) {
      return new Promise<LocalCliStatusSnapshot>(resolve => { resolveCli = resolve; });
    }
    return Promise.resolve(sampleLocalCliStatus("ready"));
  });
  context.mock.method(localCliApi, "select", async (input: { cli?: "codex" | "agy" | "grok"; executionMode?: "plan" | "auto" }) => {
    selectCalls.push(input);
    const snap = sampleLocalCliStatus("ready");
    return { ...snap, activeCli: input.cli ?? snap.activeCli, executionMode: input.executionMode ?? snap.executionMode };
  });
  context.mock.method(workbenchApi, "bootstrap", async () => ({
    managedCodex: false,
    settings: { ...EMPTY_SETTINGS, projectRoot: "/workspace/project" },
    projects: [],
    groups: [],
    extensions: [],
    tasks: [],
    environment: { providers: { items: [] }, imageProviders: { items: [] } },
  } as unknown as BootstrapState));
  context.mock.method(workbenchApi, "listWorkspaceDirectories", async () => []);
  context.mock.method(conversationApi, "list", async () => ({ threads: [], nextCursor: null }));
  context.mock.method(conversationApi, "preferences", async () => ({ pinnedThreads: [], collapsedCwds: [] }));
  context.mock.method(conversationApi, "savePreferences", async (input: unknown) => input as any);
  context.mock.method(codexAccountApi, "subscribe", () => () => {});

  const { App } = await import("./App.js");
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    assert.equal(host.querySelector(".nav-rail__dot-label")?.textContent, "正在检查 CLI…");
    await act(async () => resolveCli(sampleLocalCliStatus("needs_login")));
    assert.match(host.querySelector(".nav-rail__dot-label")?.textContent ?? "", /Codex CLI\s*待登录/);

    const cliTrigger = host.querySelector<HTMLButtonElement>(".nav-rail__connection-dots");
    assert.ok(cliTrigger);
    await act(async () => cliTrigger.click());
    const cliDialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="选择本机 AI 引擎"]');
    assert.ok(cliDialog);
    const agyOption = [...cliDialog.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(btn => btn.textContent?.includes("Antigravity"));
    assert.ok(agyOption);
    await act(async () => agyOption.click());
    assert.deepEqual(selectCalls, [{ cli: "agy" }]);
    assert.equal(document.querySelector('[role="dialog"][aria-label="选择本机 AI 引擎"]'), null);

    await act(async () => cliTrigger.click());
    const reopened = document.querySelector<HTMLElement>('[role="dialog"][aria-label="选择本机 AI 引擎"]')!;
    const refreshBtn = [...reopened.querySelectorAll<HTMLButtonElement>("button")].find(btn => btn.textContent === "重新检查状态");
    assert.ok(refreshBtn);
    await act(async () => refreshBtn.click());
    assert.equal(statusCalls.at(-1), true);

    const openSettingsBtn = [...reopened.querySelectorAll<HTMLButtonElement>("button")].find(btn => btn.textContent === "AI 引擎设置…");
    assert.ok(openSettingsBtn);
    await act(async () => openSettingsBtn.click());
    assert.equal(document.querySelector('[role="dialog"][aria-label="选择本机 AI 引擎"]'), null);
    const settingNavLabels = [...host.querySelectorAll(".studio-settings-nav button")].map(node => node.textContent?.trim());
    assert.equal(settingNavLabels.length, 7);
    assert.ok(settingNavLabels[0]?.startsWith("AI 引擎"));
  } finally {
    await act(async () => root.unmount());
    resetLocalCliStoreForTests();
    cssHook.deregister();
  }
});
