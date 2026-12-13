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

test("运营数据按账号数据、店铺数据与动态监控三页签展示，只读看板并由底部 AI 对话触发更新", async context => {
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
  context.mock.method(xiaohongshuProductApi, "shopDigest", async () => ({
    dataDir: "/product/店铺数据",
    defaultDataDir: "/product/店铺数据",
    configuredDataDir: null,
    digestPath: "/product/店铺数据/digest/latest.json",
    digest: {
      generated_at: "2026-12-09 12:00:00",
      orders: {
        "测试店铺A": {
          total_unique_orders: 10,
          gross_paid_orders: 10,
          gross_paid_amount: 320,
          net_orders: 9,
          net_amount: 290,
          cancelled_orders: 0,
          refund_orders: 1,
          refund_amount: 30,
          recent_7d_net_orders: 4,
          recent_7d_net_amount: 120,
          date_range: ["2026-11-10", "2026-12-08"],
          top_skus: [{ label: "英语语法课件｜全套打包", orders: 5, qty: 5, amount: 245 }]
        }
      },
      datacenter: {}
    },
    digestError: null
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
    assert.deepEqual(tabs.map(b => b.textContent), ["账号数据", "店铺数据", "动态监控"]);
    assert.doesNotMatch(host.textContent ?? "", /热点与选题|作品采集/);

    // 默认进入账号数据：保留看板且同时开放底部 AI 对话框
    assert.ok(host.querySelector(".ops-feedback"));
    assert.equal(host.querySelectorAll(".research-conversation .conversation__composer").length, 1);

    // 店铺数据：上方只读看板 + 底部悬浮 AI 对话挂载 xiaohongshu-shop-ops
    await act(async () => tabs[1]!.click());
    assert.ok(host.querySelector(".shop-ops-panel"));
    assert.match(host.querySelector(".shop-ops-panel")?.textContent ?? "", /测试店铺A/);
    assert.match(host.querySelector(".shop-ops-panel")?.textContent ?? "", /英语语法课件/);
    assert.ok(host.querySelector(".research-conversation .conversation__composer"));
    assert.match((host.querySelector(".research-conversation textarea") as HTMLTextAreaElement).placeholder, /千帆数据/);

    // 动态监控（移至店铺数据之后）：紧凑单层账号列表，支持右上角「更新数据」实时刷新与底部 AI 对话
    await act(async () => tabs[2]!.click());
    await act(async () => host.querySelector<HTMLButtonElement>(".research-monitor__account-item")!.click());
    assert.deepEqual(works.mock.calls[0]?.arguments.slice(0, 3), ["p", "a1", false]);
    assert.match(host.querySelector('[aria-label="近 7 天概况"]')?.textContent ?? "", /作品累计浏览量9851／2 篇可统计/);
    const updateBtn = [...host.querySelectorAll<HTMLButtonElement>(".research-monitor button")].find(b => b.textContent === "更新数据")!;
    assert.ok(updateBtn);
    await act(async () => updateBtn.click());
    assert.deepEqual(works.mock.calls[1]?.arguments.slice(0, 3), ["p", "a1", true]);
    assert.doesNotMatch(host.textContent ?? "", /分析选题/);
    assert.equal(host.querySelectorAll(".research-conversation .conversation__composer").length, 1);
  } finally { await act(async () => root.unmount()); }
});
