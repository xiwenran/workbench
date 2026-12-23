import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { socialResearchApi, type TopicRadarSnapshot } from "../lib/social-research-api.js";

function sampleSnapshot(overrides?: Partial<TopicRadarSnapshot>): TopicRadarSnapshot {
  return {
    available: true,
    refreshing: false,
    scriptAvailable: true,
    schedule: { configured: true, label: "每日 08:30 自动" },
    dashboard: {
      schemaVersion: 1,
      updatedAt: "2026-12-16 16:30",
      platformLabels: { xiaohongshu: "小红书", douyin: "抖音", wechat: "公众号", shipinhao: "视频号" },
      runStatus: {
        status: "failed",
        api_calls: 93,
        filtered_noise_count: 3,
        errors: ["wechat[teacher:初中英语语法]: fetch failed"],
        zero_platforms: [],
      },
      tracks: {
        teacher: {
          label: "教师资料",
          platforms: ["xiaohongshu", "douyin", "wechat"],
          kpi: {
            totalWorks: 899,
            monitoredAuthors: 510,
            recent7dWorks: 271,
            medianInteraction: 1,
            byPlatform: { xiaohongshu: 42, douyin: 321, wechat: 536 },
          },
          topics: [
            {
              topic: "课件PPT",
              count: 3,
              medianInteraction: 15485,
              platforms: ["douyin"],
              representatives: [
                {
                  work_uid: "douyin:1",
                  title: "做PPT的底层逻辑",
                  author: "作者A",
                  platform: "douyin",
                  publishedAt: "2026-12-02T19:55:58+08:00",
                  url: "https://www.douyin.com/video/1",
                  interaction: 131416,
                  metrics: { likes: 70000, favorites: 20000, comments: 4000 },
                },
              ],
            },
            {
              topic: "高中语文",
              count: 20,
              medianInteraction: 395,
              platforms: ["wechat"],
              representatives: [
                {
                  work_uid: "wechat:2",
                  title: "高中语文文言文梳理",
                  author: "语文教研",
                  platform: "wechat",
                  publishedAt: "1793267039",
                  url: "https://mp.weixin.qq.com/s/2",
                  interaction: 8000,
                  metrics: { likes: 0, favorites: 0, comments: 0 },
                },
              ],
            },
          ],
          cadence: [{ date: "2026-12-15", count: 52 }, { date: "2026-12-16", count: 29 }],
          top5: [
            {
              work_uid: "douyin:1",
              title: "做PPT的底层逻辑",
              author: "作者A",
              platform: "douyin",
              publishedAt: "2026-12-02T19:55:58+08:00",
              url: "https://www.douyin.com/video/1",
              interaction: 131416,
              metrics: { likes: 70000, favorites: 20000, comments: 4000 },
            },
          ],
        },
        ip: {
          label: "个人 IP",
          platforms: ["douyin", "wechat", "shipinhao"],
          kpi: {
            totalWorks: 918,
            monitoredAuthors: 600,
            recent7dWorks: 210,
            medianInteraction: 12,
            byPlatform: { douyin: 310, wechat: 320, shipinhao: 288 },
          },
          topics: [
            {
              topic: "豆包做PPT",
              count: 9,
              medianInteraction: 10570,
              platforms: ["shipinhao"],
              representatives: [
                {
                  work_uid: "shipinhao:1",
                  title: "豆包一键生成交互课件",
                  author: "IP作者",
                  platform: "shipinhao",
                  publishedAt: "2026-12-10",
                  url: "https://channels.weixin.qq.com/1",
                  interaction: 10570,
                  metrics: { likes: 6000, favorites: 3000, comments: 1570 },
                },
              ],
            },
          ],
          cadence: [{ date: "2026-12-16", count: 18 }],
          top5: [],
        },
      },
    },
    runState: {
      status: "failed",
      api_calls: 93,
      filtered_noise_count: 3,
      errors: ["wechat[teacher:初中英语语法]: fetch failed"],
      zero_platforms: [],
    },
    hotTopics: { total: 1, items: [{ rank: 1, title: "热榜示例", hot: 980000 }] },
    ...overrides,
  };
}

test("选题监控看板支持赛道切换、平台筛选、排序切换、代表作下钻及异常词诚实展开", async context => {
  const hook = registerHooks({
    load(url, ctx, next) {
      return url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : next(url, ctx);
    },
  });
  context.mock.method(socialResearchApi, "radarDashboard", async () => sampleSnapshot());
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    React,
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { TopicRadarDashboardPanel } = await import("./TopicRadarDashboardPanel.js");
  const { createRoot } = await import("react-dom/client");
  const host = document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => root.render(<TopicRadarDashboardPanel />));
    // 默认展示教师资料赛道与第一条选题代表作
    assert.match(host.textContent ?? "", /899/);
    assert.match(host.textContent ?? "", /做PPT的底层逻辑/);
    // 异常状态胶囊点击展开真实报错词，绝不吞错
    const statusBtn = host.querySelector<HTMLButtonElement>(".topic-radar__status")!;
    assert.match(statusBtn.textContent ?? "", /含 1 项异常/);
    await act(async () => statusBtn.click());
    assert.match(host.textContent ?? "", /初中英语语法/);
    // 切换按作品数排序后，高中语文（20 篇）排在第一位，点击可下钻并把 10 位时间戳转为日期
    const byCountBtn = [...host.querySelectorAll<HTMLButtonElement>(".topic-radar__seg button")].find(b => b.textContent === "按作品数")!;
    await act(async () => byCountBtn.click());
    const topicButtons = [...host.querySelectorAll<HTMLButtonElement>(".topic-radar__bar-btn")];
    assert.match(topicButtons[0]?.textContent ?? "", /高中语文/);
    await act(async () => topicButtons[0]!.click());
    assert.match(host.textContent ?? "", /高中语文文言文梳理/);
    assert.match(host.textContent ?? "", /2026-10-29/);
    assert.match(host.textContent ?? "", /阅读 \/ 综合热度 8,000/);
    // 切换到个人 IP 主题分组，展示视频号平台与对应选题
    const trackTrigger = host.querySelector<HTMLButtonElement>('button[aria-label="主题分组切换"]')!;
    assert.ok(trackTrigger);
    await act(async () => trackTrigger.click());
    const ipOption = document.querySelector<HTMLButtonElement>('[role="dialog"][aria-label="选择主题分组切换"] [role="option"][data-value="ip"]')!;
    assert.ok(ipOption);
    await act(async () => ipOption.click());
    assert.match(host.textContent ?? "", /918/);
    assert.match(host.textContent ?? "", /视频号/);
    assert.match(host.textContent ?? "", /豆包一键生成交互课件/);
    // 点击「查看全部 9 篇」弹出全量作品明细窗并可通过外部浏览器打开链接
    const { workbenchApi } = await import("../lib/workbench-api.js");
    const opened: string[] = [];
    context.mock.method(workbenchApi, "openExternal", async (url: string) => { opened.push(url); });
    const worksMock = context.mock.method(socialResearchApi, "radarWorks", async () => ({
      total: 9,
      offset: 0,
      limit: 60,
      hasMore: false,
      items: [
        {
          work_uid: "shipinhao:1",
          title: "豆包一键生成交互课件",
          author: "IP作者",
          platform: "shipinhao",
          topic: "豆包做PPT",
          publishedAt: "2026-12-10",
          url: "https://channels.weixin.qq.com/1",
          interaction: 10570,
          metrics: { likes: 6000, favorites: 3000, comments: 1570 },
        },
      ],
    }));
    const openAllBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("查看全部 9 篇"))!;
    assert.ok(openAllBtn);
    await act(async () => openAllBtn.click());
    assert.equal(worksMock.mock.calls.length, 1);
    const dialog = document.querySelector('[role="dialog"]')!;
    assert.ok(dialog);
    const openBrowserBtn = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "浏览器打开")!;
    await act(async () => openBrowserBtn.click());
    assert.deepEqual(opened, ["https://channels.weixin.qq.com/1"]);
  } finally {
    await act(async () => root.unmount());
    hook.deregister();
  }
});

test("选题参考支持 JSON 快照导入（兼容 importedCount）并对缺失 kpi 字段做防御性兜底不白屏", async context => {
  const hook = registerHooks({
    load(url, hookContext, nextLoad) {
      return url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : nextLoad(url, hookContext);
    },
  });
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "localhost", port: "3722" } });
  Object.assign(globalThis, {
    window,
    document: window.document,
    React,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLInputElement: window.HTMLInputElement,
    Event: window.Event,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });

  const sparseSnapshot = {
    available: true,
    refreshing: false,
    collectorAvailable: false,
    schedule: { configured: false, label: "本地快照模式" },
    dashboard: {
      schemaVersion: 1,
      updatedAt: "2026-12-23 23:00",
      platformLabels: { xiaohongshu: "小红书" },
      runStatus: { status: "ok", api_calls: 0, filtered_noise_count: 0, errors: [], zero_platforms: [] },
      tracks: {
        main: {
          label: "导入分组",
          // 故意省略 kpi / platforms / topics / cadence / top5 模拟异常或精简后端返回
        } as any,
      },
    },
    runState: null,
    hotTopics: null,
  };
  let readCount = 0;
  context.mock.method(socialResearchApi, "radarDashboard", async () => {
    readCount += 1;
    return readCount === 1
      ? { available: false, refreshing: false, collectorAvailable: false, dashboard: null, runState: null, hotTopics: null }
      : sparseSnapshot;
  });
  const importCalls: unknown[] = [];
  context.mock.method(socialResearchApi, "importRadarSnapshot", async (input: unknown) => {
    importCalls.push(input);
    return { ok: true, importedCount: 3 };
  });

  const { TopicRadarDashboardPanel } = await import("./TopicRadarDashboardPanel.js");
  const { createRoot } = await import("react-dom/client");
  const host = document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => root.render(<TopicRadarDashboardPanel />));
    const fileInput = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    assert.ok(fileInput);
    const fakeFile = {
      name: "topics.json",
      size: 64,
      text: async () => JSON.stringify([{ title: "样例选题", platform: "xiaohongshu", likes: 12 }]),
    } as unknown as File;
    Object.defineProperty(fileInput, "files", { configurable: true, value: [fakeFile] });
    await act(async () => fileInput.dispatchEvent(new window.Event("change", { bubbles: true })));
    assert.equal(importCalls.length, 1);
    assert.deepEqual(importCalls[0], {
      fileName: "topics.json",
      format: "json",
      content: JSON.stringify([{ title: "样例选题", platform: "xiaohongshu", likes: 12 }]),
      themeGroup: "main",
    });
    assert.match(host.textContent ?? "", /已导入 3 条选题快照记录/);
    assert.match(host.textContent ?? "", /导入分组/);
  } finally {
    await act(async () => root.unmount());
    hook.deregister();
  }
});
