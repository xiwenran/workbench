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
