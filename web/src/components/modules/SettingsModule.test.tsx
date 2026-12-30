import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { workbenchApi } from "../../lib/workbench-api.js";
import { EMPTY_SETTINGS } from "../../lib/presets.js";
import type { ZhifaSettings } from "@core/integration-settings-types.js";

function defaultZhifaSettings(): ZhifaSettings {
  return {
    yixiaoer: { teamId: "", clientId: "", apiKeyConfigured: false },
    feishu: {
      appId: "",
      appSecretConfigured: false,
      appTokenConfigured: false,
      tableId: "",
      wikiUrl: "",
      tables: {
        xiaohongshu: { tableId: "", appTokenConfigured: false },
        douyin: { tableId: "", appTokenConfigured: false },
      },
    },
    schedule: { periods: [{ startTime: "06:00", endTime: "22:00", intervalMinutes: 30 }], isMasterPublisher: false },
    defaultMusic: null,
    aiWriting: { enabled: false, provider: "openai", apiBaseUrl: "", apiKeyConfigured: false, model: "" },
    capabilities: { secretStorage: true, publisherControl: true, remoteAccounts: true, musicValidation: true, backup: true, agentInstall: true },
  };
}

test("发布配置中的飞书表格使用固定业务空间，且不再展示外部连接与外部 Skill 说明", async () => {
  const hook = registerHooks({ load(url, context, next) {
    return url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : next(url, context);
  } });
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "localhost", port: "3722" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement,
    Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const original = { settings: workbenchApi.getZhifaSettings, check: workbenchApi.testZhifaConnection, accounts: workbenchApi.listZhifaAccounts };
  const settings = defaultZhifaSettings();
  workbenchApi.getZhifaSettings = async () => settings;
  workbenchApi.listZhifaAccounts = async () => ({ accounts: [], authorization: { xiaohongshu: [], douyin: [] } });
  const checked: string[] = [];
  workbenchApi.testZhifaConnection = async (project) => { checked.push(project); return { connected: true }; };
  const { SettingsModule } = await import("./SettingsModule.js");
  const { createRoot } = await import("react-dom/client");
  const host = document.getElementById("root")!, root = createRoot(host);
  const projects = [{ id: "other", name: "其他项目", path: "/other", status: "active" }, { id: "current", name: "当前工作区", path: "/current", status: "active" }];
  const render = async (available = projects) => {
    const props = {
      initialIntegration: "publishing" as const,
      settingsDraft: EMPTY_SETTINGS,
      bootstrap: { settings: { ...EMPTY_SETTINGS, projectRoot: "/current" }, projects: available, tasks: [], groups: [], businessWorkspaces: { publishing: projects[1] } },
      onSettingsChange: () => {},
      onPickProjectDirectory: async () => {},
      onSaveSettings: () => {},
    } as unknown as React.ComponentProps<typeof SettingsModule>;
    await act(async () => root.render(<SettingsModule {...props} />));
  };
  const check = () => { const button = [...host.querySelectorAll("button")].find(button => button.textContent === "检查飞书连接"); assert.ok(button); return button; };
  try {
    await render();
    assert.doesNotMatch(host.textContent!, /外部连接|外部 Skill 协作说明/);
    await act(async () => host.querySelector<HTMLElement>('[role="tablist"][aria-label="发布配置"] [role="tab"]:nth-child(3)')!.click());
    assert.equal(check().disabled, false);
    assert.doesNotMatch(host.textContent!, /先在工作台选择项目/);
    await act(async () => check().click()); assert.deepEqual(checked, ["current"]);
    await render([]); assert.equal(check().disabled, false);
  } finally { await act(async () => root.unmount()); workbenchApi.getZhifaSettings = original.settings; workbenchApi.testZhifaConnection = original.check; workbenchApi.listZhifaAccounts = original.accounts; hook.deregister(); }
});

test("发布配置分区包含发布账号、渠道连接与飞书表格三个页签，切换保留已填内容", async () => {
  const hook = registerHooks({ load(url, context, next) { return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context); } });
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  const { SettingsModule } = await import('./SettingsModule.js');
  const { createRoot } = await import('react-dom/client');
  const original = { get: workbenchApi.getZhifaSettings, accounts: workbenchApi.listZhifaAccounts };
  const settings = defaultZhifaSettings();
  settings.yixiaoer.teamId = 'saved-team';
  settings.yixiaoer.apiKeyConfigured = true;
  workbenchApi.getZhifaSettings = async () => settings;
  const calls: string[] = [];
  workbenchApi.listZhifaAccounts = async project => { calls.push(project); return { accounts: [{ id: 'a1', platformName: '小红书', platformAccountName: '语文账号', aliases: [] }], authorization: { xiaohongshu: [], douyin: [] } }; };
  const root = createRoot(document.getElementById('root')!);
  const project = { id: 'p1', name: '发布管理', path: '/project', status: 'active' };
  const props = {
    initialIntegration: 'publishing' as const,
    settingsDraft: EMPTY_SETTINGS,
    bootstrap: { settings: EMPTY_SETTINGS, projects: [project], businessWorkspaces: { publishing: project }, tasks: [], groups: [] },
    onSettingsChange: () => {},
    onPickProjectDirectory: async () => {},
    onSaveSettings: () => {},
  } as unknown as React.ComponentProps<typeof SettingsModule>;
  const button = (text: string) => { const found = [...document.querySelectorAll('button')].find(item => item.textContent === text); assert.ok(found, text); return found as HTMLButtonElement; };
  try {
    await act(async () => root.render(<SettingsModule {...props} />));
    assert.equal(document.querySelector('.studio-settings-nav__item[aria-current="page"] .studio-settings-nav__name')?.textContent, '发布配置');
    const tabLabels = [...document.querySelectorAll('[role="tablist"][aria-label="发布配置"] [role="tab"]')].map(node => node.textContent);
    assert.deepEqual(tabLabels, ['发布账号', '渠道连接', '飞书表格']);
    assert.deepEqual(calls, ['p1']);
    assert.match(document.body.textContent!, /语文账号/);
    await act(async () => button('渠道连接').click());
    const input = document.querySelector<HTMLInputElement>('[aria-label="Team ID"]')!;
    assert.equal(input.value, 'saved-team');
    await act(async () => button('发布账号').click());
    await act(async () => button('渠道连接').click());
    assert.equal(document.querySelector('[aria-label="Team ID"]'), input);
    assert.equal(input.value, 'saved-team');
    workbenchApi.listZhifaAccounts = async () => { throw new Error('账号服务不可达'); };
    await act(async () => button('发布账号').click());
    await act(async () => button('刷新').click());
    assert.match(document.body.textContent!, /账号服务不可达/);
  } finally { await act(async () => root.unmount()); workbenchApi.getZhifaSettings = original.get; workbenchApi.listZhifaAccounts = original.accounts; hook.deregister(); }
});

test("常规桌面模式精确展示 4 大纯业务设置分区且首屏展示侧栏导航与数据目录，无头发布模式仅展示 3 个发布分区", async () => {
  const hook = registerHooks({ load(url, context, next) { return url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : next(url, context); } });
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "localhost", port: "3722" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const original = { get: workbenchApi.getZhifaSettings, accounts: workbenchApi.listZhifaAccounts };
  workbenchApi.getZhifaSettings = async () => defaultZhifaSettings();
  workbenchApi.listZhifaAccounts = async () => ({ accounts: [], authorization: { xiaohongshu: [], douyin: [] } });
  const { SettingsModule } = await import("./SettingsModule.js");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById('root')!);
  const project = { id: 'publishing-fixed', name: '发布管理', path: '/publishing', status: 'active' };
  try {
    await act(async () => root.render(<SettingsModule
      settingsDraft={EMPTY_SETTINGS}
      sidebarNavigation={{ hiddenModules: new Set(), saving: false, error: "", onChange: () => {} }}
      bootstrap={{ publishServerMode: false, settings: EMPTY_SETTINGS, projects: [project], businessWorkspaces: { publishing: project }, tasks: [], groups: [] } as never}
      onSettingsChange={() => {}} onPickProjectDirectory={async () => {}} onSaveSettings={() => {}}
    />));
    assert.deepEqual([...document.querySelectorAll('.studio-settings-nav__name')].map(item => item.textContent),
      ['常规与导航', '发布配置', '制作与排期', '关于与更新']);
    assert.equal(document.querySelector('.studio-settings-nav__item[aria-current="page"] .studio-settings-nav__name')?.textContent, '常规与导航');
    assert.match(document.body.textContent!, /侧栏导航显示/);
    assert.match(document.body.textContent!, /数据与默认导出目录/);
    assert.doesNotMatch(document.body.textContent!, /项目文件夹|新建项目|登记已有文件夹|外部连接/);
    assert.ok(document.querySelector('.studio-settings-save'));

    await act(async () => root.render(<SettingsModule
      settingsDraft={EMPTY_SETTINGS}
      bootstrap={{ publishServerMode: true, hostLabel: 'cloud-oracle', settings: EMPTY_SETTINGS, projects: [project], businessWorkspaces: { publishing: project }, tasks: [], groups: [] } as never}
      onSettingsChange={() => {}} onPickProjectDirectory={async () => {}} onSaveSettings={() => {}}
    />));
    assert.deepEqual([...document.querySelectorAll('.studio-settings-nav__name')].map(item => item.textContent),
      ['发布账号', '飞书发布表格', '排期与主机']);
  } finally {
    await act(async () => root.unmount());
    workbenchApi.getZhifaSettings = original.get; workbenchApi.listZhifaAccounts = original.accounts;
    hook.deregister();
  }
});
