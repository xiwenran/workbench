import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { xiaohongshuProductApi, type ShopOpsDigestResponse } from "../lib/xiaohongshu-product-api.js";
import { ShopOpsDashboardPanel } from "./ShopOpsDashboardPanel.js";

function setupDom() {
  const { window } = parseHTML("<html><body></body></html>");
  window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "localhost", port: "5274" } });
  Object.assign(globalThis, {
    React,
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Event: window.Event,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
}

function sampleResponse(): ShopOpsDigestResponse {
  return {
    dataDir: "/data/shop-exports",
    defaultDataDir: "/project/店铺数据",
    configuredDataDir: "/data/shop-exports",
    digestPath: "/data/shop-exports/digest/latest.json",
    digestError: null,
    digest: {
      generated_at: "2026-12-09 13:00:00",
      orders: {
        甲店铺: {
          total_unique_orders: 20,
          gross_paid_orders: 20,
          gross_paid_amount: 500,
          net_orders: 19,
          net_amount: 480,
          cancelled_orders: 0,
          refund_orders: 1,
          refund_amount: 20,
          recent_7d_net_orders: 5,
          recent_7d_net_amount: 150,
          date_range: ["2026-11-10", "2026-12-08"],
          top_skus: [{ label: "甲商品｜全套", orders: 8, qty: 8, amount: 320 }],
        },
        乙店铺: {
          total_unique_orders: 12,
          gross_paid_orders: 12,
          gross_paid_amount: 260,
          net_orders: 12,
          net_amount: 260,
          cancelled_orders: 0,
          refund_orders: 0,
          refund_amount: 0,
          recent_7d_net_orders: 4,
          recent_7d_net_amount: 100,
          date_range: ["2026-11-11", "2026-12-08"],
          top_skus: [{ label: "乙商品｜单科", orders: 6, qty: 6, amount: 180 }],
        },
      },
      datacenter: {
        甲店铺: {
          date_tag: "2026-12-08",
          range_preset: "近7天",
          cards: [["商品点击人数", "171"], ["支付转化率", "10.53%"]],
          product_card: {
            period: "2026-12-01~2026-12-07",
            exposure_users: 1537,
            click_users: 171,
            ctr: 11.13,
            pay_rate: 10.53,
            pay_amount: 236.1,
            pay_users: 18,
            exposures: 4398,
            clicks: 289,
          },
          search_overview: {
            pay_amount: 113.1,
            pay_amount_share: 47.9,
            pay_orders: 9,
            pay_buyers: 9,
            click_users: 89,
            click_rate: 8.74,
            pay_rate: 10.11,
          },
          search_words: [
            {
              word: "故都的秋PPT",
              pay_amount: 22.8,
              pay_orders: 2,
              pay_buyers: 2,
              exposure_users: 9,
              click_users: 3,
              click_rate: 33.33,
              pay_rate: 66.67,
            },
            {
              word: "语法全套课件",
              pay_amount: 49.9,
              pay_orders: 1,
              pay_buyers: 1,
              exposure_users: 20,
              click_users: 1,
              click_rate: 5.0,
              pay_rate: 100.0,
            },
          ],
        },
        乙店铺: {
          date_tag: "2026-12-08",
          range_preset: "近7天",
          cards: [["商品点击人数", "29"], ["支付转化率", "9.47%"]],
        },
      },
    },
  };
}

test("店铺数据看板单列展示店铺排行，并汇总呈现经营指标、商品卡、搜索总览与搜索词明细", async context => {
  setupDom();
  context.mock.method(xiaohongshuProductApi, "shopDigest", async () => sampleResponse());
  const saveDir = context.mock.method(xiaohongshuProductApi, "saveShopDataDir", async (_p: string, dir: string | null) => ({
    ...sampleResponse(),
    dataDir: dir ?? "/project/店铺数据",
    configuredDataDir: dir,
  }));
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ShopOpsDashboardPanel projectId="prod-1" />));
    const text = host.textContent ?? "";
    assert.match(text, /¥740\.00/);
    assert.match(text, /31 单/);
    assert.match(text, /经营指标汇总/);
    assert.match(text, /200/);
    assert.match(text, /2 家店合计/);
    assert.match(text, /10\.0%/);
    assert.match(text, /2 家店均值/);
    assert.match(text, /商品卡报表/);
    assert.match(text, /搜索总览/);
    assert.match(text, /故都的秋PPT/);
    assert.doesNotMatch(text, /高成交笔记|高流量 0 成交潜力笔记/);
    assert.equal(host.querySelector(".feedback-dashboard__topics"), null);
    assert.equal(host.querySelector(".shop-ops__shop-card"), null);

    // 搜索词明细支持点击表头按列升降序排序（默认按支付金额降序 -> 点击「点击人数」切为点击人数降序）
    const wordRows = () => [...host.querySelectorAll('[aria-label="搜索词明细表"] tbody tr td:first-child')].map(n => n.textContent);
    assert.deepEqual(wordRows(), ["语法全套课件", "故都的秋PPT"]);
    const clickHeader = [...host.querySelectorAll<HTMLButtonElement>(".shop-ops__sort-btn")].find(b => (b.textContent ?? "").includes("点击人数"))!;
    await act(async () => clickHeader.click());
    assert.deepEqual(wordRows(), ["故都的秋PPT", "语法全套课件"]);
    await act(async () => clickHeader.click());
    assert.deepEqual(wordRows(), ["语法全套课件", "故都的秋PPT"]);

    // 点击「乙店铺」联动右侧 Top 规格
    const shopBtn = [...host.querySelectorAll<HTMLButtonElement>(".feedback-topics__list button")].find(b =>
      (b.textContent ?? "").includes("乙店铺"),
    )!;
    await act(async () => shopBtn.click());
    assert.match(host.querySelector(".shop-ops__sku-pane")?.textContent ?? "", /乙店铺 · Top 成交商品规格/);
    assert.match(host.querySelector(".shop-ops__sku-pane")?.textContent ?? "", /乙商品｜单科/);

    // 恢复默认目录
    const dirBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find(b =>
      (b.textContent ?? "").includes("切换数据目录"),
    )!;
    await act(async () => dirBtn.click());
    const resetBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(b =>
      b.textContent === "恢复默认目录",
    )!;
    await act(async () => resetBtn.click());
    assert.equal(saveDir.mock.calls.length, 1);
    assert.deepEqual(saveDir.mock.calls[0]?.arguments, ["prod-1", null]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("目录尚无聚合摘要时展示清晰空态引导", async context => {
  setupDom();
  context.mock.method(xiaohongshuProductApi, "shopDigest", async () => ({
    dataDir: "/project/店铺数据",
    defaultDataDir: "/project/店铺数据",
    configuredDataDir: null,
    digestPath: "/project/店铺数据/digest/latest.json",
    digest: null,
    digestError: null,
  }));
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ShopOpsDashboardPanel projectId="prod-1" />));
    assert.match(host.textContent ?? "", /当前目录尚无已聚合的店铺数据摘要/);
    assert.match(host.textContent ?? "", /关联已有目录/);
  } finally {
    await act(async () => root.unmount());
  }
});
