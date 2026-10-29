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

test("用户分类与内部页面同名时技能仍可见；技能清单读取失败不影响已加入的技能", async (context) => {
  context.mock.method(codexAccountApi, "subscribe", () => () => {});
  context.mock.method(conversationApi, "preferences", async () => ({ pinnedThreads: [], collapsedCwds: [] }));
  context.mock.method(conversationApi, "clientState", async () => ({}));
  context.mock.method(conversationApi, "list", async () => ({ threads: [], nextCursor: null }));
  context.mock.method(conversationApi, "events", () => () => {});
  context.mock.method(conversationApi, "skillRegistrations", async () => ({ registrations: [{ name: "旧技能", path: "/skills/old/SKILL.md", source: "本机技能", inWorkbench: true, category: "插件" }] }));
  context.mock.method(conversationApi, "skills", async () => { throw new Error("引擎未就绪"); });
  const host = setup();
  const { createRoot } = await import("react-dom/client");
  const { SkillsModule } = await import("./SkillsModule.js");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<SkillsModule bootstrap={{ projects: [], settings: { projectRoot: "/project" } } as unknown as BootstrapState} workspaceDirectories={[]} selectedProjectId="" skillConfigurationRevision={0} />));
    const tab = [...host.querySelectorAll('[role="tab"]')].find((node) => node.textContent === "插件") as HTMLButtonElement;
    await act(async () => tab.click());
    assert.match(host.querySelector(".skills-page__list")?.textContent ?? "", /旧技能/);
    assert.match(host.querySelector(".skill-detail")?.textContent ?? "", /状态待确认/);
    assert.match(host.textContent ?? "", /本机技能清单读取失败：引擎未就绪/);
    assert.equal(buttons(host, "从扩展技能移出")[0]?.disabled, false);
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
    await act(async () => buttons(document.body as unknown as HTMLElement, "安装").at(-1)!.click());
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
