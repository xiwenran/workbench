import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { conversationApi } from "../lib/conversation-api.js";
import { NativeSkillsPanel } from "./NativeSkillsPanel.js";
import type { BootstrapState } from "../shared/contracts.js";

test("技能管理保留状态、读取错误与依赖声明，刷新失败不假空，登记不进入原生清单", async () => {
  const original = { skills: conversationApi.skills, registrations: conversationApi.skillRegistrations, register: conversationApi.registerSkill, remove: conversationApi.removeSkillRegistration, toggle: conversationApi.setSkillEnabled };
  const reads: Array<[string, boolean | undefined]> = [];
  let fail = false;
  let writable = false;
  let enabled = false;
  let toggleFailure = false;
  let releaseToggle!: () => void;
  let configurationChanges = 0;
  const writes: Array<Parameters<typeof conversationApi.setSkillEnabled>[0]> = [];
  const longDescription = "详细说明。".repeat(40);
  conversationApi.skills = async (cwd, forceReload) => {
    reads.push([cwd, forceReload]);
    if (fail) throw new Error("连接中断");
    return { cwd, configWritable: writable, errors: [{ path: "/skills/broken/SKILL.md", message: "解析失败" }], skills: [
      { name: "同名", description: "一个技能", path: "/skills/user/SKILL.md", scope: "user", enabled, identity: { status: "checked", sourceKey: "user", contentHash: "same" } },
      { name: "同名", description: "一个技能", path: "/skills/alias/SKILL.md", scope: "user", enabled: true, identity: { status: "checked", sourceKey: "alias", contentHash: "same" } },
      { name: "同名", description: longDescription, path: "/skills/repo/SKILL.md", scope: "repo", pluginId: "plugin-example", identity: { status: "checked", sourceKey: "repo", contentHash: "different" }, dependencies: { tools: [{ type: "mcp", value: "draw", description: "画图服务", transport: "stdio", command: "draw-server" }] } }
    ] };
  };
  conversationApi.setSkillEnabled = async (input) => {
    writes.push(input);
    await new Promise<void>((resolve) => { releaseToggle = resolve; });
    if (toggleFailure) throw new Error("原生策略覆盖");
    enabled = input.enabled;
    return conversationApi.skills(input.cwd, true);
  };
  conversationApi.skillRegistrations = async () => ({ registrations: [{ name: "仅登记", path: "/skills/not-found/SKILL.md", source: "用户提供", version: "v1" }] });
  const removed: string[] = [];
  conversationApi.removeSkillRegistration = async (path) => { removed.push(path); return { registrations: [] }; };
  const registered: Array<Parameters<typeof conversationApi.registerSkill>[0]> = [];
  conversationApi.registerSkill = async (entry) => { registered.push(entry); return { registrations: [entry] }; };
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  window.document.oninput = null;
  globalThis.window = window as typeof globalThis.window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.HTMLInputElement = window.HTMLInputElement;
  globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
  globalThis.Event = window.Event;
  globalThis.MouseEvent = window.MouseEvent;
  globalThis.Node = window.Node;
  globalThis.React = React;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<NativeSkillsPanel bootstrap={{ settings: { projectRoot: "/project" }, projects: [] } as unknown as BootstrapState} workspaceDirectories={[]} onConfigurationChanged={() => { configurationChanges++; }} />));
    const native = host.querySelector('[aria-label="原生技能清单"]')!;
    const metadata = host.querySelector('[aria-label="用户登记技能"]')!;
    assert.equal(host.querySelector(".native-skills-panel")?.firstElementChild, metadata);
    assert.deepEqual(reads, [["/project", false]]);
    assert.equal(native.querySelectorAll("article").length, 2);
    const cards = [...native.querySelectorAll("article")];
    assert.equal(cards[0].querySelectorAll("strong").length, 3);
    assert.equal(cards[1].querySelectorAll("strong").length, 1);
    assert.match(native.textContent ?? "", /说明相同，多个来源/);
    assert.match(native.textContent ?? "", /\/skills\/alias\/SKILL.md/);
    assert.match(native.textContent ?? "", /已停用/);
    assert.match(native.textContent ?? "", /启用状态未知/);
    assert.match(native.textContent ?? "", /插件：plugin-example/);
    assert.match(native.textContent ?? "", /依赖声明，尚未核验/);
    assert.match(native.textContent ?? "", /解析失败/);
    assert.doesNotMatch(native.textContent ?? "", /仅登记/);
    assert.match(metadata.textContent ?? "", /版本：v1.*本次原生未发现/);
    const details = native.querySelector("details") as HTMLDetailsElement;
    assert.ok(details);
    assert.equal(details.hasAttribute("open"), false);
    assert.ok((details.querySelector("summary")?.textContent?.length ?? 0) < longDescription.length);
    assert.equal(details.querySelector("p")?.textContent, longDescription);
    details.setAttribute("open", "");
    assert.equal(details.hasAttribute("open"), true);
    const search = native.querySelector('[aria-label="按名称或路径搜索技能"]') as HTMLInputElement;
    const searchSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const searchFor = async (query: string) => act(async () => { searchSetter.call(search, query); search.dispatchEvent(new window.Event("input", { bubbles: true })); });
    await searchFor("repo");
    assert.equal(native.querySelectorAll("article").length, 1);
    assert.match(native.textContent ?? "", /共 3 项，显示 1 项/);
    assert.match(native.textContent ?? "", /解析失败/);
    await searchFor("同名");
    assert.equal(native.querySelectorAll("article").length, 2);
    await searchFor("无匹配");
    assert.equal(native.querySelectorAll("article").length, 0);
    assert.match(native.textContent ?? "", /共 3 项，显示 0 项/);
    await searchFor("");
    assert.equal(reads.length, 1);
    const toggleButton = () => native.querySelector('[aria-label="启用技能 /skills/user/SKILL.md"]') as HTMLButtonElement;
    assert.equal(toggleButton().disabled, true);
    assert.match(native.textContent ?? "", /当前连接只读/);
    writable = true;
    await act(async () => ([...native.querySelectorAll("button")].find((button) => button.textContent === "刷新技能")!).click());
    await act(async () => toggleButton().click());
    assert.deepEqual(writes, [{ cwd: "/project", path: "/skills/user/SKILL.md", enabled: true }]);
    assert.ok([...native.querySelectorAll("button")].every((button) => button.disabled));
    assert.equal((native.querySelector("select") as HTMLSelectElement).disabled, true);
    assert.match(native.textContent ?? "", /正在更新/);
    assert.equal(native.querySelector('[aria-label="停用技能 /skills/user/SKILL.md"]'), null);
    await act(async () => toggleButton().click());
    assert.equal(writes.length, 1);
    await act(async () => releaseToggle());
    assert.equal(configurationChanges, 1);
    assert.ok(native.querySelector('[aria-label="停用技能 /skills/user/SKILL.md"]'));
    assert.equal((native.querySelector('[aria-label="启用技能 /skills/repo/SKILL.md"]') as HTMLButtonElement).disabled, true);
    toggleFailure = true;
    await act(async () => (native.querySelector('[aria-label="停用技能 /skills/user/SKILL.md"]') as HTMLButtonElement).click());
    await act(async () => releaseToggle());
    assert.match(native.textContent ?? "", /技能启停失败：原生策略覆盖/);
    assert.equal(configurationChanges, 2);
    assert.ok(native.querySelector('[aria-label="停用技能 /skills/user/SKILL.md"]'));
    fail = true;
    const refresh = [...native.querySelectorAll("button")].find((button) => button.textContent === "刷新技能")!;
    await act(async () => refresh.click());
    assert.deepEqual(reads.at(-1), ["/project", true]);
    assert.match(native.textContent ?? "", /连接中断.*上次读取结果/);
    assert.equal(native.querySelectorAll("article").length, 2);
    assert.doesNotMatch(native.textContent ?? "", /当前目录未发现原生技能/);
    await act(async () => (metadata.querySelector('[aria-label="移出技能登记仅登记"]') as HTMLButtonElement).click());
    assert.deepEqual(removed, ["/skills/not-found/SKILL.md"]);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    for (const [label, value] of [["登记技能名称", "登记例子"], ["登记技能路径", "/skills/new/SKILL.md"], ["登记技能来源", "https://example.com/source"]]) {
      const input = metadata.querySelector(`[aria-label="${label}"]`) as HTMLInputElement;
      // linkedom 没有浏览器默认的 input.type="text"；React 按类型识别输入事件。
      input.type = "text";
      await act(async () => { setter.call(input, value); input.dispatchEvent(new window.Event("input", { bubbles: true })); input.dispatchEvent(new window.Event("change", { bubbles: true })); });
    }
    await act(async () => metadata.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
    assert.deepEqual(registered, [{ name: "登记例子", path: "/skills/new/SKILL.md", source: "https://example.com/source" }]);
    assert.match(metadata.textContent ?? "", /版本：未登记/);
  } finally {
    await act(async () => root.unmount());
    conversationApi.skills = original.skills;
    conversationApi.skillRegistrations = original.registrations;
    conversationApi.registerSkill = original.register;
    conversationApi.removeSkillRegistration = original.remove;
    conversationApi.setSkillEnabled = original.toggle;
  }
});
