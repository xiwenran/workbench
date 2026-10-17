import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { RongjingModule } from "./RongjingModule.js";
import { CornerCanvas } from "../rongjing/CornerCanvas.js";
import { RongjingSettings } from "../RongjingSettings.js";
import { workbenchApi } from "../../lib/workbench-api.js";
import { rongjingCapabilities } from "@core/rongjing-workspace.js";

test("融景保留六页、草稿与宿主设置；图片导入经模板分配进入真实任务接口", async () => {
  const original = { ...workbenchApi };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const previousReader = globalThis.FileReader;
  class FixtureReader { result = "data:image/png;base64,AAAA"; onload?: () => void; readAsDataURL() { this.onload?.(); } }
  Object.assign(globalThis, { FileReader: FixtureReader });
  workbenchApi.getRongjingWorkspace = async () => ({ available: true, capabilities: rongjingCapabilities, templates: [{ key: "template-a", name: "教室模板", category: "教室场景", templateType: "screen", points: [[0,0],[99,0],[99,99],[0,99]], outputWidth: 0, outputHeight: 0, width: 100, height: 100, backgroundUrl: "/fixture/bg.png" }] });
  let uploads = 0, starts = 0, settingsOpened = 0;
  workbenchApi.uploadRongjingSource = async () => { uploads++; return { sourceId: "source-a", width: 100, height: 100, previewUrl: "/fixture/source.png" }; };
  workbenchApi.startRongjingJob = async (projectId, input) => { starts++; assert.equal(projectId, "project-a"); assert.deepEqual(input.groups[0]?.templateKeys, ["template-a"]); assert.deepEqual(input.groups[0]?.sources, [{ sourceId: "source-a" }]); return { id: "job-a", projectId, status: "completed", total: 1, completed: 1, results: [{ groupId: input.groups[0]!.id, templateKey: "template-a", artifactId: "result-a", imagePath: "visuals/result.jpg", previewUrl: "/fixture/result.jpg" }] }; };
  const host = document.createElement("div"); document.body.append(host);
  const { createRoot } = await import("react-dom/client"), root = createRoot(host);
  const click = async (label: string) => { const node = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === label)!; assert.ok(node, label); await act(async () => node.click()); };
  try {
    await act(async () => root.render(<RongjingModule projectId="project-a" onOpenSettings={() => settingsOpened++} />));
    assert.equal(host.querySelectorAll('.rj-nav button').length, 7);
    await click("教室模板教室场景"); assert.ok(host.querySelector('[aria-label="模板角点画布"]'));
    for (const page of ["资料导出", "拼图", "AI 背景", "去水印"]) { await click(page); const visible = [...host.querySelectorAll<HTMLElement>('.rj-page-content')].find(node => !node.hasAttribute("hidden")); assert.match(visible?.textContent ?? "", /尚未接通/); }
    await click("模板配置"); assert.equal((host.querySelector('input[placeholder="模板名称…"]') as HTMLInputElement).value, "教室模板");
    await click("设置"); assert.equal(settingsOpened, 1);
    await click("批量导出"); await click("图片批量手动选多图统一模板");
    const input = host.querySelector('[aria-label="选择批量图片"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { configurable: true, value: [{ name: "sample.png", size: 4 }] });
    await act(async () => input.dispatchEvent(new window.Event("change", { bubbles: true })));
    assert.equal(uploads, 1); await click("统一选模板…");
    const all = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "全选")!;
    await act(async () => all.click());
    const confirm = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "确定")!;
    await act(async () => confirm.click()); await click("开始合成");
    assert.equal(starts, 1); assert.ok(host.querySelector('a[href="/fixture/result.jpg"]')); assert.match(host.textContent ?? "", /合成完成/);
  } finally { await act(async () => root.unmount()); Object.assign(workbenchApi, original); Object.assign(globalThis, { FileReader: previousReader }); }
});

test("角点画布按图像坐标放点、拖动并右键撤销", async () => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.append(host);
  const { createRoot } = await import("react-dom/client"), root = createRoot(host); let points: number[][] = [];
  function render() { root.render(<CornerCanvas background={{ previewUrl: "/bg.png", width: 100, height: 100 }} points={points} onChange={next => { points = next; render(); }} />); }
  try {
    await act(async () => render()); const svg = host.querySelector("svg")!;
    Object.defineProperty(svg, "getBoundingClientRect", { configurable: true, value: () => ({ left: 0, top: 0, width: 100, height: 100 }) });
    async function pointer(type: string, x: number, y: number) { const event = new window.Event(type, { bubbles: true }); Object.assign(event, { clientX: x, clientY: y, button: 0, pointerId: 1 }); await act(async () => svg.dispatchEvent(event)); }
    await pointer("pointerdown", 10, 10); assert.deepEqual(points, [[10,10]]);
    await pointer("pointerdown", 10, 10); await pointer("pointermove", 22, 25); await pointer("pointerup", 22, 25); assert.deepEqual(points, [[22,25]]);
    await act(async () => svg.dispatchEvent(new window.Event("contextmenu", { bubbles: true, cancelable: true }))); assert.deepEqual(points, []);
    Object.defineProperty(svg, "getBoundingClientRect", { configurable: true, value: () => ({ left: 0, top: 0, width: 100, height: 200 }) });
    await pointer("pointerdown", 20, 10); assert.deepEqual(points, [], "留白区域不放置角点");
  } finally { await act(async () => root.unmount()); }
});

test("融景普通配置保存不携带密钥，清除密钥只走独立安全接口", async () => {
  const original = { ...workbenchApi }, calls: unknown[] = [];
  const settings = { ai: { baseUrl: "https://example.com/v1", model: "image-model", apiKeyConfigured: true }, cache: { autoCleanup: false, retentionDays: 30 }, capabilities: { secretStorage: true, cacheCleanup: false, backup: false, restore: false, clearData: false, skillInstall: false } };
  workbenchApi.getRongjingSettings = async () => settings;
  workbenchApi.updateRongjingSettings = async patch => { calls.push(patch); return settings; };
  workbenchApi.setIntegrationSecret = (async (kind: string, name: string, value: string | null) => { calls.push({ kind, name, value }); return settings; }) as typeof workbenchApi.setIntegrationSecret;
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"), root = createRoot(host);
  try {
    await act(async () => root.render(<RongjingSettings />));
    const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === label)!;
    await act(async () => button("保存融景设置").click());
    assert.deepEqual(calls[0], { ai: { baseUrl: settings.ai.baseUrl, model: settings.ai.model }, cache: settings.cache });
    await act(async () => button("清除密钥").click()); assert.deepEqual(calls[1], { kind: "rongjing", name: "aiApiKey", value: null });
    assert.equal(button("导入备份 (.zip)").disabled, true);
  } finally { await act(async () => root.unmount()); Object.assign(workbenchApi, original); }
});

test("文件夹按原直属分组过滤并导入；用户粘贴连接JSON经独立密钥接口保存", async () => {
  const original = { ...workbenchApi }, priorReader = globalThis.FileReader;
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  class FixtureReader { result = "data:image/png;base64,AAAA"; onload?: () => void; readAsDataURL() { this.onload?.(); } }
  Object.assign(globalThis, { FileReader: FixtureReader });
  workbenchApi.getRongjingWorkspace = async () => ({ available: true, capabilities: rongjingCapabilities, templates: [] });
  const uploaded: string[] = [], saved: unknown[] = [];
  workbenchApi.uploadRongjingSource = async (_project, _data, name) => { uploaded.push(name!); return { sourceId: `source-${uploaded.length}`, width: 100, height: 100, previewUrl: "/fixture/source.png" }; };
  const settings = { ai: { baseUrl: "https://example.com/v1", model: "image-model", apiKeyConfigured: false }, cache: { autoCleanup: false, retentionDays: 30 }, capabilities: { secretStorage: true, cacheCleanup: false, backup: false, restore: false, clearData: false, skillInstall: false } };
  workbenchApi.getRongjingSettings = async () => settings;
  workbenchApi.updateRongjingSettings = async patch => { saved.push(patch); return settings; };
  workbenchApi.setIntegrationSecret = (async (kind: string, name: string, value: string | null) => { saved.push({ kind, name, value }); return settings; }) as typeof workbenchApi.setIntegrationSecret;
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"), root = createRoot(host);
  const click = async (label: string) => { const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === label)!; assert.ok(button); await act(async () => button.click()); };
  try {
    await act(async () => root.render(<RongjingModule projectId="fixture" onOpenSettings={() => undefined} />)); await click("批量导出");
    const input = host.querySelector('[aria-label="选择图片文件夹"]') as HTMLInputElement;
    assert.ok(input.hasAttribute("webkitdirectory"));
    const files = ["课程/组2/10.png", "课程/组2/2.jpg", "课程/组1/1.PNG", "课程/组1/._2.png", "课程/组1/~$3.jpg", "课程/.隐藏/4.png", "课程/组1/notes.txt", "课程/root.png", "课程/组1/更深/5.png"].map(webkitRelativePath => ({ webkitRelativePath, name: webkitRelativePath.split("/").at(-1)!, size: 4 }));
    Object.defineProperty(input, "files", { value: files });
    await act(async () => input.dispatchEvent(new window.Event("change", { bubbles: true }))); await click("扫描文件夹");
    assert.deepEqual(uploaded, ["1.PNG", "2.jpg", "10.png"]); assert.match(host.textContent ?? "", /已导入 3 张图片，2 组；跳过 6 项/);
    assert.deepEqual([...host.querySelectorAll("tbody tr td:first-child")].map(node => node.childNodes[0]?.textContent), ["组1", "组2"]);
    await act(async () => root.render(<RongjingSettings />));
    const jsonInput = host.querySelector('[aria-label="连接 JSON"]')!;
    const paste = new window.Event("paste", { bubbles: true, cancelable: true });
    Object.assign(paste, { clipboardData: { getData: () => '{"key":"synthetic-key","base_url":"https://fixture.example","model":"fixture-model"}' } });
    await act(async () => jsonInput.dispatchEvent(paste)); await click("解析并保存连接配置");
    assert.deepEqual(saved, [{ ai: { baseUrl: "https://fixture.example/v1", model: "fixture-model" } }, { kind: "rongjing", name: "aiApiKey", value: "synthetic-key" }]);
    assert.equal((host.querySelector('[aria-label="连接 JSON"]') as HTMLInputElement).value, "");
  } finally { await act(async () => root.unmount()); Object.assign(workbenchApi, original); Object.assign(globalThis, { FileReader: priorReader }); }
});
