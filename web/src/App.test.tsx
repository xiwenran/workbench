import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import type { CodexAccountStatus } from "@core/codex-account-types.js";
import { SIDEBAR_MODULES } from "@core/sidebar-navigation.js";
import type { BootstrapState } from "./shared/contracts.js";
import { codexAccountApi } from "./lib/codex-account-api.js";
import { conversationApi } from "./lib/conversation-api.js";
import { workbenchApi } from "./lib/workbench-api.js";
import { EMPTY_SETTINGS } from "./lib/presets.js";
import { knowledgeApi } from "./lib/knowledge-api.js";
import { projectContentApi } from "./lib/project-content-api.js";
import { socialResearchApi } from "./lib/social-research-api.js";
import { operationsFeedbackApi } from "./lib/operations-feedback-api.js";

test("业务空间集成：切换已登记和普通 AI 目录后运营反馈仍读取固定来源", async context => {
  const cssHook = registerHooks({ load(url, hookContext, nextLoad) {
    return url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : nextLoad(url, hookContext);
  } });
  const { window } = parseHTML("<html><body></body></html>");
  window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "localhost", port: "3722" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement,
    Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
    localStorage: { getItem: () => null, setItem() {} } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const project = (id: string, path: string) => ({ id, name: id, path, status: "active", primaryLanguage: "zh-CN", createdAt: "2026-10-28T00:00:00Z", updatedAt: "2026-10-28T00:00:00Z", lastOpenedAt: "2026-10-28T00:00:00Z" });
  const registered = project("registered", "/fixture/registered");
  const keys = ["research", "feedback", "video", "rongjing", "products", "mobile", "publishing", "knowledge", "creation"];
  const businessWorkspaces = Object.fromEntries(keys.map(key => [key, project(`business-${key}`, `/fixture/business/${key}`)]));
  const state = { managedCodex: false, settings: { ...EMPTY_SETTINGS, projectRoot: registered.path },
    projects: [registered], businessWorkspaces, groups: [], extensions: [], tasks: [],
    environment: { providers: { items: [] }, imageProviders: { items: [] } } } as unknown as BootstrapState;
  context.mock.method(workbenchApi, "bootstrap", async () => state);
  context.mock.method(workbenchApi, "listWorkspaceDirectories", async () => [{ cwd: "/fixture/unregistered", name: "普通目录", status: "available" }]);
  context.mock.method(codexAccountApi, "subscribe", () => () => {});
  context.mock.method(conversationApi, "list", async () => ({ threads: [], nextCursor: null }));
  context.mock.method(conversationApi, "preferences", async () => ({ pinnedThreads: [], collapsedCwds: [] }));
  context.mock.method(conversationApi, "savePreferences", async input => input);
  context.mock.method(conversationApi, "clientState", async () => ({}));
  context.mock.method(conversationApi, "saveClientState", async () => ({}));
  const radarReads: string[] = [], feedbackReads: string[] = [];
  context.mock.method(socialResearchApi, "accounts", async (id: string) => { radarReads.push(id); return []; });
  context.mock.method(socialResearchApi, "list", async () => []);
  context.mock.method(operationsFeedbackApi, "view", async (id: string) => {
    feedbackReads.push(id); return { accounts: [], publications: [], summaries: [], snapshotCount: 0, collectionPlans: [] };
  });
  const intakeOwners: string[] = [];
  context.mock.method(knowledgeApi, "intakeList", async (id: string) => { intakeOwners.push(id); return []; });
  context.mock.method(knowledgeApi, "status", async () => ({ connection: null, health: { ok: false, error: "测试未连接知识库" } }));
  const { App } = await import("./App.js");
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const click = async (selector: string, label: string) => {
    const button = [...host.querySelectorAll<HTMLButtonElement>(selector)].find(node => node.textContent?.includes(label));
    assert.ok(button, label); await act(async () => button.click());
  };
  const mainConversation = () => host.querySelector('.conversation:not(.conversation--embedded)')!;
  try {
    await act(async () => root.render(<App />));
    await click(".nav-rail__group-btn", "内容雷达");
    await click(".research-nav__items button", "后台分析");
    assert.deepEqual(feedbackReads, ["business-feedback"]);
    assert.deepEqual(radarReads, ["business-research"]);
    for (const directory of ["/fixture/unregistered", registered.path]) {
      await click(".nav-rail__group-btn", "AI 对话");
      const choose = mainConversation().querySelector<HTMLButtonElement>(`.conversation__nav-project-toggle[title="${directory}"]`);
      assert.ok(choose, directory); await act(async () => choose.click());
      assert.equal(mainConversation().querySelector('.conversation__cwd-trigger')?.getAttribute("title"), directory);
      await click(".nav-rail__group-btn", "内容雷达");
      assert.ok(host.querySelector(".ops-feedback"));
      await click(".ops-feedback button", "刷新");
      assert.equal(feedbackReads.at(-1), "business-feedback");
    }
    assert.deepEqual(feedbackReads, ["business-feedback", "business-feedback", "business-feedback"]);
    assert.ok(radarReads.every(id => id === "business-research"));
    // 业务知识目录未登记在 projects 中，主会话仍应识别其归属并打开对应资料入口。
    await click(".nav-rail__group-btn", "AI 对话");
    await act(async () => mainConversation().querySelector<HTMLButtonElement>('.conversation__cwd-trigger')!.click());
    const pathInput = mainConversation().querySelector<HTMLInputElement>('[aria-label="本机目录绝对路径"]');
    assert.ok(pathInput); pathInput.value = businessWorkspaces.knowledge!.path;
    await click('[aria-label="切换工作目录"] button', "切换");
    assert.equal(mainConversation().querySelector('.conversation__cwd-trigger')?.getAttribute("title"), businessWorkspaces.knowledge!.path);
    const organize = mainConversation().querySelector<HTMLButtonElement>('[aria-label="整理资料"]');
    assert.ok(organize); assert.equal(organize.disabled, false);
    await act(async () => organize.click());
    assert.deepEqual(intakeOwners, ["business-knowledge"]);
    const intakePanel = document.querySelector('[aria-label="本地资料分流"]');
    assert.ok(intakePanel);
    assert.doesNotMatch(intakePanel.textContent ?? "", /请先选择一个工作台项目|项目已切换/);
  } finally { await act(async () => root.unmount()); cssHook.deregister(); }
});

test("首次启动成功不提交无法连接帧，真正读取失败仍可重试恢复", async () => {
  const cssHook = registerHooks({ load(url, context, nextLoad) {
    return url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : nextLoad(url, context);
  } });
  const original = { bootstrap: workbenchApi.bootstrap, directories: workbenchApi.listWorkspaceDirectories,
    rongjingWorkspace: workbenchApi.getRongjingWorkspace, rongjingSettings: workbenchApi.getRongjingSettings,
    accountSubscribe: codexAccountApi.subscribe,
    list: conversationApi.list, preferences: conversationApi.preferences, savePreferences: conversationApi.savePreferences };
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "localhost", port: "3722" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement,
    Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
    localStorage: { getItem: () => null, setItem() {} } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  window.document.oninput = null;
  const state = { managedCodex: false, settings: { ...EMPTY_SETTINGS, projectRoot: "/fixture" },
    projects: [], groups: [], extensions: [], tasks: [],
    environment: { providers: { items: [] }, imageProviders: { items: [] } } } as unknown as BootstrapState;
  let finish!: (value: BootstrapState) => void;
  workbenchApi.bootstrap = () => new Promise((resolve) => { finish = resolve; });
  workbenchApi.listWorkspaceDirectories = async () => [];
  codexAccountApi.subscribe = () => () => {};
  conversationApi.list = async () => ({ threads: [], nextCursor: null });
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] });
  conversationApi.savePreferences = async (input) => input;
  const { App } = await import("./App.js"); const { createRoot } = await import("react-dom/client");
  const host = window.document.createElement("div"); window.document.body.append(host);
  // 保留每次提交中增加或移除的节点，最终 DOM 正常也不能抹掉中途错误帧。
  const frames: string[] = [];
  const observer = new window.MutationObserver((records) => {
    for (const record of records) for (const node of [...record.addedNodes, ...record.removedNodes]) frames.push(node.textContent ?? "");
  });
  observer.observe(host, { childList: true, subtree: true });
  let root = createRoot(host);
  try {
    await act(async () => root.render(<App />)); assert.ok(host.querySelector(".splash-loader"));
    // 启动成功发生在实际异步任务中，逐次观察提交，不用 act 把两个优先级一并刷完。
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    finish(state);
    for (let i = 0; i < 100 && !host.querySelector(".app-shell-v2"); i++) await new Promise((resolve) => setTimeout(resolve, 1));
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    assert.ok(host.querySelector(".app-shell-v2"));
    assert.equal([...host.querySelectorAll(".nav-rail button")].some((button) => button.textContent?.includes("文字工具")), false);
    assert.ok([...host.querySelectorAll(".nav-rail button")].some(button => button.textContent?.trim() === SIDEBAR_MODULES.rongjing));
    assert.ok([...host.querySelectorAll(".nav-rail button")].some(button => button.textContent?.trim() === SIDEBAR_MODULES.zhifa));
    const visualNav = host.querySelector<HTMLButtonElement>('[aria-controls="visual-tool-navigation"]');
    assert.ok(visualNav);
    assert.equal(visualNav.getAttribute("aria-expanded"), "false");
    await act(async () => visualNav.click());
    const visualTools = () => host.querySelector('#visual-tool-navigation');
    assert.equal(visualNav.getAttribute("aria-expanded"), "true");
    assert.equal(visualTools()?.querySelectorAll("button").length, 6);
    const slides = [...visualTools()!.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "PPT 幻灯片")!;
    await act(async () => slides.click());
    assert.equal(slides.getAttribute("aria-pressed"), "true");
    await act(async () => visualNav.click());
    assert.equal(visualTools(), null);
    await act(async () => visualNav.click());
    assert.equal(visualTools()!.querySelector('[aria-pressed="true"]')?.textContent, "PPT 幻灯片");
    workbenchApi.bootstrap = async () => state;
    workbenchApi.getRongjingWorkspace = async () => ({ available: false, capabilities: {}, templates: [], message: "合成夹具未连接图片服务" });
    workbenchApi.getRongjingSettings = async () => ({ ai: { baseUrl: "https://example.test/v1", model: "sample", apiKeyConfigured: false }, cache: { autoCleanup: false, retentionDays: 30 }, capabilities: { secretStorage: false, cacheCleanup: false, backup: false, restore: false, clearData: false, skillInstall: false } });
    const clickNav = async (name: string) => { const button = [...host.querySelectorAll<HTMLButtonElement>(".nav-rail button")].find(value => value.textContent?.trim() === name); assert.ok(button, name); await act(async () => button.click()); };
    await clickNav(SIDEBAR_MODULES.rongjing);
    assert.equal(visualTools(), null);
    const rongjing = host.querySelector('[aria-label="图文合成"]'); assert.ok(rongjing);
    const batch = [...rongjing.querySelectorAll<HTMLButtonElement>(".rj-nav button")].find(value => value.textContent === "批量导出"); assert.ok(batch);
    await act(async () => batch.click());
    await clickNav(SIDEBAR_MODULES.zhifa); assert.equal(rongjing.parentElement?.hasAttribute("hidden"), true);
    await clickNav(SIDEBAR_MODULES.rongjing); assert.ok(host.querySelector('[aria-label="图文合成"]') === rongjing); assert.equal(batch.getAttribute("aria-current"), "page");
    const aiBackground = [...rongjing.querySelectorAll<HTMLButtonElement>(".rj-nav button")].find(value => value.textContent === "AI 背景"); assert.ok(aiBackground);
    await act(async () => aiBackground.click());
    const integrationSettings = [...rongjing.querySelectorAll<HTMLButtonElement>("button")].find(value => value.textContent === "API 配置"); assert.ok(integrationSettings);
    await act(async () => integrationSettings.click());
    assert.ok(host.querySelector(".nav-rail__settings-btn.is-active"));
    assert.equal(host.querySelector(".studio-settings-main__header h3")?.textContent, "合成与排期");
    assert.equal(frames.some((frame) => frame.includes("工作台暂时无法连接")), false, frames.join("\n"));
    await act(async () => root.unmount()); frames.length = 0;
    workbenchApi.bootstrap = async () => { throw new Error("启动读取连接中断"); };
    root = createRoot(host); await act(async () => root.render(<App />));
    assert.match(host.textContent!, /工作台暂时无法连接.*启动读取连接中断/s);
    workbenchApi.bootstrap = () => new Promise((resolve) => { finish = resolve; });
    const retry = [...host.querySelectorAll("button")].find((button) => button.textContent === "重试连接")!;
    await act(async () => retry.click()); assert.ok(host.querySelector(".splash-loader")); frames.length = 0;
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    finish(state);
    for (let i = 0; i < 100 && !host.querySelector(".app-shell-v2"); i++) await new Promise((resolve) => setTimeout(resolve, 1));
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    assert.ok(host.querySelector(".app-shell-v2"));
    assert.equal(frames.some((frame) => frame.includes("工作台暂时无法连接")), false, frames.join("\n"));
  } finally {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    await act(async () => root.unmount()); observer.disconnect();
    workbenchApi.bootstrap = original.bootstrap; workbenchApi.listWorkspaceDirectories = original.directories;
    workbenchApi.getRongjingWorkspace = original.rongjingWorkspace; workbenchApi.getRongjingSettings = original.rongjingSettings;
    codexAccountApi.subscribe = original.accountSubscribe;
    conversationApi.list = original.list; conversationApi.preferences = original.preferences;
    conversationApi.savePreferences = original.savePreferences; cssHook.deregister();
  }
});

test("首次确认账号不误报未登录，真实结果到达后更新连接提示", async () => {
  const cssHook = registerHooks({
    load(url, context, nextLoad) {
      return url.endsWith(".css")
        ? { format: "module", source: "", shortCircuit: true }
        : nextLoad(url, context);
    }
  });
  const original = {
    bootstrap: workbenchApi.bootstrap, directories: workbenchApi.listWorkspaceDirectories,
    list: conversationApi.list, preferences: conversationApi.preferences,
    savePreferences: conversationApi.savePreferences,
    status: codexAccountApi.status, subscribe: codexAccountApi.subscribe,
    skills: conversationApi.skills, registrations: conversationApi.skillRegistrations, toggle: conversationApi.setSkillEnabled, send: conversationApi.send,
    workflowRules: knowledgeApi.workflowRules
  };
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "localhost", port: "3722" } });
  Object.assign(globalThis, {
    window, document: window.document, React, HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement,
    Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
    localStorage: { getItem: () => null, setItem() {} }
  });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  window.document.oninput = null;
  workbenchApi.bootstrap = async () => ({
    managedCodex: true,
    settings: { ...EMPTY_SETTINGS, projectRoot: "/workspace/project" },
    businessWorkspaces: { creation: { id: "creation", name: "图片创作", path: "/workspace/project", status: "active" } },
    projects: [], groups: [], extensions: [], tasks: [],
    environment: { providers: { items: [] }, imageProviders: { items: [] } }
  } as unknown as BootstrapState);
  workbenchApi.listWorkspaceDirectories = async () => [];
  conversationApi.list = async () => ({ threads: [], nextCursor: null });
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] });
  conversationApi.savePreferences = async (input) => input;
  const skillReads: string[] = [];
  let enabled = true;
  let missing = false;
  const nativeResult = (cwd: string) => ({ cwd, configWritable: true, errors: [], skills: [
    { name: "封面", description: "封面图", path: "/skills/cover/SKILL.md", enabled },
    { name: "正文", description: "正文", path: "/skills/text/SKILL.md", enabled: true },
    ...(!missing ? [{ name: "临时", description: "临时", path: "/skills/temporary/SKILL.md", enabled: true }] : [])
  ] });
  const forceReads: Array<boolean | undefined> = [];
  let failRead = false;
  let failWrite = false;
  let deferredRead: Promise<void> | undefined;
  let finishRead!: () => void;
  let sends = 0;
  conversationApi.send = async () => { sends++; return { turnId: "unexpected" }; };
  conversationApi.skills = async (cwd, forceReload) => {
    skillReads.push(cwd); forceReads.push(forceReload);
    if (failRead) throw new Error("配置回读中断");
    await deferredRead;
    return nativeResult(cwd);
  };
  conversationApi.setSkillEnabled = async (input) => {
    enabled = input.enabled;
    if (failWrite) throw new Error("写入后回读失败");
    return nativeResult(input.cwd);
  };
  conversationApi.skillRegistrations = async () => ({ registrations: [] });
  knowledgeApi.workflowRules = async () => ({ rules: [] });
  let resolveStatus!: (status: CodexAccountStatus) => void;
  let rejectStatus!: (cause: Error) => void;
  let emitStatus!: (status: CodexAccountStatus) => void;
  codexAccountApi.status = () => new Promise((resolve, reject) => { resolveStatus = resolve; rejectStatus = reject; });
  codexAccountApi.subscribe = (onStatus) => { emitStatus = onStatus; return () => {}; };
  const ready = {
    state: "ready", preference: { model: "m", effort: "medium" }, imageGeneration: "available",
    models: [{ model: "m", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: ["medium"] }]
  } as unknown as CodexAccountStatus;
  const { App } = await import("./App.js");
  const { createRoot } = await import("react-dom/client");
  const host = window.document.createElement("div");
  window.document.body.append(host);
  let root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    assert.equal(host.querySelector(".nav-rail__dot-label")?.textContent, "正在连接…");
    assert.doesNotMatch(host.textContent ?? "", /请先登录 ChatGPT|设置账号|AI 已连接/);
    assert.equal(host.querySelectorAll(".nav-rail__dot.is-on").length, 0);
    await act(async () => resolveStatus(ready));
    assert.equal(host.querySelector(".nav-rail__dot-label")?.textContent, "AI 已连接");
    assert.doesNotMatch(host.textContent ?? "", /请先登录 ChatGPT/);
    await act(async () => emitStatus({ ...ready, state: "signed-out" }));
    assert.match(host.textContent ?? "", /请先登录 ChatGPT/);
    await act(async () => emitStatus({ ...ready, state: "unavailable", error: "内置服务启动失败" }));
    assert.match(host.textContent ?? "", /内置服务启动失败/);
    assert.doesNotMatch(host.textContent ?? "", /请先登录 ChatGPT/);
    await act(async () => emitStatus({ ...ready, state: "unsupported-account" }));
    assert.match(host.textContent ?? "", /账号状态暂不可用/);
    assert.doesNotMatch(host.textContent ?? "", /请先登录 ChatGPT/);
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<App />));
    await act(async () => rejectStatus(new Error("读取失败")));
    assert.match(host.textContent ?? "", /账号连接中断，请刷新状态/);
    assert.doesNotMatch(host.textContent ?? "", /请先登录 ChatGPT|正在连接…/);
    const skillsNav = [...host.querySelectorAll(".nav-rail__group-btn")].find((button) => button.textContent?.includes(SIDEBAR_MODULES.skills));
    assert.ok(skillsNav);
    await act(async () => (skillsNav as HTMLButtonElement).click());
    const skillsPage = host.querySelector(".skills-page");
    assert.ok(skillsPage);
    const drawingTab = [...skillsPage.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(button => button.textContent === "绘图技能");
    assert.ok(drawingTab);
    await act(async () => drawingTab.click());
    assert.ok(skillReads.length > 0 && skillReads.every(cwd => cwd === "/workspace/project"));
    async function toggleCover(label: string) {
      const control = skillsPage!.querySelector<HTMLInputElement>(`[role="switch"][aria-label="${label}技能 封面"]`);
      assert.ok(control, label);
      await act(async () => { control.checked = !control.checked; control.dispatchEvent(new window.Event("click", { bubbles: true })); });
    }
    await toggleCover("停用");
    await toggleCover("启用");
    const composer = host.querySelector(".conversation:not(.conversation--embedded)");
    assert.ok(composer);
    const textarea = composer.querySelector('textarea') as HTMLTextAreaElement;
    assert.ok(textarea);
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    const input = async (value: string) => act(async () => { setter.call(textarea, value); textarea.dispatchEvent(new window.Event("input", { bubbles: true })); });
    for (const path of ["cover", "text", "temporary"]) {
      await input("保留草稿 /");
      await act(async () => (composer.querySelector(`.conversation__skill-menu button[title$="/skills/${path}/SKILL.md"]`) as HTMLButtonElement).click());
    }
    assert.equal(host.querySelectorAll('.conversation__skill-chip').length, 3);
    assert.equal(textarea.value, "保留草稿 ");
    const readsBeforeToggle = skillReads.length;
    deferredRead = new Promise<void>(resolve => { finishRead = resolve; });
    missing = true;
    await toggleCover("停用");
    assert.ok(forceReads.slice(readsBeforeToggle).includes(true));
    assert.equal((composer.querySelector(".conversation__send") as HTMLButtonElement).disabled, true);
    await act(async () => {
      const event = new window.Event("keydown", { bubbles: true });
      Object.defineProperty(event, "key", { value: "Enter" });
      textarea.dispatchEvent(event);
    });
    assert.equal(sends, 0);
    assert.equal(host.querySelectorAll('.conversation__skill-chip').length, 3);
    deferredRead = undefined;
    await act(async () => finishRead());
    assert.equal(host.querySelector('.conversation__skill-chip[title="/skills/cover/SKILL.md"]'), null);
    assert.equal(host.querySelector('.conversation__skill-chip[title="/skills/temporary/SKILL.md"]'), null);
    assert.ok(host.querySelector('.conversation__skill-chip[title="/skills/text/SKILL.md"]'));
    assert.equal(textarea.value, "保留草稿 ");
    await input("保留草稿 /");
    assert.equal(composer.querySelector('.conversation__skill-menu button[title$="/skills/cover/SKILL.md"]'), null);
    await input("保留草稿");
    failRead = true;
    failWrite = true;
    const readsBeforeFailure = skillReads.length;
    await toggleCover("启用");
    assert.ok(forceReads.slice(readsBeforeFailure).includes(true));
    assert.match(skillsPage.textContent ?? "", /写入后回读失败/);
    assert.equal((composer.querySelector(".conversation__send") as HTMLButtonElement).disabled, true);
    assert.ok(host.querySelector('.conversation__skill-chip[title="/skills/text/SKILL.md"]'));
    assert.equal(textarea.value, "保留草稿");
    await input("保留草稿 /");
    assert.match(host.querySelector('.conversation__skill-menu')?.textContent ?? "", /技能读取失败：配置回读中断/);
    assert.equal((composer.querySelector('.conversation__skill-menu button[title$="/skills/text/SKILL.md"]') as HTMLButtonElement).disabled, true);
    assert.equal(sends, 0);
    const knowledgeNav = [...host.querySelectorAll(".nav-rail__group-btn")].find((button) => button.textContent?.includes(SIDEBAR_MODULES.knowledge));
    assert.ok(knowledgeNav);
    await act(async () => (knowledgeNav as HTMLButtonElement).click());
    assert.equal(host.querySelector(".knowledge-reader__nav-heading h2")?.textContent, SIDEBAR_MODULES.knowledge);
  } finally {
    await act(async () => root.unmount());
    workbenchApi.bootstrap = original.bootstrap;
    workbenchApi.listWorkspaceDirectories = original.directories;
    conversationApi.list = original.list;
    conversationApi.preferences = original.preferences;
    conversationApi.savePreferences = original.savePreferences;
    codexAccountApi.status = original.status;
    codexAccountApi.subscribe = original.subscribe;
    conversationApi.skills = original.skills;
    conversationApi.skillRegistrations = original.registrations;
    conversationApi.setSkillEnabled = original.toggle;
    conversationApi.send = original.send;
    knowledgeApi.workflowRules = original.workflowRules;
    cssHook.deregister();
  }
});

test("旧项目预览不结束时会话正常启动，内容做图才读取且离开后不继续预读", async () => {
  const cssHook = registerHooks({
    load(url, context, nextLoad) {
      return url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : nextLoad(url, context);
    }
  });
  const original = {
    bootstrap: workbenchApi.bootstrap, directories: workbenchApi.listWorkspaceDirectories,
    read: workbenchApi.readTextFile, artifacts: workbenchApi.listProjectArtifacts,
    catalogs: workbenchApi.listSkillCatalogs, list: conversationApi.list,
    preferences: conversationApi.preferences, savePreferences: conversationApi.savePreferences,
    workflowRules: knowledgeApi.workflowRules, contentList: projectContentApi.list
  };
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "localhost", port: "3722" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement,
    Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
    localStorage: { getItem: () => null, setItem() {} } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const project = { id: "p1", name: "旧项目", path: "/fixture/old-project", status: "active" };
  workbenchApi.bootstrap = async () => ({ managedCodex: false,
    settings: { ...EMPTY_SETTINGS, projectRoot: project.path }, projects: [project], groups: [], extensions: [], tasks: [],
    environment: { providers: { items: [] }, imageProviders: { items: [] } }
  } as unknown as BootstrapState);
  workbenchApi.listWorkspaceDirectories = async () => [];
  conversationApi.list = async () => ({ threads: [], nextCursor: null });
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] });
  conversationApi.savePreferences = async (input) => input;
  knowledgeApi.workflowRules = async () => ({ rules: [] });
  workbenchApi.listSkillCatalogs = async () => [];
  projectContentApi.list = async () => ({ items: [] });
  let artifactReads = 0;
  workbenchApi.listProjectArtifacts = async () => { artifactReads++; return []; };
  const reads: string[] = [];
  let resolveRead!: (text: string) => void;
  workbenchApi.readTextFile = (path) => {
    reads.push(path);
    return new Promise<string>((resolve) => { resolveRead = resolve; });
  };
  const { App } = await import("./App.js");
  const { createRoot } = await import("react-dom/client");
  const host = window.document.createElement("div"); window.document.body.append(host);
  const root = createRoot(host);
  const click = async (selector: string, text: string) => {
    const button = [...host.querySelectorAll(selector)].find((entry) => entry.textContent?.includes(text));
    assert.ok(button, text);
    await act(async () => (button as HTMLButtonElement).click());
  };
  try {
    await act(async () => root.render(<App />));
    assert.ok(host.querySelector(".app-shell-v2"));
    assert.equal(host.querySelector(".splash-loader"), null);
    assert.deepEqual(reads, []);
    assert.equal(artifactReads, 0);
    await click(".nav-rail__group-btn", SIDEBAR_MODULES.knowledge);
    assert.ok(host.querySelector(".knowledge-reader"));
    assert.deepEqual(reads, []);
    await click(".nav-rail__group-btn", SIDEBAR_MODULES["content-creation"]);
    assert.ok(host.querySelector(".native-workflow__unavailable"));
    assert.deepEqual(reads, ["/fixture/old-project/content/normalized.md"]);
    assert.equal(artifactReads, 0);
    await click(".nav-rail__group-btn", SIDEBAR_MODULES.knowledge);
    assert.ok(host.querySelector(".knowledge-reader"));
    assert.equal(host.querySelector(".splash-loader"), null);
    await act(async () => resolveRead("延迟到达的旧文稿"));
    assert.deepEqual(reads, ["/fixture/old-project/content/normalized.md"]);
    assert.equal(artifactReads, 0);
  } finally {
    await act(async () => root.unmount());
    workbenchApi.bootstrap = original.bootstrap; workbenchApi.listWorkspaceDirectories = original.directories;
    workbenchApi.readTextFile = original.read; workbenchApi.listProjectArtifacts = original.artifacts;
    workbenchApi.listSkillCatalogs = original.catalogs; conversationApi.list = original.list;
    conversationApi.preferences = original.preferences; conversationApi.savePreferences = original.savePreferences;
    knowledgeApi.workflowRules = original.workflowRules; projectContentApi.list = original.contentList;
    cssHook.deregister();
  }
});
