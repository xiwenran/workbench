import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { XiaohongshuProductModule } from "./XiaohongshuProductModule.js";
import { withoutLegacyTemplateDraft } from "./ConversationModule.js";
import { XiaohongshuProductSettings } from "../XiaohongshuProductSettings.js";
import { xiaohongshuProductApi, type ProductSettings, type ProductWorkspace } from "../../lib/xiaohongshu-product-api.js";
import { conversationApi } from "../../lib/conversation-api.js";
import { codexAccountApi } from "../../lib/codex-account-api.js";
import type { BootstrapState } from "../../shared/contracts.js";

const workspace = {
  templates: [{ id: "one", name: "方形参考", previewUrl: "/reference-preview", referencePath: "/project/references/one.png", custom: false }],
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
test("旧模板自动描述只从未发送草稿移除，保留用户文字", () => {
  const old = "使用「方形参考」作为商品图片参考。参考文件：/project/references/one.png。请根据我接下来提供的商品资料制作，结果保存到/project/商品/商品名/批次/，按主图、详情图、规格图分类。";
  assert.equal(withoutLegacyTemplateDraft(`请做阅读资料主图\n${old}`), "请做阅读资料主图");
  assert.equal(withoutLegacyTemplateDraft("请做阅读资料主图"), "请做阅读资料主图");
});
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

test("商品三入口沿用嵌入会话、固定技能，创建模板和参考进入未发送草稿", async context => {
  context.mock.method(xiaohongshuProductApi, "workspace", async () => workspace);
  context.mock.method(codexAccountApi, "subscribe", () => () => {});
  context.mock.method(conversationApi, "preferences", async () => ({ pinnedThreads: [], collapsedCwds: [] }));
  context.mock.method(conversationApi, "savePreferences", async (value: Parameters<typeof conversationApi.savePreferences>[0]) => value);
  context.mock.method(conversationApi, "clientState", async () => ({}));
  context.mock.method(conversationApi, "saveClientState", async () => ({}));
  context.mock.method(conversationApi, "list", async () => ({ threads: [], nextCursor: null }));
  context.mock.method(conversationApi, "recoveryCandidates", async () => []);
  context.mock.method(conversationApi, "skills", async (cwd: string) => ({ cwd, skills: [workspace.bindings.templates, workspace.bindings.drive, workspace.bindings.ops].map(binding => ({ ...binding, description: binding.name, enabled: true })), errors: [] }));
  context.mock.method(conversationApi, "events", () => () => {});
  context.mock.method(conversationApi, "readPage", async (id: string) => ({ thread: { id, cwd: "/project" }, turns: [], nextCursor: null, eventCursor: 0, eventEpoch: "test", historyMode: "native" }));
  const start = context.mock.method(conversationApi, "start", async () => ({ thread: { id: "test-thread", cwd: "/project" } }));
  const send = context.mock.method(conversationApi, "send", async () => { throw new Error("测试边界：不连接真实账号"); });
  const { host, root } = await mount(); let opened = 0;
  const bootstrap = { settings: { projectRoot: "/project" }, projects: [{ id: "p", path: "/project", name: "商品项目", status: "available" }] } as unknown as BootstrapState;
  async function click(text: string) {
    const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent?.includes(text));
    assert.ok(button, text); await act(async () => button.click());
  }
  try {
    await act(async () => root.render(<XiaohongshuProductModule bootstrap={bootstrap} workspaceDirectories={[]} selectedProjectId="p" onSelectProject={() => {}} onOpenSettings={() => opened++} />));
    assert.equal(host.querySelectorAll('nav[aria-label="商品功能"] button').length, 4);
    assert.ok(!host.querySelector(".conversation__nav"));
    assert.equal(host.querySelectorAll(".conversation__composer").length, 1);
    assert.doesNotMatch(host.textContent!, /任务会话|提取码|有效期/);
    assert.equal(host.querySelector(".xhs-product__template-preview img")?.getAttribute("src"), "/reference-preview");
    await act(async () => (host.querySelector(".xhs-product__template-preview") as HTMLButtonElement).click());
    assert.equal(document.querySelector('[aria-label="图片预览"] img')?.getAttribute("src"), "/reference-preview");
    await act(async () => (document.querySelector('[aria-label="关闭弹窗"]') as HTMLButtonElement).click());
    await click("方形参考");
    assert.equal((host.querySelector("textarea") as HTMLTextAreaElement).value, "");
    assert.match(host.querySelector(".conversation__template-binding")?.textContent ?? "", /使用 1 组模板：「方形参考」/);
    assert.doesNotMatch(host.querySelector(".conversation__composer")?.textContent ?? "", /\/project\/references\/one.png/);
    await act(async () => (host.querySelector(".conversation__send") as HTMLButtonElement).click());
    assert.deepEqual(send.mock.calls[0]!.arguments[1]!.productTemplateIds, ["one"]);
    assert.equal(send.mock.calls[0]!.arguments[1]!.text, "请使用已选商品模板制作图片。");
    await click("＋ 创建");
    assert.match((host.querySelector("textarea") as HTMLTextAreaElement).value, /创建一个可复用的商品图片模板/);
    assert.match((host.querySelector("textarea") as HTMLTextAreaElement).value, /\/project\/商品\/商品名\/批次/);
    await click("网盘资料");
    assert.ok(!host.querySelector(".xhs-product__templates"));
    assert.equal(host.querySelectorAll(".conversation__composer").length, 1);
    assert.equal((host.querySelector("textarea") as HTMLTextAreaElement).placeholder, "告诉我需要上传、整理或分享哪些资料…");
    await click("商品上传");
    assert.equal(host.querySelectorAll(".conversation__composer").length, 1);
    assert.equal([...host.querySelectorAll(".xhs-product__main input")].filter(input => !input.closest(".xhs-product__conversation")).length, 0);
    assert.equal(start.mock.callCount(), 1);
    for (const [index, label, binding] of [
      [0, "模板生成", workspace.bindings.templates],
      [1, "网盘资料", workspace.bindings.drive],
      [2, "商品上传", workspace.bindings.upload],
      [3, "店铺数据", workspace.bindings.ops]
    ] as const) {
      await click(label);
      await act(async () => (host.querySelector(".conversation__send") as HTMLButtonElement).click());
      assert.equal(send.mock.callCount(), index + 2);
      assert.deepEqual(send.mock.calls[index + 1]!.arguments[1]!.skillPaths, [binding]);
    }
  } finally { await act(async () => root.unmount()); }
});

test("网盘资料先预览目录清单，再确认上传并回读原批次", async context => {
  context.mock.method(xiaohongshuProductApi, "workspace", async () => ({
    ...workspace, bindings: { ...workspace.bindings, drive: { name: "", path: "" } }
  }));
  const batchId = "a".repeat(32);
  const manifestSha256 = "b".repeat(64);
  const receipt = {
    projectId: "p", accountId: "42", batchId, manifestSha256, sourcePath: "/project/测试",
    remoteDirectory: "/我的资源", fileCount: 1, directoryCount: 1
  };
  const requests: Array<Record<string, unknown>> = [];
  let accountLookups = 0;
  context.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (url === "/api/xiaohongshu-products/drive/upload/directory-account?projectId=p") {
      accountLookups++;
      return Response.json({ projectId: "p", accountId: "42" });
    }
    if (url !== "/api/xiaohongshu-products/drive/upload") return Response.json({}, { status: 404 });
    const request = JSON.parse(String(options.body));
    requests.push(request);
    if (request.phase === "run") throw new Error("连接中断");
    return Response.json({ ...receipt, status: request.phase === "plan" ? "planned" : "complete" });
  });
  context.mock.method(codexAccountApi, "subscribe", () => () => {});
  context.mock.method(conversationApi, "clientState", async () => ({}));
  context.mock.method(conversationApi, "list", async () => ({ threads: [], nextCursor: null }));
  context.mock.method(conversationApi, "recoveryCandidates", async () => []);
  const { host, root } = await mount();
  const bootstrap = { settings: { projectRoot: "/project" }, projects: [{ id: "p", path: "/project", status: "available" }] } as unknown as BootstrapState;
  const button = (label: string) => {
    const found = [...host.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === label);
    assert.ok(found, label);
    return found;
  };
  try {
    await act(async () => root.render(<XiaohongshuProductModule bootstrap={bootstrap} workspaceDirectories={[]} selectedProjectId="p" onSelectProject={() => {}} onOpenSettings={() => {}} />));
    await act(async () => button("网盘资料").click());
    assert.equal(accountLookups, 0);
    await act(async () => button("核对资料授权账号").click());
    host.querySelector<HTMLInputElement>('input[name="sourcePath"]')!.value = "/project/测试";
    host.querySelector<HTMLInputElement>('input[name="remoteDirectory"]')!.value = "/我的资源";
    const submit = (label: string) => act(async () => button(label).closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await submit("生成上传清单");
    assert.deepEqual(requests, [{ mode: "directory", projectId: "p", phase: "plan", sourcePath: "/project/测试", remoteDirectory: "/我的资源", accountId: "42" }]);
    assert.match(host.querySelector('[aria-label="目录上传清单"]')!.textContent!, /待确认.*1 个文件.*\/我的资源/);
    assert.equal(button("确认执行上传").disabled, true);
    const confirmation = host.querySelector<HTMLInputElement>('[aria-label="目录上传清单"] input[type=checkbox]')!;
    await act(async () => { confirmation.checked = true; confirmation.dispatchEvent(new Event("click", { bubbles: true })); });
    assert.equal(button("确认执行上传").disabled, false);
    await act(async () => button("确认执行上传").click());
    assert.deepEqual(requests[1], { mode: "directory", projectId: "p", phase: "run", batchId, manifestSha256, confirmed: true });
    assert.equal(button("确认执行上传").disabled, true);
    assert.match(host.textContent!, /请读取原批次进度/);
    await submit("读取批次进度");
    assert.deepEqual(requests[2], { mode: "directory", projectId: "p", phase: "status", batchId });
    assert.match(host.querySelector('[aria-label="目录上传清单"]')!.textContent!, /已核对/);
  } finally { await act(async () => root.unmount()); }
});

test("进入商品管理回到未结束会话，任务完成后再次进入默认新会话", async context => {
  const cwd = "/project";
  const bootstrap = { settings: { projectRoot: cwd }, projects: [{ id: "p", path: cwd, status: "available" }] } as unknown as BootstrapState;
  let running = true;
  let recovery = false;
  let receive: Parameters<typeof conversationApi.events>[1] | undefined;
  context.mock.method(xiaohongshuProductApi, "workspace", async () => workspace);
  context.mock.method(codexAccountApi, "subscribe", () => () => {});
  context.mock.method(conversationApi, "clientState", async () => ({ "new:/project": { draft: "我的新会话草稿" } }));
  context.mock.method(conversationApi, "saveClientState", async () => ({}));
  context.mock.method(conversationApi, "list", async () => ({
    threads: [
      { id: "newer", cwd, status: { type: "idle" } },
      { id: "unrelated", cwd: "/elsewhere", status: { type: "active" } },
      { id: "original", cwd, status: { type: running ? "active" : "idle" } },
    ], nextCursor: null,
  }));
  context.mock.method(conversationApi, "recoveryCandidates", async () => recovery ? [
    { id: "other-recovery", threadId: "outside", cwd: "/elsewhere", title: "", state: "ready", reason: "", startedAt: "" },
    { id: "original-recovery", threadId: "original", cwd, title: "", state: "review", reason: "", startedAt: "" },
  ] : []);
  const readPage = context.mock.method(conversationApi, "readPage", async (id: string) => ({
    thread: { id, cwd }, turns: [{ id: "turn", status: running ? "inProgress" : "completed" }],
    nextCursor: null, eventCursor: 0, eventEpoch: "test", historyMode: "native",
  }));
  context.mock.method(conversationApi, "events", (_id: string, callback: Parameters<typeof conversationApi.events>[1]) => {
    receive = callback;
    return () => {};
  });
  const send = context.mock.method(conversationApi, "send", async () => ({ turnId: "unexpected" }));
  const start = context.mock.method(conversationApi, "start", async () => ({ thread: { id: "unexpected" } }));
  const resume = context.mock.method(conversationApi, "resumeRecovery", async () => ({ turnId: "unexpected" }));
  const { host, root } = await mount();
  const render = (active: boolean) => act(async () => root.render(<XiaohongshuProductModule bootstrap={bootstrap} workspaceDirectories={[]} selectedProjectId="p" active={active} onSelectProject={() => {}} onOpenSettings={() => {}} />));
  const input = () => host.querySelector<HTMLTextAreaElement>("textarea")!;
  try {
    await render(true);
    assert.equal(readPage.mock.calls[0]?.arguments[0], "original");
    assert.equal(input().value, "");
    const originalReads = readPage.mock.callCount();
    await render(false);
    await render(true);
    assert.equal(readPage.mock.callCount(), originalReads);

    await render(false);
    running = false;
    await act(async () => receive?.({ method: "turn/completed", params: { threadId: "original", turn: { id: "turn", status: "completed" } } }));
    await render(true);
    assert.equal(input().value, "我的新会话草稿");
    assert.ok(host.querySelector(".conversation__empty"));

    await render(false);
    recovery = true;
    await render(true);
    assert.equal(readPage.mock.calls.at(-1)?.arguments[0], "original");
    assert.equal(input().value, "");
    assert.equal(send.mock.callCount() + start.mock.callCount() + resume.mock.callCount(), 0);
  } finally { await act(async () => root.unmount()); }
});

test("Rust 商品工作区预览模板组，按用途建会话并在回执丢失时复用发送编号", async context => {
  const { host, root } = await mount();
  Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: { invoke: async () => undefined } });
  const workspaceResponse = { projectId: "p", templates: [{ id: "college", name: "蓝黄学院", custom: false,
    previewUrl: "/api/xiaohongshu-products/templates/college/preview", referencePath: "/resources/product-templates/college.png",
    images: ["college", "college-note"].map(id => ({ id, name: id, custom: false,
      previewUrl: `/api/xiaohongshu-products/templates/${id}/preview`, referencePath: `/resources/product-templates/${id}.png` })) }], outputDirectory: "/project/商品" };
  const calls: Array<{ task: string; requestId: string; templateIds: string[] }> = [];
  const turns: Array<{ path: string; body: Record<string, unknown> }> = [];
  context.mock.method(globalThis, "fetch", async (resource, options) => {
    const path = String(resource);
    if (path === "/api/xiaohongshu-products/workspace?projectId=p") return Response.json(workspaceResponse);
    if (path === "/api/xiaohongshu-products/conversations") {
      const body = JSON.parse(String(options?.body)); calls.push(body);
      const id = `thread-${body.task}`;
      const name = body.task === "drive" ? "baidu-netdisk" : "xiaohongshu-product-upload";
      const images = body.templateIds.length ? workspaceResponse.templates[0]!.images.map(image => ({ type: "localImage", name: image.name, path: image.referencePath })) : [];
      return Response.json({ thread: { id, cwd: "/project", name: id }, link: { threadId: id, cwd: "/project", projectId: "p", historySource: { projectId: "p", productWorkspace: { task: body.task } } },
        draftState: { attachments: [...images, { type: "skill", name, path: `/actual/skills/${name}/SKILL.md` }] } });
    }
    if (/^\/api\/conversations\/thread-\w+\/turns$/.test(path)) {
      turns.push({ path, body: JSON.parse(String(options?.body)) });
      return turns.length === 1 ? Response.json({ error: "模拟回执中断" }, { status: 502 }) : Response.json({ turnId: `turn-${turns.length}` });
    }
    if (path === "/api/codex/account/status") return Response.json({ models: [], rateLimits: [] });
    if (path.endsWith("/queue")) return Response.json({ queued: null });
    return Response.json({ error: "隔离样本未连接该服务" }, { status: 404 });
  });
  context.mock.method(codexAccountApi, "subscribe", () => () => {});
  context.mock.method(conversationApi, "clientState", async () => ({}));
  context.mock.method(conversationApi, "saveClientState", async () => ({}));
  context.mock.method(conversationApi, "events", () => () => {});
  const bootstrap = { settings: { projectRoot: "/project" }, projects: [{ id: "p", path: "/project", name: "商品项目", status: "available" }] } as unknown as BootstrapState;
  const click = (label: string) => act(async () => ([...host.querySelectorAll("button")].find(button => button.textContent?.includes(label)) as HTMLButtonElement).click());
  const composer = () => host.querySelector(".xhs-product__conversation:not([hidden])")!;
  const send = () => act(async () => (composer().querySelector(".conversation__send") as HTMLButtonElement).click());
  async function type(text: string) {
    const input = composer().querySelector("textarea")!;
    await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, text); input.dispatchEvent(new window.Event("input", { bubbles: true })); });
  }
  try {
    await act(async () => root.render(<XiaohongshuProductModule bootstrap={bootstrap} workspaceDirectories={[]} selectedProjectId="p" onSelectProject={() => {}} onOpenSettings={() => {}} />));
    assert.ok(composer().querySelector("textarea"));
    assert.equal(host.querySelector(".xhs-product__template-preview img")?.getAttribute("src"), workspaceResponse.templates[0]!.previewUrl);
    await act(async () => (host.querySelector(".xhs-product__template-preview") as HTMLButtonElement).click());
    assert.equal(document.querySelector('[aria-label="图片预览"] img')?.getAttribute("src"), workspaceResponse.templates[0]!.previewUrl);
    await act(async () => (document.querySelector('[aria-label="关闭弹窗"]') as HTMLButtonElement).click());
    await click("蓝黄学院"); await send();
    assert.match(host.textContent!, /模拟回执中断/);
    await send();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.templateIds, ["college"]);
    assert.deepEqual(turns[1], turns[0]);
    assert.equal(typeof turns[0]?.body.submissionId, "string");
    assert.deepEqual((turns[0]?.body.attachments as Array<{ path: string }>).map(file => file.path), [
      "/resources/product-templates/college.png", "/resources/product-templates/college-note.png", "/actual/skills/xiaohongshu-product-upload/SKILL.md"
    ]);

    await click("网盘资料"); await type("资料查询");
    await click("商品上传"); await type("核对商品"); await send();
    await click("网盘资料");
    assert.equal(composer().querySelector("textarea")?.value, "资料查询");
    await send();
    assert.deepEqual(calls.map(call => call.task), ["templates", "upload", "drive"]);
    assert.deepEqual(turns.slice(2).map(turn => turn.path), ["/api/conversations/thread-upload/turns", "/api/conversations/thread-drive/turns"]);
    assert.equal((turns.at(-1)?.body.attachments as Array<{ name: string }>)[0]?.name, "baidu-netdisk");
  } finally {
    await act(async () => root.unmount());
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  }
});

test("商品工作区异常保留导航并支持重试，不启用缺绑定或目录的入口", async context => {
  const { host, root } = await mount();
  const bootstrap = { settings: { projectRoot: "/project" }, projects: [{ id: "p", path: "/project", name: "商品项目", status: "available" }] } as unknown as BootstrapState;
  let response: unknown = { projectId: "wrong", templates: [] };
  context.mock.method(globalThis, "fetch", async () => Response.json(response));
  try {
    await act(async () => root.render(<XiaohongshuProductModule bootstrap={bootstrap} workspaceDirectories={[]} selectedProjectId="p" onSelectProject={() => {}} onOpenSettings={() => {}} />));
    assert.equal(host.querySelectorAll('nav[aria-label="商品功能"] button').length, 4);
    assert.match(host.querySelector('[role="alert"]')!.textContent!, /商品工作区资料不完整/);
    response = { templates: [], bindings: { templates: { name: "xiaohongshu-product-upload", path: "fake/SKILL.md" } } };
    await act(async () => (host.querySelector('[role="alert"] button') as HTMLButtonElement).click());
    assert.match(host.textContent!, /保存位置未返回/);
    assert.match(host.textContent!, /会话入口尚未就绪/);
    assert.equal(host.querySelector<HTMLButtonElement>(".xhs-product__link")?.disabled, true);
    assert.ok(!host.querySelector(".conversation__composer"));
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
    const input = host.querySelector<HTMLInputElement>('input[aria-label="连接凭据"]')!;
    await act(async () => {
      // linkedom does not implement React's browser input value tracker.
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
