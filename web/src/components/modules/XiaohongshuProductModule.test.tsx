import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { XiaohongshuProductModule } from "./XiaohongshuProductModule.js";
import { XiaohongshuProductSettings } from "../XiaohongshuProductSettings.js";
import { xiaohongshuProductApi, type ProductSettings, type ProductWorkspace } from "../../lib/xiaohongshu-product-api.js";
import type { BootstrapState } from "../../shared/contracts.js";

const workspace = {
  templates: [
    { id: "one", name: "方形参考", previewUrl: "/reference-preview", referencePath: "/project/references/one.png", custom: false },
    { id: "custom-1", name: "自建主图", previewUrl: "/custom-preview", referencePath: "/project/references/custom.png", custom: true },
  ],
  bindings: {
    templates: { name: "xiaohongshu-product-upload", path: "/runtime/skills/product/SKILL.md" },
    drive: { name: "baidu-netdisk", path: "/runtime/skills/drive/SKILL.md" },
    upload: { name: "xiaohongshu-product-upload", path: "/runtime/skills/product/SKILL.md" },
    ops: { name: "xiaohongshu-shop-ops", path: "/runtime/skills/shop-ops/SKILL.md" }
  }, outputDirectory: "/project/商品", configPath: "/project/.workbench/products.json"
} satisfies ProductWorkspace;

const settings: ProductSettings = {
  mcp: { url: "https://example.test/mcp", tokenConfigured: true },
  upload: { clientId: "client", accessTokenConfigured: true },
  qianfan: { bitBrowserUrl: "http://localhost:1234", windowId: "window", shopName: "测试店铺" },
  feishu: { appId: "app", appToken: "base", productTableId: "products", skuTableId: "skus" }, capabilities: { secretStorage: true }
};

async function mount() {
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "localhost", port: "5274" } });
  const values = new Map<string, string>();
  Object.defineProperty(window, "localStorage", { configurable: true, value: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div"); document.body.append(host);
  return { host, root: createRoot(host) };
}

test("商品管理单页保留商品模板预览、自建模板删除确认与设置入口，不渲染对话模块", async context => {
  context.mock.method(xiaohongshuProductApi, "workspace", async () => workspace);
  const trashed: string[] = [];
  context.mock.method(xiaohongshuProductApi, "trashTemplate", async (id: string) => {
    trashed.push(id);
    return { trashed: true };
  });
  const { host, root } = await mount();
  let opened = 0;
  const bootstrap = { settings: { projectRoot: "/project" }, projects: [{ id: "p", path: "/project", name: "商品项目", status: "available" }] } as unknown as BootstrapState;
  try {
    await act(async () => root.render(<XiaohongshuProductModule bootstrap={bootstrap} selectedProjectId="p" onOpenSettings={() => opened++} />));
    assert.ok(host.querySelector(".xhs-product__templates"));
    assert.equal(host.querySelector(".xhs-product__conversation"), null);
    assert.equal(host.querySelector(".conversation__composer"), null);
    assert.equal(host.querySelector(".xhs-product__template-preview img")?.getAttribute("src"), "/reference-preview");

    await act(async () => (host.querySelector(".xhs-product__template-preview") as HTMLButtonElement).click());
    assert.equal(document.querySelector('[aria-label="图片预览"] img')?.getAttribute("src"), "/reference-preview");
    await act(async () => (document.querySelector('[aria-label="关闭弹窗"]') as HTMLButtonElement).click());

    const deleteBtn = host.querySelector<HTMLButtonElement>('[aria-label="删除模板 自建主图"]');
    assert.ok(deleteBtn);
    await act(async () => deleteBtn.click());
    const confirm = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(btn => btn.textContent?.trim() === "删除");
    assert.ok(confirm);
    await act(async () => confirm.click());
    assert.deepEqual(trashed, ["custom-1"]);

    const settingsBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find(btn => btn.textContent?.trim() === "商品设置");
    assert.ok(settingsBtn);
    await act(async () => settingsBtn.click());
    assert.equal(opened, 1);
  } finally { await act(async () => root.unmount()); }
});

test("商品工作区异常支持重试，缺失保存目录时显示告警", async context => {
  const { host, root } = await mount();
  const bootstrap = { settings: { projectRoot: "/project" }, projects: [{ id: "p", path: "/project", name: "商品项目", status: "available" }] } as unknown as BootstrapState;
  let response: unknown = { projectId: "wrong", templates: [] };
  context.mock.method(globalThis, "fetch", async () => Response.json(response));
  try {
    await act(async () => root.render(<XiaohongshuProductModule bootstrap={bootstrap} selectedProjectId="p" onOpenSettings={() => {}} />));
    assert.match(host.querySelector('[role="alert"]')!.textContent!, /商品工作区资料不完整/);
    response = { templates: [], bindings: {} };
    await act(async () => (host.querySelector('[role="alert"] button') as HTMLButtonElement).click());
    assert.match(host.textContent!, /保存位置未返回/);
  } finally { await act(async () => root.unmount()); }
});

test("商品设置不回显凭据，保存后清空，检查显示服务真实结果", async context => {
  context.mock.method(xiaohongshuProductApi, "settings", async () => structuredClone(settings));
  const updates = context.mock.method(xiaohongshuProductApi, "updateSettings", async () => structuredClone(settings));
  const secret = context.mock.method(xiaohongshuProductApi, "setSecret", async () => ({}));
  context.mock.method(xiaohongshuProductApi, "check", async () => ({ status: "unavailable", message: "连接未就绪" }));
  const { host, root } = await mount();
  try {
    await act(async () => root.render(<XiaohongshuProductSettings />));
    const passwords = [...host.querySelectorAll<HTMLInputElement>('input[type="password"]')];
    assert.deepEqual(passwords.map(input => input.getAttribute("aria-label")), ["连接凭据", "上传凭据"]);
    assert.ok(passwords.every(input => input.value === ""));
    const input = host.querySelector<HTMLInputElement>('input[type="password"][aria-label="连接凭据"]')!;
    await act(async () => {
      const propsKey = Object.keys(input).find(key => key.startsWith("__reactProps$"));
      assert.ok(propsKey);
      const props = (input as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[propsKey]!;
      props.onChange({ target: { value: "replacement-private-value" } });
    });
    const save = host.querySelector<HTMLButtonElement>('button[aria-label="保存连接凭据"]')!;
    await act(async () => save.click());
    assert.equal(secret.mock.callCount(), 1);
    assert.deepEqual(secret.mock.calls[0]!.arguments, ["mcpToken", "replacement-private-value"]);
    assert.equal((host.querySelector('input[type="password"]') as HTMLInputElement).value, "");
    assert.doesNotMatch(host.innerHTML, /replacement-private-value/);
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "保存设置")!.click());
    assert.equal(updates.mock.callCount(), 1);
    assert.equal(JSON.stringify(updates.mock.calls[0]!.arguments).includes("tokenConfigured"), false);
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "检查资料连接")!.click());
    assert.equal(host.querySelector('[role="status"]')!.textContent, "连接未就绪");
  } finally { await act(async () => root.unmount()); }
});

test("安全存储不可用时禁用所有凭据写入", async context => {
  context.mock.method(xiaohongshuProductApi, "settings", async () => ({ ...settings, capabilities: { secretStorage: false } }));
  const { host, root } = await mount();
  try {
    await act(async () => root.render(<XiaohongshuProductSettings />));
    assert.ok([...host.querySelectorAll<HTMLInputElement>('input[type="password"]')].every(input => input.disabled));
    assert.ok([...host.querySelectorAll<HTMLButtonElement>("button")].filter(button => /凭据|密钥/.test(button.textContent!)).every(button => button.disabled));
  } finally { await act(async () => root.unmount()); }
});
