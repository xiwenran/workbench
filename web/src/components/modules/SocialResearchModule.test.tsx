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

test("运营数据按账号数据、店铺数据与选题监控三页签展示，只读看板并由底部 AI 对话触发更新", async context => {
  const project = { id: "p", path: "/project", name: "运营数据项目", status: "available" } as unknown as BootstrapState["projects"][number];
  const productProject = { id: "prod", path: "/product", name: "商品项目", status: "available" } as unknown as BootstrapState["projects"][number];
  const radarRead = context.mock.method(socialResearchApi, "radarDashboard", async () => ({
    available: true,
    refreshing: false,
    scriptAvailable: true,
    schedule: { configured: true, label: "每日 08:30 自动" },
    dashboard: {
      schemaVersion: 1,
      updatedAt: "2026-12-16 16:30",
      platformLabels: { xiaohongshu: "小红书", douyin: "抖音", wechat: "公众号", shipinhao: "视频号" },
      runStatus: { status: "ok", api_calls: 88, filtered_noise_count: 2, errors: [], zero_platforms: [] },
      tracks: {
        teacher: {
          label: "教师资料",
          platforms: ["xiaohongshu", "douyin", "wechat"],
          kpi: { totalWorks: 899, monitoredAuthors: 510, recent7dWorks: 271, medianInteraction: 1, byPlatform: { xiaohongshu: 42, douyin: 321, wechat: 536 } },
          topics: [
            {
              topic: "课件PPT",
              count: 3,
              medianInteraction: 15485,
              platforms: ["douyin"],
              representatives: [
                { work_uid: "douyin:1", title: "做PPT的底层逻辑", author: "测试作者", platform: "douyin", publishedAt: "2026-12-02T19:55:58+08:00", url: "https://www.douyin.com/video/1", interaction: 131416, metrics: { likes: 70432, favorites: 19874, comments: 4108 } }
              ]
            }
          ],
          cadence: [{ date: "2026-12-15", count: 52 }, { date: "2026-12-16", count: 29 }],
          top5: [
            { work_uid: "wechat:1", title: "公众号样例", author: "某教研号", platform: "wechat", publishedAt: "1793267039", url: "https://mp.weixin.qq.com/s/1", interaction: 60000, metrics: { likes: 0, favorites: 0, comments: 0 } }
          ]
        },
        ip: {
          label: "个人 IP",
          platforms: ["douyin", "wechat", "shipinhao"],
          kpi: { totalWorks: 918, monitoredAuthors: 600, recent7dWorks: 210, medianInteraction: 12, byPlatform: { douyin: 310, wechat: 320, shipinhao: 288 } },
          topics: [],
          cadence: [],
          top5: []
        }
      }
    },
    runState: { status: "ok", api_calls: 88, filtered_noise_count: 2, errors: [], zero_platforms: [] },
    hotTopics: { total: 1, items: [{ rank: 1, title: "抖音测试热榜", hot: 1200000, url: "https://www.douyin.com/hot/1" }] }
  }));
  const radarRefresh = context.mock.method(socialResearchApi, "refreshRadarDashboard", async () => (await radarRead.mock.calls[0]?.result) as unknown as Awaited<ReturnType<typeof socialResearchApi.radarDashboard>>);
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
    assert.deepEqual(tabs.map(b => b.textContent), ["账号数据", "店铺数据", "选题参考"]);
    assert.doesNotMatch(host.textContent ?? "", /热点与选题|作品采集|动态监控/);

    // 默认进入账号数据：主区完整呈现看板，右侧 AI 助手分栏默认收起
    assert.ok(host.querySelector(".ops-feedback"));
    const drawer = host.querySelector<HTMLElement>(".ai-drawer");
    assert.ok(drawer);
    assert.equal(drawer.getAttribute("data-open"), "false");
    const trigger = host.querySelector<HTMLButtonElement>(".ai-drawer-trigger");
    assert.ok(trigger);
    assert.equal(trigger.getAttribute("aria-expanded"), "false");

    // 点击顶栏「AI 助手」展开右侧独立分栏，再点关闭收起
    await act(async () => trigger.click());
    assert.equal(drawer.getAttribute("data-open"), "true");
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    assert.equal(host.querySelectorAll(".research-conversation .conversation__composer").length, 1);
    await act(async () => host.querySelector<HTMLButtonElement>(".ai-drawer__close")!.click());
    assert.equal(drawer.getAttribute("data-open"), "false");

    // 店铺数据：上方只读看板 + 展开右侧 AI 助手挂载 xiaohongshu-shop-ops
    await act(async () => tabs[1]!.click());
    assert.ok(host.querySelector(".shop-ops-panel"));
    assert.match(host.querySelector(".shop-ops-panel")?.textContent ?? "", /测试店铺A/);
    assert.match(host.querySelector(".shop-ops-panel")?.textContent ?? "", /英语语法课件/);
    await act(async () => host.querySelector<HTMLButtonElement>(".ai-drawer-trigger")!.click());
    assert.equal(host.querySelector<HTMLElement>(".ai-drawer")?.getAttribute("data-open"), "true");
    assert.ok(host.querySelector(".research-conversation .conversation__composer"));
    assert.match((host.querySelector(".research-conversation textarea") as HTMLTextAreaElement).placeholder, /千帆数据/);

    // 选题监控（取代原动态监控）：独立只读看板 + 立即刷新 + 右侧 AI 助手分栏
    await act(async () => tabs[2]!.click());
    assert.equal(radarRead.mock.calls.length, 1);
    assert.ok(host.querySelector(".topic-radar"));
    assert.match(host.querySelector(".topic-radar__status")?.getAttribute("title") ?? "", /每日 08:30 自动/);
    assert.equal(host.querySelector(".topic-radar__hot"), null);
    assert.match(host.textContent ?? "", /课件PPT/);
    assert.match(host.textContent ?? "", /做PPT的底层逻辑/);
    assert.match(host.textContent ?? "", /2026-10-29/);
    const refreshBtn = [...host.querySelectorAll<HTMLButtonElement>(".topic-radar button")].find(b => b.textContent === "立即刷新")!;
    assert.ok(refreshBtn);
    await act(async () => refreshBtn.click());
    assert.equal(radarRefresh.mock.calls.length, 1);
    assert.equal(host.querySelectorAll(".research-conversation .conversation__composer").length, 1);
  } finally { await act(async () => root.unmount()); }
});
