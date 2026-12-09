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
          note_rows: 10,
          note_reads: 1000,
          note_clicks: 80,
          note_pay_orders: 6,
          note_pay_amount: 180,
          top_deal_notes: [
            { title: "爆款成交笔记", author: "作者甲", reads: 400, clicks: 40, likes: 12, collects: 18, pay_orders: 4, pay_amount: 120 },
          ],
          potential_zero_deal_notes: [
            { title: "高点击未转化笔记", author: "作者甲", reads: 300, clicks: 25, likes: 8, collects: 9, pay_orders: 0, pay_amount: 0 },
          ],
        },
      },
    },
  };
}

test("店铺数据看板汇总多店经营概况，并支持点击店铺联动规格与切换目录", async context => {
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
    assert.match(text, /爆款成交笔记/);
    assert.match(text, /高点击未转化笔记/);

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
