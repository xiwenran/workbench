import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import type { BootstrapState } from "../../shared/contracts.js";
import { socialResearchApi } from "../../lib/social-research-api.js";
import { conversationApi } from "../../lib/conversation-api.js";
import { codexAccountApi } from "../../lib/codex-account-api.js";
import { SocialResearchModule } from "./SocialResearchModule.js";

test("动态监控沿用账号库链接，内容雷达底部复用真实会话", async context => {
  const project = { id: "p", path: "/project", name: "测试项目", status: "available" } as BootstrapState["projects"][number];
  context.mock.method(socialResearchApi, "accounts", async () => [{ id: "a1", projectId: "p", name: "木子老师", platform: "xhs" as const, url: "https://www.xiaohongshu.com/user/profile/a1", createdAt: "2026-10-01T00:00:00.000Z" }]);
  context.mock.method(socialResearchApi, "list", async () => []);
  context.mock.method(socialResearchApi, "environment", async () => ({ available: false, platform: "xhs" as const, state: "unavailable", busy: false }));
  context.mock.method(codexAccountApi, "subscribe", () => () => {});
  context.mock.method(conversationApi, "preferences", async () => ({ pinnedThreads: [], collapsedCwds: [] }));
  context.mock.method(conversationApi, "savePreferences", async (value: Parameters<typeof conversationApi.savePreferences>[0]) => value);
  context.mock.method(conversationApi, "clientState", async () => ({}));
  context.mock.method(conversationApi, "saveClientState", async () => ({}));
  context.mock.method(conversationApi, "list", async () => ({ threads: [], nextCursor: null }));
  context.mock.method(conversationApi, "skills", async (cwd: string) => ({ cwd, skills: [], errors: [] }));
  context.mock.method(conversationApi, "events", () => () => {});
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "localhost", port: "5274" } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<SocialResearchModule active projects={[project]} projectId="p"
      bootstrap={{ projects: [project], settings: { projectRoot: "/project" } } as BootstrapState}
      workspaceDirectories={[]} skillConfigurationRevision={0} onSelectProject={() => {}} />));
    assert.equal(host.querySelectorAll(".research-conversation .conversation__composer").length, 1);
    assert.equal(host.querySelector(".research-conversation .conversation__research-approval"), null);
    assert.doesNotMatch(host.querySelector(".research-conversation")?.textContent ?? "", /允许本轮登记账号|本轮允许登记/);
    await act(async () => (host.querySelectorAll(".research-nav__items button")[1] as HTMLButtonElement).click());
    assert.equal(host.querySelector('textarea[aria-label="账号主页链接"]'), null);
    assert.equal(host.querySelectorAll(".research-conversation textarea").length, 1);
    assert.match((host.querySelector(".research-conversation textarea") as HTMLTextAreaElement).placeholder, /检查更新/);
    assert.equal(host.querySelector('[aria-label="关注账号"] .workbench-select__label')?.textContent, "木子老师 · 小红书");
  } finally { await act(async () => root.unmount()); }
});
