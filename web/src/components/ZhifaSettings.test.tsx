import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { ZhifaSettings } from "./ZhifaSettings.js";
import { workbenchApi } from "../lib/workbench-api.js";
import type { ZhifaSettings as Settings, ZhifaSettingsPatch } from "@core/integration-settings-types.js";
import type { ZhifaWorkspaceState, ZhifaMusicItem, ZhifaMusicLibrary } from "@core/zhifa-integration-types.js";

function defaultZhifaSettings(): Settings {
  return {
    yixiaoer: { teamId: "", clientId: "", apiKeyConfigured: false },
    feishu: { appId: "", appSecretConfigured: false, appTokenConfigured: false, tableId: "", wikiUrl: "", tables: { xiaohongshu: { tableId: "", appTokenConfigured: false }, douyin: { tableId: "", appTokenConfigured: false } } },
    schedule: { periods: [{ startTime: "06:00", endTime: "22:00", intervalMinutes: 30 }], isMasterPublisher: false },
    defaultMusic: null,
    aiWriting: { enabled: false, provider: "openai", apiBaseUrl: "", apiKeyConfigured: false, model: "" },
    capabilities: { secretStorage: true, publisherControl: true, remoteAccounts: true, musicValidation: true, backup: true, agentInstall: true },
  };
}

test("知发设置保留原分组，普通保存剔除密钥状态，未接入动作禁用", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const settings: Settings = { yixiaoer: { teamId: "example-team", clientId: "", apiKeyConfigured: false }, feishu: { appId: "example-app", appSecretConfigured: false, appTokenConfigured: false, tableId: "example-table", wikiUrl: "", tables: { xiaohongshu: { tableId: "", appTokenConfigured: false }, douyin: { tableId: "", appTokenConfigured: false } } }, schedule: { periods: [{ startTime: "06:00", endTime: "22:00", intervalMinutes: 30 }], isMasterPublisher: false }, defaultMusic: null, aiWriting: { enabled: false, provider: "openai", apiBaseUrl: "", apiKeyConfigured: false, model: "" }, capabilities: { secretStorage: false, publisherControl: false, remoteAccounts: false, musicValidation: false, backup: false, agentInstall: false } };
  const original = { get: workbenchApi.getZhifaSettings, patch: workbenchApi.updateZhifaSettings };
  let patch: ZhifaSettingsPatch | undefined;
  workbenchApi.getZhifaSettings = async () => settings;
  workbenchApi.updateZhifaSettings = async (value) => { patch = value; return settings; };
  const root = createRoot(document.getElementById("root")!);
  const button = (text: string) => { const result = [...document.querySelectorAll("button")].find((entry) => entry.textContent === text); assert.ok(result, text); return result as HTMLButtonElement; };
  try {
    await act(async () => root.render(<ZhifaSettings />));
    assert.equal(document.querySelectorAll(".zf-settings-tabs button").length, 8);
    assert.ok((document.querySelector('[aria-label="App Secret"]') as HTMLInputElement).disabled);
    await act(async () => button("保存飞书配置").click());
    assert.equal(patch?.feishu?.appId, "example-app");
    assert.ok(!JSON.stringify(patch).includes("Configured")); assert.ok(!JSON.stringify(patch).includes("appSecret")); assert.ok(!JSON.stringify(patch).includes("appToken"));
    await act(async () => button("账号授权").click()); assert.ok(button("刷新账号状态").disabled);
    assert.equal(document.querySelector('[aria-label="蚁小二 API Key"]'), null);
    await act(async () => root.render(<ZhifaSettings part="yixiaoer" />));
    assert.ok((document.querySelector('[aria-label="蚁小二 API Key"]') as HTMLInputElement).disabled);
    await act(async () => button("保存蚁小二连接").click()); assert.deepEqual(patch, { yixiaoer: { teamId: "example-team", clientId: "" } });
    await act(async () => root.render(<ZhifaSettings />));
    await act(async () => button("定时任务").click());
    assert.equal((document.querySelector('input[type="checkbox"]') as HTMLInputElement).disabled, false);
    await act(async () => button("保存更改").click()); assert.equal((patch as ZhifaSettingsPatch | undefined)?.schedule?.isMasterPublisher, false);
    await act(async () => button("默认音乐").click()); assert.ok(button("选择").disabled);
    assert.equal([...document.querySelectorAll("button")].some(entry => ["AI 写作", "测试写作"].includes(entry.textContent || "")), false);
    await act(async () => button("Agent 技能").click()); assert.ok(button("打开技能管理").disabled);
    await act(async () => button("云端助手").click()); assert.ok(document.querySelector('[aria-label="云端发布助手安装"]'));
    await act(async () => button("数据与备份").click()); assert.ok((document.querySelector('[aria-label="恢复项目工作草稿"]') as HTMLInputElement).disabled);
    assert.equal(document.querySelector("h1"), null);
  } finally { await act(async () => root.unmount()); workbenchApi.getZhifaSettings = original.get; workbenchApi.updateZhifaSettings = original.patch; }
});

test("设置连接检查只用已保存配置，选音乐先验证再由用户保存", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 }); Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 10, top: 10, right: 210, bottom: 46, width: 200, height: 36, x: 10, y: 10, toJSON() {} });
  const settings = defaultZhifaSettings();
  const original = { get: workbenchApi.getZhifaSettings, test: workbenchApi.testZhifaConnection, accounts: workbenchApi.listZhifaAccounts, library: workbenchApi.getZhifaMusicLibrary, validate: workbenchApi.validateZhifaMusic, patch: workbenchApi.updateZhifaSettings };
  const checks: string[] = []; let validations = 0; let saved: ZhifaSettingsPatch | undefined;
  workbenchApi.getZhifaSettings = async () => settings;
  workbenchApi.testZhifaConnection = async (projectId, target) => { assert.equal(projectId, "sample-project"); checks.push(target); return { connected: true }; };
  workbenchApi.listZhifaAccounts = async () => ({ accounts: [{ id: "sample-account", platformName: "douyin", platformAccountName: "抖音测试号", aliases: [] }], authorization: { xiaohongshu: [], douyin: [] } });
  workbenchApi.getZhifaMusicLibrary = async () => ({ list: [{ id: "sample-music", text: "合成测试音乐" }], nextPage: null });
  workbenchApi.validateZhifaMusic = async () => { validations++; return { valid: true }; };
  workbenchApi.updateZhifaSettings = async patch => { saved = patch; return { ...settings, defaultMusic: patch.defaultMusic ?? null }; };
  const root = createRoot(document.getElementById("root")!);
  const button = (text: string) => { const value = [...document.querySelectorAll("button")].find(node => node.textContent === text); assert.ok(value, text); return value as HTMLButtonElement; };
  try {
    await act(async () => root.render(<ZhifaSettings projectId="sample-project" />));
    await act(async () => button("检查飞书连接").click()); assert.deepEqual(checks, ["feishu"]);
    await act(async () => root.render(<ZhifaSettings projectId="sample-project" part="yixiaoer" />)); await act(async () => button("检查蚁小二连接").click()); assert.deepEqual(checks, ["feishu", "yixiaoer"]);
    await act(async () => root.render(<ZhifaSettings projectId="sample-project" />));
    await act(async () => button("默认音乐").click()); await act(async () => button("选择").click());
    assert.ok(document.querySelector('.zf-music-modal'));
    await act(async () => button("选择账号").click()); await act(async () => button("抖音测试号").click());
    await act(async () => button("搜索").click()); await act(async () => button("使用").click());
    assert.equal(validations, 1); assert.equal(saved, undefined);
    await act(async () => button("保存").click()); assert.deepEqual(saved, { defaultMusic: { id: "sample-music", text: "合成测试音乐" } });
  } finally { await act(async () => root.unmount()); workbenchApi.getZhifaSettings = original.get; workbenchApi.testZhifaConnection = original.test; workbenchApi.listZhifaAccounts = original.accounts; workbenchApi.getZhifaMusicLibrary = original.library; workbenchApi.validateZhifaMusic = original.validate; workbenchApi.updateZhifaSettings = original.patch; }
});

test("工作草稿恢复限定同项目并先确认，版本冲突不重试且仅成功发送刷新事件", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const settings = defaultZhifaSettings();
  const state: ZhifaWorkspaceState = { schemaVersion: 1, sourceIds: [], activeTopic: "", selectedNoteKey: "", accounts: [], windows: [], intervalMin: 30, startDate: "2026-10-17", assignments: {}, topicOverrides: {}, noteDrafts: {} };
  const original = { get: workbenchApi.getZhifaSettings, read: workbenchApi.getZhifaWorkspaceState, save: workbenchApi.saveZhifaWorkspaceState };
  let saves = 0; let conflict = false; const events: unknown[] = [];
  window.addEventListener("tuyan:zhifa-workspace-restored", (event: Event) => events.push((event as CustomEvent).detail));
  workbenchApi.getZhifaSettings = async () => settings;
  workbenchApi.getZhifaWorkspaceState = async () => ({ revision: 4, state });
  workbenchApi.saveZhifaWorkspaceState = async (projectId, revision, restored) => { saves++; assert.equal(projectId, "sample-project"); assert.equal(revision, 4); if (conflict) throw new Error("工作草稿版本已变化，请重新读取。"); return { revision: 5, state: restored }; };
  const root = createRoot(document.getElementById("root")!);
  const button = (text: string) => { const value = [...document.querySelectorAll("button")].find(node => node.textContent === text); assert.ok(value, text); return value as HTMLButtonElement; };
  const chooseBackup = async (projectId: string) => {
    const input = document.querySelector('[aria-label="恢复项目工作草稿"]') as HTMLInputElement;
    const file = new File([JSON.stringify({ format: "tuyan.zhifa.workspace", version: 1, projectId, state })], "synthetic-workspace.json", { type: "application/json" });
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await act(async () => input.dispatchEvent(new window.Event("change", { bubbles: true })));
  };
  try {
    await act(async () => root.render(<ZhifaSettings projectId="sample-project" />)); await act(async () => button("数据与备份").click());
    await chooseBackup("other-project"); assert.equal(saves, 0); assert.match(document.body.textContent!, /不属于当前项目/);
    await chooseBackup("sample-project"); assert.equal(saves, 0); assert.ok(document.querySelector('[aria-label="恢复项目工作草稿"]'));
    await act(async () => button("确认恢复工作草稿").click()); assert.equal(saves, 1); assert.deepEqual(events, [{ projectId: "sample-project", revision: 5 }]);
    conflict = true; await chooseBackup("sample-project"); await act(async () => button("确认恢复工作草稿").click()); assert.equal(saves, 2); assert.equal(events.length, 1);
    assert.match(document.body.textContent!, /工作草稿版本已变化/); assert.equal([...document.querySelectorAll("button")].some(node => node.textContent === "确认恢复工作草稿"), false);
  } finally { await act(async () => root.unmount()); workbenchApi.getZhifaSettings = original.get; workbenchApi.getZhifaWorkspaceState = original.read; workbenchApi.saveZhifaWorkspaceState = original.save; }
});

async function hotMusicFixture() {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 }); Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 10, top: 10, right: 210, bottom: 46, width: 200, height: 36, x: 10, y: 10, toJSON() {} });
  const settings = defaultZhifaSettings();
  const original = { get: workbenchApi.getZhifaSettings, accounts: workbenchApi.listZhifaAccounts, categories: workbenchApi.getZhifaMusicCategories, library: workbenchApi.getZhifaMusicLibrary, validate: workbenchApi.validateZhifaMusic, patch: workbenchApi.updateZhifaSettings };
  workbenchApi.getZhifaSettings = async () => settings;
  workbenchApi.listZhifaAccounts = async () => ({ accounts: ["账号甲", "账号乙"].map((name, index) => ({ id: `account-${index}`, platformName: "douyin", platformAccountName: name, aliases: [] })), authorization: { xiaohongshu: [], douyin: [] } });
  workbenchApi.getZhifaMusicCategories = async () => [{ yixiaoerId: "from-api-hot", yixiaoerName: "热门榜" }];
  workbenchApi.getZhifaMusicLibrary = async () => ({ list: [], nextPage: null });
  const root = createRoot(document.getElementById("root")!);
  const button = (label: string) => { const value = [...document.querySelectorAll("button")].find(node => node.textContent === label); assert.ok(value, label); return value as HTMLButtonElement; };
  const click = async (label: string) => { await act(async () => button(label).click()); };
  const choose = async (label = "账号甲") => { const selected = document.querySelector('[aria-label="抖音账号"]'); assert.ok(selected); await act(async () => (selected as HTMLButtonElement).click()); await click(label); };
  await act(async () => root.render(<ZhifaSettings projectId="project-A" />)); await click("默认音乐");
  const open = async () => { await click("选择"); await click("热门榜"); await choose(); };
  const close = async () => { await act(async () => root.unmount()); workbenchApi.getZhifaSettings = original.get; workbenchApi.listZhifaAccounts = original.accounts; workbenchApi.getZhifaMusicCategories = original.categories; workbenchApi.getZhifaMusicLibrary = original.library; workbenchApi.validateZhifaMusic = original.validate; workbenchApi.updateZhifaSettings = original.patch; };
  return { window, root, button, click, choose, open, close };
}

test("热门榜使用实际分类对与绑定分页，选曲验证后仍须明确保存", async () => {
  const f = await hotMusicFixture(); const queries: unknown[] = []; let categoryCalls = 0; let validations = 0; let saved: unknown;
  workbenchApi.getZhifaMusicCategories = async () => { categoryCalls++; return [{ yixiaoerId: "recommend", yixiaoerName: "推荐" }, { yixiaoerId: "real-hot-id", yixiaoerName: "热门榜" }]; };
  workbenchApi.getZhifaMusicLibrary = async (projectId, accountId, input) => { queries.push({ projectId, accountId, input }); return input?.nextPage ? { list: [{ yixiaoerId: "song-1", yixiaoerName: "曲一" }, { yixiaoerId: "song-2", yixiaoerName: "曲二" }], nextPage: null } : { list: [{ yixiaoerId: "song-1", yixiaoerName: "曲一" }], nextPage: "opaque:+/==" }; };
  workbenchApi.validateZhifaMusic = async () => { validations++; return { valid: true }; };
  workbenchApi.updateZhifaSettings = async patch => { saved = patch; return await workbenchApi.getZhifaSettings(); };
  try {
    await f.open(); await f.click("查看热门榜"); await f.click("加载更多");
    assert.equal(categoryCalls, 1); assert.deepEqual(queries, [{ projectId: "project-A", accountId: "account-0", input: { categoryId: "real-hot-id", categoryName: "热门榜" } }, { projectId: "project-A", accountId: "account-0", input: { categoryId: "real-hot-id", categoryName: "热门榜", nextPage: "opaque:+/==" } }]);
    assert.equal([...document.querySelectorAll("button")].filter(b => b.textContent === "使用").length, 2);
    await f.click("使用"); assert.equal(validations, 1); assert.equal(saved, undefined);
    await f.click("保存"); assert.deepEqual(saved, { defaultMusic: { id: "song-1", text: "曲一" } });
  } finally { await f.close(); }
});

test("页内音乐选择离开当前设置分组时取消读取，晚响应不恢复选择区", async () => {
  const f = await hotMusicFixture(); let signal: AbortSignal | undefined;
  let finish!: (items: ZhifaMusicItem[]) => void;
  workbenchApi.getZhifaMusicCategories = (_project, _account, value) => { signal = value; return new Promise(resolve => { finish = resolve; }); };
  try {
    await f.open(); await f.click("查看热门榜"); await f.click("Agent 技能");
    assert.equal(signal?.aborted, true);
    await act(async () => finish([{ yixiaoerId: "late", yixiaoerName: "热门榜" }]));
    await f.click("默认音乐"); assert.equal(document.querySelector('[aria-label="音乐选择"]'), null);
  } finally { await f.close(); }
});

test("热门榜缺失/坏结构/HTTP失败明确报错，不降级关键词搜索", async () => {
  const f = await hotMusicFixture(); let libraryCalls = 0;
  workbenchApi.getZhifaMusicLibrary = async () => { libraryCalls++; return { list: [], nextPage: null }; };
  try {
    await f.open(); workbenchApi.getZhifaMusicCategories = async () => [{ yixiaoerId: "recommend", yixiaoerName: "推荐" }];
    await f.click("查看热门榜"); assert.match(document.body.textContent!, /未取得可用热门榜/); assert.equal(libraryCalls, 0);
    workbenchApi.getZhifaMusicCategories = async () => ({ invalid: true }) as unknown as ZhifaMusicItem[];
    await f.click("查看热门榜"); assert.match(document.body.textContent!, /分类格式异常/); assert.equal(libraryCalls, 0);
    workbenchApi.getZhifaMusicCategories = async () => { throw new Error("音乐服务请求失败（HTTP 401），请检查蚁小二连接。"); };
    await f.click("查看热门榜"); assert.match(document.body.textContent!, /HTTP 401/); assert.equal(libraryCalls, 0);
  } finally { await f.close(); }
});

test("热门榜取消/模式账号项目切换隔离晚响应，分页不能跨查询复用", async () => {
  const f = await hotMusicFixture(); let resolveCategories!: (value: ZhifaMusicItem[]) => void; let categorySignal: AbortSignal | undefined; let libraryCalls = 0;
  workbenchApi.getZhifaMusicCategories = (_project, _account, signal) => { categorySignal = signal; return new Promise(resolve => { resolveCategories = resolve; }); };
  workbenchApi.getZhifaMusicLibrary = async () => { libraryCalls++; return { list: [{ id: "stale", text: "旧歌" }], nextPage: "old-page" }; };
  try {
    await f.open(); await f.click("查看热门榜"); await f.click("取消"); assert.equal(categorySignal?.aborted, true);
    await act(async () => resolveCategories([{ yixiaoerId: "hot", yixiaoerName: "热门榜" }])); assert.equal(libraryCalls, 0); assert.doesNotMatch(document.body.textContent!, /旧歌/);
    workbenchApi.getZhifaMusicCategories = async () => [{ yixiaoerId: "hot", yixiaoerName: "热门榜" }];
    let resolveLibrary!: (value: ZhifaMusicLibrary) => void; let librarySignal: AbortSignal | undefined;
    workbenchApi.getZhifaMusicLibrary = (_project, _account, _input, signal) => { librarySignal = signal; return new Promise(resolve => { resolveLibrary = resolve; }); };
    await f.open(); await f.click("查看热门榜"); await f.click("搜索音乐"); assert.equal(librarySignal?.aborted, true);
    await act(async () => resolveLibrary({ list: [{ id: "stale", text: "旧歌" }], nextPage: "old-page" })); assert.doesNotMatch(document.body.textContent!, /旧歌/); assert.equal([...document.querySelectorAll("button")].some(b => b.textContent === "加载更多"), false);
    await f.click("选择"); await f.click("热门榜"); await f.click("查看热门榜"); await f.choose("账号乙"); assert.equal(librarySignal?.aborted, true);
    await act(async () => resolveLibrary({ list: [{ id: "stale", text: "旧账号歌曲" }], nextPage: "old-account-token" })); assert.doesNotMatch(document.body.textContent!, /旧账号歌曲/);
    await f.click("查看热门榜"); await act(async () => f.root.render(<ZhifaSettings projectId="project-B" />)); assert.equal(librarySignal?.aborted, true);
    await act(async () => resolveLibrary({ list: [{ id: "stale", text: "旧项目歌曲" }], nextPage: "old-project-token" })); assert.doesNotMatch(document.body.textContent!, /旧项目歌曲/);
    workbenchApi.getZhifaMusicLibrary = async () => ({ list: [{ id: "candidate", text: "待校验音乐" }], nextPage: null });
    let resolveValidation!: (value: { valid: boolean }) => void; let validationSignal: AbortSignal | undefined;
    workbenchApi.validateZhifaMusic = (_project, _account, _music, signal) => { validationSignal = signal; return new Promise(resolve => { resolveValidation = resolve; }); };
    await f.open(); await f.click("查看热门榜"); await f.click("使用"); await f.click("取消"); assert.equal(validationSignal?.aborted, true);
    await act(async () => resolveValidation({ valid: true })); assert.equal(f.button("保存").disabled, true);
  } finally { await f.close(); }
});

test("会话与数据·导入备份分块：项目工作草稿同样先核对再确认", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const settings = defaultZhifaSettings();
  const state: ZhifaWorkspaceState = { schemaVersion: 1, sourceIds: [], activeTopic: "", selectedNoteKey: "", accounts: [], windows: [], intervalMin: 30, startDate: "2026-10-17", assignments: {}, topicOverrides: {}, noteDrafts: {} };
  const original = { get: workbenchApi.getZhifaSettings, read: workbenchApi.getZhifaWorkspaceState, save: workbenchApi.saveZhifaWorkspaceState };
  let saves = 0; let conflict = false; const events: unknown[] = [];
  window.addEventListener("tuyan:zhifa-workspace-restored", (event: Event) => events.push((event as CustomEvent).detail));
  workbenchApi.getZhifaSettings = async () => settings;
  workbenchApi.getZhifaWorkspaceState = async () => ({ revision: 4, state });
  workbenchApi.saveZhifaWorkspaceState = async (projectId, revision, restored) => { saves++; assert.equal(projectId, "sample-project"); assert.equal(revision, 4); if (conflict) throw new Error("工作草稿版本已变化，请重新读取。"); return { revision: 5, state: restored }; };
  const root = createRoot(document.getElementById("root")!);
  const button = (text: string) => { const value = [...document.querySelectorAll("button")].find(node => node.textContent === text); assert.ok(value, text); return value as HTMLButtonElement; };
  const chooseBackup = async (projectId: string) => {
    const input = document.querySelector('[aria-label="恢复项目工作草稿"]') as HTMLInputElement;
    const file = new File([JSON.stringify({ format: "tuyan.zhifa.workspace", version: 1, projectId, state })], "synthetic-workspace.json", { type: "application/json" });
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await act(async () => input.dispatchEvent(new window.Event("change", { bubbles: true })));
  };
  try {
    await act(async () => root.render(<ZhifaSettings projectId="sample-project" part="draftImport" />));
    await chooseBackup("other-project"); assert.equal(saves, 0); assert.match(document.body.textContent!, /不属于当前项目/);
    await chooseBackup("sample-project"); assert.equal(saves, 0); assert.ok(document.querySelector('[aria-label="恢复项目工作草稿"]'));
    await act(async () => button("确认恢复工作草稿").click()); assert.equal(saves, 1); assert.deepEqual(events, [{ projectId: "sample-project", revision: 5 }]);
    conflict = true; await chooseBackup("sample-project"); await act(async () => button("确认恢复工作草稿").click()); assert.equal(saves, 2); assert.equal(events.length, 1);
    assert.match(document.body.textContent!, /工作草稿版本已变化/); assert.equal([...document.querySelectorAll("button")].some(node => node.textContent === "确认恢复工作草稿"), false);
  } finally { await act(async () => root.unmount()); workbenchApi.getZhifaSettings = original.get; workbenchApi.getZhifaWorkspaceState = original.read; workbenchApi.saveZhifaWorkspaceState = original.save; }
});
