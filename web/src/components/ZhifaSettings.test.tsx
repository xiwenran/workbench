import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { ZhifaSettings } from "./ZhifaSettings.js";
import { workbenchApi } from "../lib/workbench-api.js";
import type { ZhifaSettings as Settings, ZhifaSettingsPatch } from "@core/integration-settings-types.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { IntegrationSettingsService } from "@core/integration-settings.js";
import { SettingsStore } from "@core/settings-store.js";
import type { ZhifaWorkspaceState } from "@core/zhifa-integration-types.js";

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
    assert.equal(document.querySelectorAll(".zf-settings-tabs button").length, 7);
    assert.ok((document.querySelector('[aria-label="App Secret"]') as HTMLInputElement).disabled);
    await act(async () => button("保存飞书配置").click());
    assert.equal(patch?.feishu?.appId, "example-app");
    assert.ok(!JSON.stringify(patch).includes("Configured")); assert.ok(!JSON.stringify(patch).includes("appSecret")); assert.ok(!JSON.stringify(patch).includes("appToken"));
    await act(async () => button("账号授权").click()); assert.ok(button("刷新账号状态").disabled);
    assert.ok((document.querySelector('[aria-label="蚁小二 API Key"]') as HTMLInputElement).disabled);
    await act(async () => button("保存蚁小二连接").click()); assert.deepEqual(patch, { yixiaoer: { teamId: "example-team", clientId: "" } });
    await act(async () => button("定时任务").click());
    assert.equal((document.querySelector('input[type="checkbox"]') as HTMLInputElement).disabled, false);
    await act(async () => button("保存定时设置").click()); assert.equal(patch?.schedule?.isMasterPublisher, false);
    await act(async () => button("默认音乐").click()); assert.ok(button("选择背景音乐").disabled);
    await act(async () => button("AI 写作").click()); assert.ok(button("测试写作").disabled);
    await act(async () => button("Agent 技能").click()); assert.ok(button("打开技能管理").disabled);
    await act(async () => button("数据与备份").click()); assert.ok((document.querySelector('[aria-label="恢复项目工作草稿"]') as HTMLInputElement).disabled);
    assert.equal(document.querySelector("h1"), null);
  } finally { await act(async () => root.unmount()); workbenchApi.getZhifaSettings = original.get; workbenchApi.updateZhifaSettings = original.patch; }
});

test("设置连接检查只用已保存配置，选音乐先验证再由用户保存", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 }); Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 10, top: 10, right: 210, bottom: 46, width: 200, height: 36, x: 10, y: 10, toJSON() {} });
  const store = new SettingsStore({ appDataDir: await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-settings-music-ui-")) });
  const settings = await new IntegrationSettingsService(store).read("zhifa");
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
    await act(async () => button("账号授权").click()); await act(async () => button("检查蚁小二连接").click()); assert.deepEqual(checks, ["feishu", "yixiaoer"]);
    await act(async () => button("默认音乐").click()); await act(async () => button("选择背景音乐").click());
    await act(async () => button("选择账号").click()); await act(async () => button("抖音测试号").click());
    await act(async () => button("搜索与浏览").click()); await act(async () => button("使用这首").click());
    assert.equal(validations, 1); assert.equal(saved, undefined);
    await act(async () => button("保存默认配乐").click()); assert.deepEqual(saved, { defaultMusic: { id: "sample-music", text: "合成测试音乐" } });
  } finally { await act(async () => root.unmount()); workbenchApi.getZhifaSettings = original.get; workbenchApi.testZhifaConnection = original.test; workbenchApi.listZhifaAccounts = original.accounts; workbenchApi.getZhifaMusicLibrary = original.library; workbenchApi.validateZhifaMusic = original.validate; workbenchApi.updateZhifaSettings = original.patch; }
});

test("工作草稿恢复限定同项目并先确认，版本冲突不重试且仅成功发送刷新事件", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const settings = await new IntegrationSettingsService(new SettingsStore({ appDataDir: await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-settings-restore-ui-")) })).read("zhifa");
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
