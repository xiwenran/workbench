import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import type { BootstrapState } from "../../shared/contracts.js";
import { socialResearchApi } from "../../lib/social-research-api.js";
import { xiaohongshuProductApi } from "../../lib/xiaohongshu-product-api.js";
import { operationsFeedbackApi } from "../../lib/operations-feedback-api.js";
import { conversationApi } from "../../lib/conversation-api.js";
import { codexAccountApi } from "../../lib/codex-account-api.js";
import { SocialResearchModule } from "./SocialResearchModule.js";

test("运营数据精简为动态监控、账号数据与店铺数据三页签，只读展示并由底部 AI 对话触发更新", async context => {
  const project = { id: "p", path: "/project", name: "运营数据项目", status: "available" } as BootstrapState["projects"][number];
  const productProject = { id: "prod", path: "/product", name: "商品项目", status: "available" } as BootstrapState["projects"][number];
  context.mock.method(socialResearchApi, "accounts", async () => [
    { id: "a1", projectId: "p", name: "木子老师", platform: "xhs" as const, url: "https://www.xiaohongshu.com/user/profile/a1", createdAt: "2026-10-01T00:00:00.000Z" }
  ]);
  const works = context.mock.method(socialResearchApi, "authorWorks", async (_project: string, accountId: string) => ({
    accountId, sampleId: "sample", fetchedAt: "2026-11-16T03:00:00.000Z", partial: false,
    source: "monitor" as const,
    days: Array.from({ length: 14 }, (_, i) => "2026-11-" + String(i + 3).padStart(2, "0")),
    items: [
      { id: "own", title: "实际所选账号作品", url: "https://www.xiaohongshu.com/", publishedOn: "2026-11-15", views: 985, likes: 9, saves: 2, comments: 0 },
      { id: "unknown", title: "浏览量待核实的作品", url: "https://www.xiaohongshu.com/", publishedOn: "2026-11-14", views: 0, likes: 50, saves: 8, comments: 4 }
    ]
  }));
  context.mock.method(operationsFeedbackApi, "view", async () => ({
    accounts: [], publications: [], imports: [], collectionPlans: []
  }));
  context.mock.method(xiaohongshuProductApi, "workspace", async () => ({
    templates: [],
    bindings: { ops: { name: "xiaohongshu-shop-ops", path: "/runtime/skills/shop-ops/SKILL.md" } },
    outputDirectory: "/product/商品",
    nativeConversations: false
  }));
  context.mock.method(codexAccountApi, "subscribe", () => () => {});
  context.mock.method(conversationApi, "preferences", async () => ({ pinnedThreads: [], collapsedCwds: [] }));
  context.mock.method(conversationApi, "savePreferences", async (value: Parameters<typeof conversationApi.savePreferences>[0]) => value);
  context.mock.method(conversationApi, "clientState", async () => ({}));
  context.mock.method(conversationApi, "saveClientState", async () => ({}));
  context.mock.method(conversationApi, "list", async () => ({ threads: [], nextCursor: null }));
  context.mock.method(conversationApi, "skills", async (cwd: string) => ({
    cwd,
    skills: [{ name: "xiaohongshu-shop-ops", path: "/runtime/skills/shop-ops/SKILL.md", description: "千帆店铺数据", enabled: true }],
    errors: []
  }));
  context.mock.method(conversationApi, "events", () => () => {});
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "localhost", port: "5274" } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<SocialResearchModule
      active projects={[project]} projectId="p" feedbackProjectId="fb"
      productWorkspace={{ bootstrap: { projects: [productProject], settings: { projectRoot: "/product" } } as BootstrapState, workspaceDirectories: [], projectId: "prod" }}
      bootstrap={{ projects: [project], settings: { projectRoot: "/project" } } as BootstrapState}
      workspaceDirectories={[]} skillConfigurationRevision={0} onSelectProject={() => {}}
    />));
    const tabs = [...host.querySelectorAll<HTMLButtonElement>(".research-nav__items button")];
    assert.deepEqual(tabs.map(b => b.textContent), ["动态监控", "账号数据", "店铺数据"]);
    assert.doesNotMatch(host.textContent ?? "", /热点与选题|作品采集/);

    // 动态监控：只读缓存展示，无手动「刷新作品」「分析选题」按钮，底部 AI 对话可用
    await act(async () => host.querySelector<HTMLButtonElement>('.research-history > button')!.click());
    assert.deepEqual(works.mock.calls[0]?.arguments.slice(0, 3), ["p", "a1", false]);
    assert.match(host.querySelector('[aria-label="近 7 天概况"]')?.textContent ?? "", /作品累计浏览量9851／2 篇可统计/);
    assert.doesNotMatch(host.textContent ?? "", /刷新作品|分析选题/);
    assert.equal(host.querySelectorAll(".research-conversation .conversation__composer").length, 1);

    // 账号数据：保留看板且同时开放底部 AI 对话框
    await act(async () => tabs[1]!.click());
    assert.ok(host.querySelector(".ops-feedback"));
    assert.equal(host.querySelectorAll(".research-conversation .conversation__composer").length, 1);

    // 店铺数据：独立嵌入会话挂载 xiaohongshu-shop-ops
    await act(async () => tabs[2]!.click());
    assert.ok(host.querySelector(".research-shop-conversation .conversation__composer"));
    assert.match((host.querySelector(".research-shop-conversation textarea") as HTMLTextAreaElement).placeholder, /千帆数据/);
  } finally { await act(async () => root.unmount()); }
});
