import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { ZhifaSettings } from "./ZhifaSettings.js";
import { workbenchApi } from "../lib/workbench-api.js";
import type { ZhifaSettings as Settings, ZhifaSettingsPatch } from "@core/integration-settings-types.js";

test("知发设置保留原分组，普通保存剔除密钥状态，未接入动作禁用", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const settings: Settings = { feishu: { appId: "example-app", appSecretConfigured: false, appTokenConfigured: false, tableId: "example-table", wikiUrl: "", tables: { xiaohongshu: { tableId: "", appTokenConfigured: false }, douyin: { tableId: "", appTokenConfigured: false } } }, schedule: { periods: [{ startTime: "06:00", endTime: "22:00", intervalMinutes: 30 }], isMasterPublisher: false }, defaultMusic: null, aiWriting: { enabled: false, provider: "openai", apiBaseUrl: "", apiKeyConfigured: false, model: "" }, capabilities: { secretStorage: false, publisherControl: false, remoteAccounts: false, musicValidation: false, backup: false, agentInstall: false } };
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
    await act(async () => button("定时任务").click());
    assert.ok((document.querySelector('input[type="checkbox"]') as HTMLInputElement).disabled);
    await act(async () => button("保存定时设置").click()); assert.equal(patch?.schedule?.isMasterPublisher, false);
    await act(async () => button("默认音乐").click()); assert.ok(button("选择背景音乐").disabled);
    await act(async () => button("AI 写作").click()); assert.ok(button("测试连接").disabled);
    await act(async () => button("Agent 技能").click()); assert.ok(button("复制 Skill 安装指令").disabled);
    await act(async () => button("数据与备份").click()); assert.ok(button("导入完整数据").disabled);
    assert.equal(document.querySelector("h1"), null);
  } finally { await act(async () => root.unmount()); workbenchApi.getZhifaSettings = original.get; workbenchApi.updateZhifaSettings = original.patch; }
});
