import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import fs, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { KnowledgeSavePanel } from "./KnowledgeSavePanel.js";
import { knowledgeApi, KnowledgeApiError } from "../lib/knowledge-api.js";
import { projectContentApi } from "../lib/project-content-api.js";
import { KnowledgeLibrary } from "../../../packages/core/src/knowledge-library.js";
import { KnowledgeSaveService, KnowledgeSaveError } from "../../../packages/core/src/knowledge-save-service.js";
import { saveProjectTextContent, listProjectContents } from "../../../packages/core/src/project-content-store.js";

test("MOC 可选流程显式预览确认，重复/缺页/结构失败保留知识页成功，实际追加读回", async () => {
  const original = { ...knowledgeApi }; const originalList = projectContentApi.list;
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-moc-component-"))); const project = path.join(temp, "project"); const vault = path.join(temp, "vault");
  await fs.mkdir(project); await fs.mkdir(path.join(vault, "项目/样本"), { recursive: true });
  const item = await saveProjectTextContent(project, { title: "MOC 合成草稿", text: "# 知识页\n\n隔离组件确认样本。" });
  const mocFile = path.join(vault, "项目/样本/MOC.md"); await fs.writeFile(mocFile, "# 样本项目\n\n## 延伸阅读\n");
  const library = new KnowledgeLibrary(path.join(temp, "app")); await library.register({ root: vault, allowedDirectories: ["项目/样本"], enabled: true, readonly: true });
  const service = new KnowledgeSaveService(library, async () => ({ path: project })); let previews = 0; let confirms = 0; let failConfirm = false; let hideMoc = false;
  knowledgeApi.status = () => library.status(); knowledgeApi.list = async (directory) => { const value = await library.list(directory); return hideMoc ? { ...value, entries: value.entries.filter((entry) => entry.name !== "MOC.md") } : value; };
  knowledgeApi.previewSave = (input) => service.preview(input); knowledgeApi.confirmSave = (input) => service.confirm(input);
  knowledgeApi.previewMoc = async (input) => { previews++; try { return await service.previewMoc(input); } catch (cause) { if (cause instanceof KnowledgeSaveError) throw new KnowledgeApiError(cause.message, cause.code, [], cause.target, cause.stage); throw cause; } };
  knowledgeApi.confirmMoc = async (input) => { confirms++; if (failConfirm) throw new KnowledgeApiError("追加已执行但尚未核实", "READBACK_FAILED", [], mocFile, "appended_unverified"); return service.confirmMoc(input); };
  projectContentApi.list = () => listProjectContents(project);
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLSelectElement: window.HTMLSelectElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll("button")].find((entry) => entry.textContent === text)!;
  async function ready(predicate: () => boolean) { for (let n = 0; n < 100; n++) { if (predicate()) return; await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); }); } assert.fail(host.textContent!); }
  async function click(text: string) { await act(async () => button(text).click()); await ready(() => !button("刷新项目草稿与目录").disabled); }
  async function select(label: string, value: string) { const field = host.querySelector(`[aria-label="${label}"]`)!; await act(async () => { const options = [...field.querySelectorAll("option")]; for (const option of options) option.selected = false; options.find((option) => option.value === value)!.selected = true; field.dispatchEvent(new window.Event("change", { bubbles: true })); }); }
  async function snapshot(name: string) {
    const folder = path.resolve(".tmp/knowledge-moc-20261009/component"); await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, name + ".html"), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="stylesheet" href="../../../web/src/styles.css"><link rel="stylesheet" href="../../../web/src/settings.css"></head><body><main class="studio-settings-main" style="max-width:1000px;margin:24px auto;padding:24px"><div class="studio-settings-main__body">${host.innerHTML}</div></main></body></html>`);
  }
  const savedVisible = () => !!host.querySelector('[aria-label="单篇知识页读回结果"]');
  try {
    await act(async () => root.render(<KnowledgeSavePanel projectId="fixture" />)); await ready(() => !button("刷新项目草稿与目录").disabled);
    assert.equal(host.querySelector('[aria-label="可选项目导航补链"]'), null);
    await select("入库项目草稿", item.id); const field = host.querySelector('[aria-label="新知识页文件名"]') as HTMLInputElement; field.type = "text";
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "知识页.md"); field.dispatchEvent(new window.Event("input", { bubbles: true })); });
    await click("预览这篇知识页"); await click("确认新建这一篇知识页"); assert.ok(savedVisible()); assert.equal(previews, 0); assert.equal(confirms, 0);
    await snapshot("saved-before-moc"); await click("查看同项目已有导航页"); await select("项目导航页", "项目/样本/MOC.md");
    await click("预览导航页新增链接"); assert.equal(confirms, 0); assert.equal(await fs.readFile(mocFile, "utf8"), "# 样本项目\n\n## 延伸阅读\n"); await snapshot("moc-preview");
    failConfirm = true; await click("确认只追加这一条导航链接"); assert.ok(savedVisible()); assert.match(host.textContent!, /最终结果尚未核实/); await snapshot("moc-unverified");
    failConfirm = false; await click("预览导航页新增链接"); await click("确认只追加这一条导航链接"); assert.ok(savedVisible()); assert.ok(host.querySelector('[aria-label="导航页读回结果"]')); assert.match(await fs.readFile(mocFile, "utf8"), /\[\[项目\/样本\/知识页\]\]/); await snapshot("moc-saved");
    // 保留知识页成功，用跳过重置可选流程入口。
    await click("刷新项目草稿与目录"); await select("入库项目草稿", item.id); await select("知识页保存方式", "append"); await select("已有知识页", "项目/样本/知识页.md"); await click("预览这篇知识页"); await click("确认只追加这一篇知识页");
    await click("查看同项目已有导航页"); await select("项目导航页", "项目/样本/MOC.md"); await click("预览导航页新增链接"); assert.ok(savedVisible()); assert.match(host.textContent!, /已包含这篇知识页/); assert.equal(host.querySelector('[aria-label="导航补链预览"]'), null); await snapshot("moc-duplicate");
    await fs.writeFile(mocFile, "## 延伸阅读\n## 其他章节\n"); await click("预览导航页新增链接"); assert.ok(savedVisible()); assert.match(host.textContent!, /请手动处理/); await snapshot("moc-unsupported");
    await click("跳过本次导航补链"); assert.ok(savedVisible()); assert.match(host.textContent!, /已跳过/);
    hideMoc = true; await click("刷新项目草稿与目录"); await select("入库项目草稿", item.id); await select("已有知识页", "项目/样本/知识页.md"); await click("预览这篇知识页"); await click("确认只追加这一篇知识页"); await click("查看同项目已有导航页"); assert.ok(savedVisible()); assert.match(host.textContent!, /没有已存在的导航页/); await snapshot("moc-missing");
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeApi, original); projectContentApi.list = originalList; }
});

test("草稿交接核对项目、有效期和真实清单，无连接与异步过期结果不误选或自动写库", async () => {
  const original = { ...knowledgeApi }; const originalList = projectContentApi.list;
  const item = { id: "handoff-draft", title: "交接样本", kind: "text" as const, tool: "创作会话", status: "draft" as const, path: "/fixture/project/content/items/handoff-draft.md", timestamp: 1 };
  let connected = true; let present = true; let previews = 0; let confirms = 0; let contentReads = 0; const consumed: string[] = [];
  let release: (() => void) | undefined; let gate: Promise<void> | undefined;
  knowledgeApi.status = async () => ({ configured: connected, connection: connected ? { root: "/fixture/wiki", allowedDirectories: ["项目/样本"], enabled: true, readonly: true } : null, health: { ok: connected } });
  knowledgeApi.list = async () => ({ entries: [], truncated: false });
  projectContentApi.list = async () => { contentReads++; await gate; return present ? [item] : []; };
  knowledgeApi.previewSave = async () => { previews++; throw new Error("不能自动预览"); };
  knowledgeApi.confirmSave = async () => { confirms++; throw new Error("不能自动写库"); };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLSelectElement: window.HTMLSelectElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const render = async (requestId: string, projectId = "project", createdAt = Date.now()) => {
    await act(async () => root.render(<React.StrictMode><KnowledgeSavePanel projectId={projectId} handoff={{ requestId, projectId: "project", contentId: item.id, createdAt }} onHandoffConsumed={(id) => consumed.push(id)} /></React.StrictMode>));
  };
  const selection = () => (host.querySelector('[aria-label="入库项目草稿"]') as HTMLSelectElement)?.value || "";
  try {
    await render("valid"); assert.equal(selection(), item.id); assert.deepEqual(consumed, ["valid"]);
    await render("changed", "other"); assert.equal(selection(), ""); assert.match(host.textContent!, /项目已切换/);
    await render("expired", "project", Date.now() - 11 * 60 * 1000); assert.equal(selection(), ""); assert.match(host.textContent!, /交接已过期/);
    present = false; await render("missing"); assert.equal(selection(), ""); assert.match(host.textContent!, /草稿已不存在/);
    connected = false; const before = contentReads; await render("disconnected"); assert.equal(contentReads, before); assert.equal(selection(), ""); assert.match(host.textContent!, /请先在设置中连接并启用知识库/); assert.doesNotMatch(host.textContent!, /保存未完成/);
    connected = true; present = true; gate = new Promise<void>((resolve) => { release = resolve; }); await render("slow");
    await render("new-project", "other"); await act(async () => release!()); gate = undefined;
    assert.equal(selection(), ""); assert.match(host.textContent!, /项目已切换/); assert.ok(!consumed.includes("slow"));
    assert.equal(previews, 0); assert.equal(confirms, 0); assert.equal(host.querySelector('[aria-label="单篇知识页保存预览"]'), null);
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeApi, original); projectContentApi.list = originalList; }
});

test("初始未登记与刷新未启用仅显示前置提示；不可预览确认，其他连接错误仍明确报错", async () => {
  const original = { ...knowledgeApi }; const originalList = projectContentApi.list;
  let status: Awaited<ReturnType<typeof knowledgeApi.status>> = { configured: false, connection: null, health: { ok: false, code: "NOT_CONFIGURED", error: "尚未登记知识库" } };
  let previews = 0; let confirms = 0; let directoryReads = 0; let contentReads = 0;
  knowledgeApi.status = async () => status;
  knowledgeApi.list = async () => { directoryReads++; throw new Error("未连接时不读取目录"); };
  knowledgeApi.previewSave = async () => { previews++; throw new Error("未连接时不预览"); };
  knowledgeApi.confirmSave = async () => { confirms++; throw new Error("未连接时不确认"); };
  // 未登记的前置提示不应等待无关草稿请求；模拟该请求永不返回。
  projectContentApi.list = async () => { contentReads++; return new Promise(() => undefined); };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLSelectElement: window.HTMLSelectElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll("button")].find((entry) => entry.textContent === text)!;
  function assertPrerequisite() {
    assert.match(host.textContent!, /请先在设置中连接并启用知识库，再选择保存目录/);
    assert.equal(host.querySelector('[role="alert"]'), null);
    assert.doesNotMatch(host.textContent!, /知识页保存未完成/);
    assert.equal(button("预览这篇知识页").disabled, true);
    assert.equal(button("确认新建这一篇知识页"), undefined);
    assert.equal(button("刷新项目草稿与目录").disabled, false);
    assert.equal(contentReads, 0);
  }
  try {
    await act(async () => root.render(<React.StrictMode><KnowledgeSavePanel projectId="fixture" /></React.StrictMode>)); assertPrerequisite();
    status = { configured: true, connection: { root: "/fixture", allowedDirectories: ["项目/样本"], enabled: false, readonly: true }, health: { ok: true } };
    await act(async () => button("刷新项目草稿与目录").click()); assertPrerequisite();
    assert.equal(previews, 0); assert.equal(confirms, 0); assert.equal(directoryReads, 0);
    status = { ...status, connection: { ...status.connection!, enabled: true }, health: { ok: false, code: "PATH_MISSING", error: "已登记的知识库目录不存在" } };
    await act(async () => button("刷新项目草稿与目录").click());
    assert.match(host.querySelector('[role="alert"]')!.textContent!, /已登记的知识库目录不存在/);
    assert.doesNotMatch(host.textContent!, /请先在设置中连接并启用知识库/);
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeApi, original); projectContentApi.list = originalList; }
});

test("已有页组件选择、原文与新增完整预览、切换清空、确认一次和实际追加失败回执", async () => {
  const original = { ...knowledgeApi }; const originalList = projectContentApi.list;
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-append-component-")));
  const project = path.join(temp, "project"); const vault = path.join(temp, "vault"); const folder = path.join(vault, "项目", "样本");
  await fs.mkdir(project); await fs.mkdir(folder, { recursive: true });
  const item = await saveProjectTextContent(project, { title: "追加草稿", text: "## 本次知识补充\n\n新增经验完整保留。\nAPPEND_COMPONENT_END" });
  const old = "\uFEFF# 已有知识页\r\n\r\n已有原文保持不变。";
  const target = path.join(folder, "已有知识.md"); await fs.writeFile(target, old);
  await fs.writeFile(path.join(folder, "另一篇.md"), "另一篇原文"); await fs.writeFile(path.join(folder, "无关.txt"), "不可追加");
  const library = new KnowledgeLibrary(path.join(temp, "app")); await library.register({ root: vault, allowedDirectories: ["项目/样本"], enabled: true, readonly: true });
  let failure: "none" | "partial" | "unverified" = "none";
  class Writer extends KnowledgeSaveService {
    protected override async writeContent(handle: FileHandle, content: string) {
      if (failure === "partial") { await handle.writeFile("部分追加"); throw new Error("合成写入失败"); }
      await super.writeContent(handle, content);
      if (failure === "unverified") await fs.appendFile(target, "外部竞争内容");
    }
  }
  const service = new Writer(library, async () => ({ path: project }));
  let confirms = 0; let gate: Promise<void> | undefined; let release!: () => void;
  knowledgeApi.status = () => library.status(); knowledgeApi.list = (directory) => library.list(directory);
  knowledgeApi.previewSave = (input) => service.preview(input);
  knowledgeApi.confirmSave = async (input) => {
    confirms++; await gate;
    try { return await service.confirm(input); }
    catch (error) { if (error instanceof KnowledgeSaveError) throw new KnowledgeApiError(error.message, error.code, error.partialCreatedPaths, error.target, error.stage); throw error; }
  };
  projectContentApi.list = () => listProjectContents(project);
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLSelectElement: window.HTMLSelectElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll("button")].find((entry) => entry.textContent === text)!;
  async function ready(predicate: () => boolean) {
    for (let n = 0; n < 100; n++) { if (predicate()) return; await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); }); }
    assert.fail("追加组件异步读取未完成：" + host.textContent);
  }
  async function select(label: string, value: string) {
    const field = host.querySelector(`[aria-label="${label}"]`) as HTMLSelectElement;
    await act(async () => { const options = [...field.querySelectorAll("option")]; for (const option of options) option.selected = false; options.find((option) => option.value === value)!.selected = true; field.dispatchEvent(new window.Event("change", { bubbles: true })); });
  }
  async function preview() { await act(async () => button("预览这篇知识页").click()); await ready(() => !!host.querySelector('[aria-label="单篇知识页保存预览"]')); }
  async function snapshot(name: string) {
    const evidence = path.resolve(".tmp/knowledge-append-20261009/component"); await fs.mkdir(evidence, { recursive: true });
    await fs.writeFile(path.join(evidence, name + ".html"), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>图言追加组件隔离渲染</title><link rel="stylesheet" href="../../../web/src/styles.css"><link rel="stylesheet" href="../../../web/src/settings.css"></head><body><main class="studio-settings-main" style="max-width:1000px;margin:24px auto;padding:24px"><div class="studio-settings-main__body">${host.innerHTML}</div></main></body></html>`);
  }
  try {
    await act(async () => root.render(<React.StrictMode><KnowledgeSavePanel projectId="fixture" /></React.StrictMode>));
    await ready(() => !button("刷新项目草稿与目录").disabled && host.querySelector('[aria-label="入库项目草稿"]')!.querySelectorAll("option").length === 2);
    await select("入库项目草稿", item.id); await select("知识页保存方式", "append");
    const files = host.querySelector('[aria-label="已有知识页"]')!;
    assert.match(files.textContent!, /已有知识.md/); assert.doesNotMatch(files.textContent!, /无关.txt/); assert.equal(button("预览这篇知识页").disabled, true);
    await select("已有知识页", "项目/样本/已有知识.md"); await preview();
    assert.equal(host.querySelector('[aria-label="追加前原文"] code')!.textContent, old);
    assert.match(host.querySelector('[aria-label="本次新增内容"] code')!.textContent!, /APPEND_COMPONENT_END\n$/);
    const finalDetails = host.querySelector('[aria-label="保存后完整正文"]')!.closest("details")!;
    const diffDetails = host.querySelector('[aria-label="追加差异"]')!.closest("details")!;
    assert.equal(finalDetails.hasAttribute("open"), false); assert.equal(diffDetails.hasAttribute("open"), false);
    await act(async () => { finalDetails.setAttribute("open", ""); diffDetails.setAttribute("open", ""); });
    assert.ok(finalDetails.hasAttribute("open")); assert.ok(diffDetails.hasAttribute("open"));
    assert.equal(host.querySelector('[aria-label="保存后完整正文"] code')!.textContent, old + host.querySelector('[aria-label="本次新增内容"] code')!.textContent);
    assert.match(host.querySelector('[aria-label="追加差异"]')!.textContent!, /原文完整保留/);
    assert.match(host.textContent!, new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(await fs.readFile(target, "utf8"), old); assert.equal(confirms, 0); await snapshot("append-expanded-preview");
    await act(async () => { finalDetails.removeAttribute("open"); diffDetails.removeAttribute("open"); }); await snapshot("append-preview");
    await select("已有知识页", "项目/样本/另一篇.md"); assert.equal(host.querySelector('[aria-label="单篇知识页保存预览"]'), null);
    await select("已有知识页", "项目/样本/已有知识.md"); await preview();
    await select("知识页保存方式", "create_only"); assert.equal(host.querySelector('[aria-label="单篇知识页保存预览"]'), null); assert.ok(host.querySelector('[aria-label="新知识页文件名"]'));
    await select("知识页保存方式", "append"); await select("已有知识页", "项目/样本/已有知识.md"); await preview();
    await select("入库项目草稿", ""); assert.equal(host.querySelector('[aria-label="单篇知识页保存预览"]'), null);
    await select("入库项目草稿", item.id); await preview();
    gate = new Promise<void>((resolve) => { release = resolve; });
    await act(async () => { const confirm = button("确认只追加这一篇知识页"); confirm.click(); confirm.click(); }); assert.equal(confirms, 1);
    await act(async () => release()); gate = undefined; await ready(() => !!host.querySelector('[aria-label="单篇知识页读回结果"]'));
    assert.match(host.textContent!, /已追加并读回核对/); assert.ok((await fs.readFile(target, "utf8")).startsWith(old)); await snapshot("append-saved");
    const other = path.join(folder, "另一篇.md"); await select("已有知识页", "项目/样本/另一篇.md"); await preview(); failure = "partial";
    await act(async () => button("确认只追加这一篇知识页").click()); await ready(() => !button("刷新项目草稿与目录").disabled);
    assert.equal(host.querySelector('[aria-label="单篇知识页读回结果"]'), null); assert.match(host.textContent!, /可能已追加部分内容/); assert.doesNotMatch(host.textContent!, /已创建|本次未写入/);
    assert.ok(host.textContent!.includes(other)); assert.equal(await fs.readFile(other, "utf8"), "另一篇原文部分追加"); await snapshot("append-partial");
    failure = "none"; await select("已有知识页", "项目/样本/已有知识.md"); await preview(); await fs.appendFile(target, "修改");
    await act(async () => button("确认只追加这一篇知识页").click()); await ready(() => !button("刷新项目草稿与目录").disabled);
    assert.match(host.textContent!, /本次未写入，请重新预览/); assert.equal(host.querySelector('[aria-label="单篇知识页读回结果"]'), null); await snapshot("append-not-written");
    await preview(); failure = "unverified"; await act(async () => button("确认只追加这一篇知识页").click()); await ready(() => !button("刷新项目草稿与目录").disabled);
    assert.match(host.textContent!, /追加已经执行，最终结果尚未核实/); assert.doesNotMatch(host.textContent!, /已创建|本次未写入/); await snapshot("append-unverified");
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeApi, original); projectContentApi.list = originalList; }
});

test("组件完整预览、取消、明确确认及重复点击；真实隔离新页读回，失败不冒充saved", async () => {
  const original = { ...knowledgeApi }; const originalList = projectContentApi.list;
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-save-component-")));
  const project = path.join(temp, "project"); const vault = path.join(temp, "vault");
  await fs.mkdir(project); await fs.mkdir(path.join(vault, "项目", "样本", "子目录"), { recursive: true });
  const item = await saveProjectTextContent(project, { title: "合成项目草稿", text: "# 合成知识页\n\n一篇草稿经过完整预览后，由用户确认新建。\n尾部标记 COMPONENT_FULL_END" });
  const library = new KnowledgeLibrary(path.join(temp, "app")); await library.register({ root: vault, allowedDirectories: ["项目/样本"], enabled: true, readonly: true });
  const service = new KnowledgeSaveService(library, async () => ({ path: project }));
  let confirms = 0; let fail = false; let gate: Promise<void> | undefined; let release!: () => void;
  knowledgeApi.status = () => library.status(); knowledgeApi.list = (directory) => library.list(directory);
  knowledgeApi.previewSave = (input) => service.preview(input);
  knowledgeApi.confirmSave = async (input) => { confirms++; await gate; if (fail) throw new KnowledgeApiError("已创建，读回未确认；请核对文件，不会自动覆盖重试", "READBACK_FAILED", ["/fixture/待核对.md"], "/fixture/待核对.md"); return service.confirm(input); };
  projectContentApi.list = () => listProjectContents(project);
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLSelectElement: window.HTMLSelectElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll("button")].find((entry) => entry.textContent === text)!;
  async function ready(predicate: () => boolean) {
    for (let n = 0; n < 100; n++) {
      if (predicate()) return;
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    }
    assert.fail("组件异步读取未完成：" + host.textContent);
  }
  async function input(value: string) {
    const field = host.querySelector('[aria-label="新知识页文件名"]') as HTMLInputElement; field.type = "text";
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value); field.dispatchEvent(new window.Event("input", { bubbles: true })); });
  }
  async function select(value: string) {
    const field = host.querySelector('[aria-label="入库项目草稿"]') as HTMLSelectElement;
    await act(async () => { for (const option of [...field.querySelectorAll("option")]) option.selected = option.value === value; field.dispatchEvent(new window.Event("change", { bubbles: true })); });
  }
  const evidence = path.resolve(".tmp/knowledge-append-20261009/component");
  async function snapshot(name: string) {
    await fs.mkdir(evidence, { recursive: true });
    await fs.writeFile(path.join(evidence, name + ".html"), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>图言组件隔离渲染</title><link rel="stylesheet" href="../../../web/src/styles.css"><link rel="stylesheet" href="../../../web/src/settings.css"></head><body><main class="studio-settings-main" style="max-width:1000px;margin:24px auto;padding:24px"><div class="studio-settings-main__body">${host.innerHTML}</div></main></body></html>`);
  }
  try {
    await act(async () => root.render(<React.StrictMode><KnowledgeSavePanel projectId="fixture" /></React.StrictMode>));
    await ready(() => !!button("进入目录 子目录") && !button("刷新项目草稿与目录").disabled);
    assert.equal(confirms, 0); assert.equal(button("预览这篇知识页").disabled, true);
    await select(item.id); await input("知识页.md");
    await act(async () => button("进入目录 子目录").click());
    await ready(() => !!button("返回上级目录") && !button("刷新项目草稿与目录").disabled);
    assert.match(host.querySelector('[aria-label="新页现存父目录"]')!.textContent!, /项目\/样本\/子目录/);
    assert.equal((host.querySelector('[aria-label="新页授权目录"]') as HTMLSelectElement).value, "项目/样本");
    await act(async () => button("预览这篇知识页").click());
    await ready(() => !!host.querySelector('[aria-label="单篇知识页保存预览"]'));
    assert.equal(confirms, 0); assert.deepEqual(await fs.readdir(path.join(vault, "项目", "样本", "子目录")), []);
    const previewContent = host.querySelector('[aria-label="单篇知识页保存预览"] code')!.textContent;
    assert.match(previewContent!, /COMPONENT_FULL_END\n$/); assert.match(host.textContent!, /本次新建这一篇，不改变知识库只读连接/);
    await snapshot("preview");
    await act(async () => button("取消本次入库").click()); assert.equal(host.querySelector('[aria-label="单篇知识页保存预览"]'), null); assert.equal(confirms, 0);
    await act(async () => button("预览这篇知识页").click()); await ready(() => !!host.querySelector('[aria-label="单篇知识页保存预览"]')); await input("另一页.md");
    assert.equal(host.querySelector('[aria-label="单篇知识页保存预览"]'), null);
    await act(async () => button("预览这篇知识页").click());
    await ready(() => !!host.querySelector('[aria-label="单篇知识页保存预览"]'));
    gate = new Promise<void>((resolve) => { release = resolve; });
    await act(async () => { const confirm = button("确认新建这一篇知识页"); confirm.click(); confirm.click(); }); assert.equal(confirms, 1);
    assert.equal(host.querySelector('[aria-label="单篇知识页保存预览"]'), null);
    await act(async () => release()); gate = undefined;
    await ready(() => !!host.querySelector('[aria-label="单篇知识页读回结果"]'));
    assert.match(host.querySelector('[aria-label="单篇知识页读回结果"]')!.textContent!, /已新建并读回核对/);
    assert.equal(await fs.readFile(path.join(vault, "项目", "样本", "子目录", "另一页.md"), "utf8"), previewContent);
    await snapshot("saved");
    await input("失败页.md"); await act(async () => button("预览这篇知识页").click()); await ready(() => !!host.querySelector('[aria-label="单篇知识页保存预览"]')); fail = true;
    await act(async () => button("确认新建这一篇知识页").click());
    assert.equal(host.querySelector('[aria-label="单篇知识页读回结果"]'), null); assert.equal(host.querySelector('[aria-label="单篇知识页保存预览"]'), null);
    assert.match(host.textContent!, /保存未完成.*读回未确认/); assert.match(host.textContent!, /路径已变化.*待核对.md/);
    await snapshot("unverified");
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeApi, original); projectContentApi.list = originalList; }
});
