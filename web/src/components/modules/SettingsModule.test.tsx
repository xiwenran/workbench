import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { workbenchApi } from "../../lib/workbench-api.js";
import { EMPTY_SETTINGS } from "../../lib/presets.js";
import { IntegrationSettingsService } from "@core/integration-settings.js";
import { SettingsStore } from "@core/settings-store.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

test("知发设置使用固定业务空间，不随会话项目选择切换", async () => {
  const hook = registerHooks({ load(url, context, next) {
    return url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : next(url, context);
  } });
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "localhost", port: "3722" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement,
    Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const original = { settings: workbenchApi.getZhifaSettings, check: workbenchApi.testZhifaConnection };
  const settings = await new IntegrationSettingsService(new SettingsStore({ appDataDir: await fs.mkdtemp(path.join(os.tmpdir(), "zhifa-settings-project-")) })).read("zhifa");
  workbenchApi.getZhifaSettings = async () => settings;
  const checked: string[] = [];
  workbenchApi.testZhifaConnection = async (project) => { checked.push(project); return { connected: true }; };
  const { SettingsModule } = await import("./SettingsModule.js");
  const { createRoot } = await import("react-dom/client");
  const host = document.getElementById("root")!, root = createRoot(host);
  const projects = [{ id: "other", name: "其他项目", path: "/other", status: "active" }, { id: "current", name: "当前工作区", path: "/current", status: "active" }];
  const render = async (selectedProjectId: string, available = projects) => {
    const props = { initialIntegration: "zhifa", activeSection: "workspace", selectedProjectId, workspaceDirectories: [], settingsDraft: EMPTY_SETTINGS,
      bootstrap: { settings: { ...EMPTY_SETTINGS, projectRoot: "/current" }, projects: available, tasks: [], groups: [], businessWorkspaces: { publishing: projects[1] } } } as unknown as React.ComponentProps<typeof SettingsModule>;
    await act(async () => root.render(<SettingsModule {...props} />));
  };
  const check = () => { const button = [...host.querySelectorAll("button")].find(button => button.textContent === "检查飞书连接"); assert.ok(button); return button; };
  try {
    await render(""); await act(async () => [...host.querySelectorAll<HTMLElement>(".studio-settings-nav__item")].find(item => item.textContent?.includes("外部连接"))!.click());
    await act(async () => host.querySelector<HTMLElement>('[role="tablist"][aria-label="外部连接设置"] [role="tab"]:nth-child(2)')!.click());
    await act(async () => host.querySelector<HTMLElement>('[role="tablist"][aria-label="飞书用途"] [role="tab"]:nth-child(2)')!.click());
    assert.equal(check().disabled, false);
    assert.doesNotMatch(host.textContent!, /先在工作台选择项目/);
    await act(async () => check().click()); assert.deepEqual(checked, ["current"]);
    await render("other"); await act(async () => check().click()); assert.deepEqual(checked, ["current", "current"]);
    await render("", []); assert.equal(check().disabled, false);
  } finally { await act(async () => root.unmount()); workbenchApi.getZhifaSettings = original.settings; workbenchApi.testZhifaConnection = original.check; hook.deregister(); }
});

test('发布账号直接显示蚁小二已有账号，切换标签保留填写内容', async () => {
  const hook = registerHooks({ load(url, context, next) { return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context); } });
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  const { SettingsModule } = await import('./SettingsModule.js');
  const { createRoot } = await import('react-dom/client');
  const original = { get: workbenchApi.getZhifaSettings, accounts: workbenchApi.listZhifaAccounts };
  const settings = await new IntegrationSettingsService(new SettingsStore({ appDataDir: await fs.mkdtemp(path.join(os.tmpdir(), 'publishing-settings-tabs-')) })).read('zhifa');
  settings.yixiaoer.teamId = 'saved-team';
  settings.yixiaoer.apiKeyConfigured = true;
  workbenchApi.getZhifaSettings = async () => settings;
  const calls: string[] = [];
  workbenchApi.listZhifaAccounts = async project => { calls.push(project); return { accounts: [{ id: 'a1', platformName: '小红书', platformAccountName: '语文账号', aliases: [] }], authorization: { xiaohongshu: [], douyin: [] } }; };
  const root = createRoot(document.getElementById('root')!);
  const project = { id: 'p1', name: '发布管理', path: '/project', status: 'active' };
  const props = { initialIntegration: 'publishing', selectedProjectId: 'p1', activeSection: 'workspace', workspaceDirectories: [], settingsDraft: EMPTY_SETTINGS, bootstrap: { settings: EMPTY_SETTINGS, projects: [project], businessWorkspaces: { publishing: project }, tasks: [], groups: [] } } as unknown as React.ComponentProps<typeof SettingsModule>;
  const button = (text: string) => { const found = [...document.querySelectorAll('button')].find(item => item.textContent === text); assert.ok(found, text); return found as HTMLButtonElement; };
  try {
    await act(async () => root.render(<SettingsModule {...props} />));
    assert.equal(document.querySelector('.studio-settings-nav__item[aria-current="page"] .studio-settings-nav__name')?.textContent, '发布账号');
    assert.deepEqual(calls, ['p1']);
    assert.match(document.body.textContent!, /语文账号/);
    assert.doesNotMatch(document.body.textContent!, /登记账号|小红书真实账号 ID/);
    await act(async () => button('连接设置').click());
    const input = document.querySelector<HTMLInputElement>('[aria-label="Team ID"]')!;
    assert.equal(input.value, 'saved-team');
    assert.equal(document.querySelector('input[aria-label="蚁小二 API Key"]')?.getAttribute('placeholder'), '已保存，填写可替换');
    await act(async () => button('蚁小二账号').click());
    await act(async () => button('连接设置').click());
    assert.equal(document.querySelector('[aria-label="Team ID"]'), input);
    assert.equal(input.value, 'saved-team');
    workbenchApi.listZhifaAccounts = async () => { throw new Error('账号服务不可达'); };
    await act(async () => button('蚁小二账号').click());
    await act(async () => button('刷新').click());
    assert.match(document.body.textContent!, /账号服务不可达/);
    assert.doesNotMatch(document.body.textContent!, /语文账号|当前没有返回账号/);
  } finally { await act(async () => root.unmount()); workbenchApi.getZhifaSettings = original.get; workbenchApi.listZhifaAccounts = original.accounts; hook.deregister(); }
});


test('发布账号设置隐藏比特入口，打开设置不请求既有比特绑定', async () => {
  const hook = registerHooks({ load(url, context, next) { return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context); } });
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, 'location', { configurable: true, value: { protocol: 'http:', hostname: 'localhost', port: '3722' } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  const { publishingWorkspaceApi } = await import('../../lib/publishing-workspace-api.js');
  const { assistanceApi } = await import('../../lib/publishing-assistance-api.js');
  const { SettingsModule } = await import('./SettingsModule.js');
  const { createRoot } = await import('react-dom/client');
  const original = { get: workbenchApi.getZhifaSettings, accounts: workbenchApi.listZhifaAccounts, read: publishingWorkspaceApi.read, mutate: publishingWorkspaceApi.mutate, suggestions: assistanceApi.read };
  const settings = await new IntegrationSettingsService(new SettingsStore({ appDataDir: await fs.mkdtemp(path.join(os.tmpdir(), 'bit-settings-entry-')) })).read('zhifa');
  workbenchApi.getZhifaSettings = async () => settings;
  workbenchApi.listZhifaAccounts = async () => ({ accounts: [], authorization: { xiaohongshu: [], douyin: [] } });
  const reads: string[] = [], writes: string[] = [];
  const sample = (projectId: string) => ({ version: 1 as const, projectId, projectRoot: '/publishing', revision: 1, schedulerRunning: false, accountStates: [], tasks: [],
    bindings: [{ id: 'saved-binding', name: '保留账号', platform: 'xiaohongshu' as const, channel: 'bitbrowser' as const, accountId: 'real-author', connectionId: 'saved-window', enabled: false }] });
  publishingWorkspaceApi.read = async id => { reads.push(id); return sample(id); };
  publishingWorkspaceApi.mutate = async (id, suffix) => { writes.push(suffix); return sample(id); };
  assistanceApi.read = async () => ({ proposals: [] });
  const root = createRoot(document.getElementById('root')!);
  const project = { id: 'publishing-fixed', name: '发布管理', path: '/publishing', status: 'active' };
  const props = { initialIntegration: 'publishing', selectedProjectId: 'unrelated-chat', activeSection: 'workspace', workspaceDirectories: [], settingsDraft: EMPTY_SETTINGS,
    bootstrap: { settings: EMPTY_SETTINGS, projects: [project], businessWorkspaces: { publishing: project }, tasks: [], groups: [] } } as unknown as React.ComponentProps<typeof SettingsModule>;
  try {
    await act(async () => root.render(<SettingsModule {...props} />));
    assert.deepEqual([...document.querySelectorAll('[aria-label="发布账号设置"] [role="tab"]')].map(item => item.textContent),
      ['蚁小二账号', '连接设置', '商品店铺', '商品资料']);
    const navNames = [...document.querySelectorAll('.studio-settings-nav__name')].map(item => item.textContent);
    assert.ok(!navNames.includes('运营数据'));
    assert.deepEqual(reads, []);
    assert.deepEqual(writes, []);
  } finally {
    await act(async () => root.unmount());
    workbenchApi.getZhifaSettings = original.get; workbenchApi.listZhifaAccounts = original.accounts;
    publishingWorkspaceApi.read = original.read; publishingWorkspaceApi.mutate = original.mutate; assistanceApi.read = original.suggestions;
    hook.deregister();
  }
});

test("无头发布模式设置仅显示发布相关三个分组，隐藏商品与桌面设置", async () => {
  const hook = registerHooks({ load(url, context, next) { return url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : next(url, context); } });
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "localhost", port: "3722" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const original = { get: workbenchApi.getZhifaSettings, accounts: workbenchApi.listZhifaAccounts };
  const settings = await new IntegrationSettingsService(new SettingsStore({ appDataDir: await fs.mkdtemp(path.join(os.tmpdir(), "zhifa-publish-mode-")) })).read("zhifa");
  workbenchApi.getZhifaSettings = async () => settings;
  workbenchApi.listZhifaAccounts = async () => ({ accounts: [], authorization: { xiaohongshu: [], douyin: [] } });
  const { SettingsModule } = await import("./SettingsModule.js");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById('root')!);
  const project = { id: 'publishing-fixed', name: '发布管理', path: '/publishing', status: 'active' };
  const props = {
    selectedProjectId: '', activeSection: 'workspace', workspaceDirectories: [], settingsDraft: EMPTY_SETTINGS,
    bootstrap: { publishServerMode: true, hostLabel: 'cloud-oracle', managedCodex: false, settings: EMPTY_SETTINGS, projects: [project], businessWorkspaces: { publishing: project }, tasks: [], groups: [] }
  } as unknown as React.ComponentProps<typeof SettingsModule>;
  try {
    await act(async () => root.render(<SettingsModule {...props} />));
    assert.deepEqual([...document.querySelectorAll('.studio-settings-nav__name')].map(item => item.textContent), ['蚁小二与账号', '飞书发布表格', '排期与主机']);
    assert.deepEqual([...document.querySelectorAll('[aria-label="发布账号设置"] [role="tab"]')].map(item => item.textContent), ['蚁小二账号', '连接设置']);
  } finally {
    await act(async () => root.unmount());
    workbenchApi.getZhifaSettings = original.get; workbenchApi.listZhifaAccounts = original.accounts;
    hook.deregister();
  }
});
