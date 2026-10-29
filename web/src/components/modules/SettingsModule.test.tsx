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
    await render(""); await act(async () => [...host.querySelectorAll<HTMLElement>(".studio-settings-nav__item")].find(item => item.textContent?.includes("外部连接"))!.click()); assert.equal(check().disabled, false);
    assert.doesNotMatch(host.textContent!, /先在工作台选择项目/);
    await act(async () => check().click()); assert.deepEqual(checked, ["current"]);
    await render("other"); await act(async () => check().click()); assert.deepEqual(checked, ["current", "current"]);
    await render("", []); assert.equal(check().disabled, false);
  } finally { await act(async () => root.unmount()); workbenchApi.getZhifaSettings = original.settings; workbenchApi.testZhifaConnection = original.check; hook.deregister(); }
});

test('发布账号在设置中登记，核对账号保留明确确认', async () => {
  const hook = registerHooks({ load(url, context, next) { return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context); } });
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  const { SettingsModule } = await import('./SettingsModule.js');
  const { publishingWorkspaceApi } = await import('../../lib/publishing-workspace-api.js');
  const { assistanceApi } = await import('../../lib/publishing-assistance-api.js');
  const { createRoot } = await import('react-dom/client');
  const original = { ...publishingWorkspaceApi }, originalRead = assistanceApi.read;
  const account = { id: 'b1', name: '测试账号', platform: 'xiaohongshu' as const, channel: 'bitbrowser' as const, accountId: 'uid', connectionId: 'window', enabled: true };
  const view = { version: 1 as const, projectId: 'p1', projectRoot: '/project', revision: 1, bindings: [account], tasks: [], accountStates: [], schedulerRunning: false };
  publishingWorkspaceApi.read = async () => view; assistanceApi.read = async () => ({ proposals: [] });
  const calls: string[] = [];
  publishingWorkspaceApi.mutate = async (_project, route) => { calls.push(route); return view; };
  const root = createRoot(document.getElementById('root')!);
  const project = { id: 'p1', name: '发布管理', path: '/project', status: 'active' };
  const props = { initialIntegration: 'publishing', selectedProjectId: 'p1', activeSection: 'workspace', workspaceDirectories: [], settingsDraft: EMPTY_SETTINGS, bootstrap: { settings: EMPTY_SETTINGS, projects: [project], businessWorkspaces: { publishing: project }, tasks: [], groups: [] } } as unknown as React.ComponentProps<typeof SettingsModule>;
  const button = (text: string) => { const found = [...document.querySelectorAll('button')].find(item => item.textContent === text); assert.ok(found, text); return found as HTMLButtonElement; };
  try {
    await act(async () => root.render(<SettingsModule {...props} />));
    assert.equal(document.querySelector('.studio-settings-nav__item[aria-current="page"] .studio-settings-nav__name')?.textContent, '发布账号');
    assert.ok(button('登记账号'));
    await act(async () => button('登记账号').click());
    const forms = document.querySelectorAll('form');
    await act(async () => forms[forms.length - 1]!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
    assert.deepEqual(calls, ['/bindings']);
    await act(async () => button('核对登录账号').click());
    assert.deepEqual(calls, ['/bindings']);
    await act(async () => button('确认继续').click());
    assert.deepEqual(calls, ['/bindings', '/bindings/b1/verify']);
  } finally { await act(async () => root.unmount()); Object.assign(publishingWorkspaceApi, original); assistanceApi.read = originalRead; hook.deregister(); }
});
