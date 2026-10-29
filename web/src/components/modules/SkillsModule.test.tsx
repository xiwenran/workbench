import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import type { BootstrapState } from "../../shared/contracts.js";
import { conversationApi } from "../../lib/conversation-api.js";
import { codexAccountApi } from "../../lib/codex-account-api.js";

function setup() {
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "localhost", port: "5274", href: "http://localhost:5274/" } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = document.createElement("div"); document.body.append(host);
  return host;
}
const buttons = (host: HTMLElement, text: string) => [...host.querySelectorAll("button")].filter((button) => button.textContent === text) as HTMLButtonElement[];

test("技能按名称与说明自动分组，可直接启停；读取失败如实提示", async (context) => {
  context.mock.method(codexAccountApi, "subscribe", () => () => {});
  context.mock.method(conversationApi, "preferences", async () => ({ pinnedThreads: [], collapsedCwds: [] }));
  context.mock.method(conversationApi, "clientState", async () => ({}));
  context.mock.method(conversationApi, "list", async () => ({ threads: [], nextCursor: null }));
  context.mock.method(conversationApi, "events", () => () => {});
  let fail = false;
  const skills = [
    { name: "imagegen", description: "Generate raster images", path: "/s/imagegen/SKILL.md", scope: "system" as const, enabled: true },
    { name: "rongjing", description: "生成带配乐的页面序列视频", path: "/s/rongjing/SKILL.md", scope: "user" as const, enabled: true },
    { name: "memo-note", description: "备忘录笔记制作", path: "/s/memo/SKILL.md", scope: "user" as const, enabled: false },
    { name: "lark-base", description: "多维表格", path: "/s/lark/SKILL.md", scope: "user" as const, enabled: true },
  ];
  context.mock.method(conversationApi, "skills", async (cwd: string) => { if (fail) throw new Error("引擎未就绪"); return { cwd, configWritable: true, skills, errors: [] }; });
  const writes: unknown[] = [];
  context.mock.method(conversationApi, "setSkillEnabled", async (input: { path: string; enabled: boolean }) => { writes.push(input); return { cwd: "/project", configWritable: true, skills: skills.map(skill => skill.path === input.path ? { ...skill, enabled: input.enabled } : skill), errors: [] }; });
  const host = setup();
  const { createRoot } = await import("react-dom/client");
  const { SkillsModule } = await import("./SkillsModule.js");
  const root = createRoot(host);
  const tab = (name: string) => [...host.querySelectorAll('[role="tab"]')].find((node) => node.textContent === name) as HTMLButtonElement;
  const render = (revision: number) => root.render(<SkillsModule bootstrap={{ projects: [], settings: { projectRoot: "/project" } } as unknown as BootstrapState} workspaceDirectories={[]} selectedProjectId="" skillConfigurationRevision={revision} />);
  try {
    await act(async () => render(0));
    const listed = async (name: string) => { await act(async () => tab(name).click()); return host.querySelector(".skills-page__list")?.textContent ?? ""; };
    assert.match(await listed("绘图技能"), /imagegen/);
    assert.match(await listed("视频技能"), /rongjing/);
    const copy = await listed("文案技能"); assert.match(copy, /memo-note/); assert.doesNotMatch(copy, /lark-base/);
    assert.match(await listed("其他技能"), /lark-base/);
    await act(async () => tab("文案技能").click());
    await act(async () => (host.querySelector('[role="switch"]') as HTMLInputElement).click());
    assert.deepEqual(writes, [{ cwd: "/project", path: "/s/memo/SKILL.md", enabled: true }]);
    const trashed: unknown[] = [];
    context.mock.method(conversationApi, "trashSkill", async (input: { path: string }) => { trashed.push(input); return { cwd: "/project", configWritable: true, skills: skills.filter(skill => skill.path !== input.path), errors: [] }; });
    await act(async () => tab("绘图技能").click());
    assert.equal(buttons(host, "删除技能").length, 0);
    await act(async () => tab("文案技能").click());
    await act(async () => buttons(host, "删除技能")[0]!.click());
    await act(async () => buttons(document.body as unknown as HTMLElement, "删除")[0]!.click());
    assert.deepEqual(trashed, [{ cwd: "/project", path: "/s/memo/SKILL.md" }]);
    assert.doesNotMatch(host.querySelector(".skills-page__list")?.textContent ?? "", /memo-note/);
    fail = true;
    await act(async () => render(1));
    assert.match(host.textContent ?? "", /技能读取失败：引擎未就绪/);
  } finally { await act(async () => root.unmount()); }
});

test("插件安装后回读完成前按钮保持锁定，回读失败时不能按旧状态操作并可重新读取", async (context) => {
  const plugin = { id: "demo@local", name: "demo", installed: false, source: { type: "local" } };
  let finishRefresh: (value: unknown) => void = () => {}, failRefresh: (cause: Error) => void = () => {};
  const calls: string[] = [];
  context.mock.method(conversationApi, "native", async (_id: string, action: string) => {
    calls.push(action);
    if (action === "plugins") return { marketplaces: [{ name: "本地", path: "/plugins", plugins: [plugin] }] };
    if (action === "plugin-install") return {};
    return new Promise((resolve, reject) => { finishRefresh = resolve; failRefresh = reject; });
  });
  const host = setup();
  const { createRoot } = await import("react-dom/client");
  const { PluginList } = await import("../PluginList.js");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PluginList />));
    await act(async () => buttons(host, "安装")[0]!.click());
    await act(async () => (() => { const all = buttons(document.body as unknown as HTMLElement, "安装"); return all[all.length - 1]!; })().click());
    assert.deepEqual(calls, ["plugins", "plugin-install", "plugins-refresh"]);
    assert.ok(host.querySelector(".skill-row .primary-button, .skill-row .ghost-button")!.hasAttribute("disabled"));
    await act(async () => failRefresh(new Error("连接中断")));
    assert.ok(host.querySelector(".skill-row .primary-button, .skill-row .ghost-button")!.hasAttribute("disabled"));
    assert.match(host.textContent ?? "", /插件列表读取失败：连接中断/);
    await act(async () => buttons(host, "重新读取")[0]!.click());
    await act(async () => finishRefresh({ marketplaces: [{ name: "本地", path: "/plugins", plugins: [{ ...plugin, installed: true }] }] }));
    assert.equal(buttons(host, "卸载")[0]?.disabled, false);
  } finally { await act(async () => root.unmount()); }
});
