import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import type { CodexAccountStatus } from "@core/codex-account-types.js";
import type { BootstrapState } from "./shared/contracts.js";
import { codexAccountApi } from "./lib/codex-account-api.js";
import { conversationApi } from "./lib/conversation-api.js";
import { workbenchApi } from "./lib/workbench-api.js";
import { EMPTY_SETTINGS } from "./lib/presets.js";
import { knowledgeApi } from "./lib/knowledge-api.js";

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
    skills: conversationApi.skills, registrations: conversationApi.skillRegistrations,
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
  workbenchApi.bootstrap = async () => ({
    managedCodex: true,
    settings: { ...EMPTY_SETTINGS, projectRoot: "/workspace/project" },
    projects: [], groups: [], extensions: [], tasks: [],
    environment: { providers: { items: [] }, imageProviders: { items: [] } }
  } as unknown as BootstrapState);
  workbenchApi.listWorkspaceDirectories = async () => [];
  conversationApi.list = async () => ({ threads: [], nextCursor: null });
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [] });
  conversationApi.savePreferences = async (input) => input;
  const skillReads: string[] = [];
  conversationApi.skills = async (cwd) => { skillReads.push(cwd); return { cwd, skills: [], errors: [] }; };
  conversationApi.skillRegistrations = async () => ({ registrations: [] });
  knowledgeApi.workflowRules = async () => ({ rules: [] });
  let resolveStatus!: (status: CodexAccountStatus) => void;
  let rejectStatus!: (cause: Error) => void;
  let emitStatus!: (status: CodexAccountStatus) => void;
  codexAccountApi.status = () => new Promise((resolve, reject) => { resolveStatus = resolve; rejectStatus = reject; });
  codexAccountApi.subscribe = (onStatus) => { emitStatus = onStatus; return () => {}; };
  const ready = {
    state: "ready", preference: null, imageGeneration: "available",
    models: [{ model: "m", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: ["medium"] }]
  } as unknown as CodexAccountStatus;
  const { App } = await import("./App.js");
  const { createRoot } = await import("react-dom/client");
  const host = window.document.createElement("div");
  window.document.body.append(host);
  let root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    assert.match(host.textContent ?? "", /正在确认 AI 连接/);
    assert.doesNotMatch(host.textContent ?? "", /请先登录 ChatGPT|设置账号|服务已配置/);
    assert.equal(host.querySelectorAll(".nav-rail__dot.is-on").length, 0);
    await act(async () => resolveStatus(ready));
    assert.match(host.textContent ?? "", /服务已配置/);
    assert.doesNotMatch(host.textContent ?? "", /正在确认 AI 连接|请先登录 ChatGPT/);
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
    assert.doesNotMatch(host.textContent ?? "", /请先登录 ChatGPT|正在确认 AI 连接/);
    const skillsNav = [...host.querySelectorAll(".nav-rail__group-btn")].find((button) => button.textContent?.includes("技能管理"));
    assert.ok(skillsNav);
    await act(async () => (skillsNav as HTMLButtonElement).click());
    assert.ok(host.querySelector('[aria-label="技能管理"] [aria-label="原生技能清单"]'));
    const skillsPage = host.querySelector('[aria-label="技能管理"]') as HTMLElement;
    assert.ok(skillsPage.classList.contains("studio-settings-main"));
    assert.equal(skillsPage.style.flex, "1");
    assert.equal(skillsPage.style.minHeight, "0");
    assert.equal(skillsPage.querySelector(".studio-settings-main__header h3")?.textContent, "技能管理");
    assert.ok(skillsPage.querySelector(".studio-settings-main__body .native-skills-panel"));
    assert.equal((host.querySelector('[aria-label="技能工作目录"]') as HTMLSelectElement).value, "/workspace/project");
    assert.deepEqual(skillReads, ["/workspace/project"]);
    const knowledgeNav = [...host.querySelectorAll(".nav-rail__group-btn")].find((button) => button.textContent?.includes("知识管理"));
    assert.ok(knowledgeNav);
    await act(async () => (knowledgeNav as HTMLButtonElement).click());
    assert.ok(host.querySelector('[aria-label="知识管理"] .studio-settings-main__body [aria-label="知识规则与流程"]'));
    assert.equal(host.querySelector('[aria-label="知识管理"] h3')?.textContent, "知识管理");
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
    knowledgeApi.workflowRules = original.workflowRules;
    cssHook.deregister();
  }
});
