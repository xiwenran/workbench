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

test("宿主同步route交接只从已保存source元数据预填，客户端声明不能伪造；无自动预览写入", async () => {
  const original = { ...knowledgeApi }, originalList = projectContentApi.list;
  const route = { routeId: "fixed-host", sourceFile: "config/CLAUDE.md", section: "沟通原则", article: "规范/样本.md", zone: "communication" };
  let bound = true, previews = 0, writes = 0;
  knowledgeApi.pipelineConstraint = async () => null;
  knowledgeApi.status = async () => ({ configured: true, connection: { root: "/fixture", allowedDirectories: ["规范"], enabled: true, readonly: true }, health: { ok: true } }); knowledgeApi.list = async () => ({ scanned: 0, truncated: false, entries: [] }); knowledgeApi.syncRoutes = async () => ({ routes: [route], reason: "授权映射", unauthorized: 0 });
  projectContentApi.list = async () => [{ id: "draft", title: "同步完整终稿", kind: "text", status: "draft", path: "/fixture/project/draft.md", tool: "创作会话", timestamp: Date.now(), ...(bound ? { source: { threadId: "host-thread", turnId: "host-turn", itemId: "host-final", hostSyncContext: { routeId: route.routeId, sourceFileSha256: "a".repeat(64), mapFingerprint: "b".repeat(64), targetZoneSha256: "c".repeat(64) } } } : {}) }];
  knowledgeApi.syncPreview = async () => { previews++; assert.fail("交接不能自动预览或声明语义一致"); }; knowledgeApi.syncConfirm = async () => { writes++; assert.fail("交接不能自动写入"); };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null; Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true }); Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"), root = createRoot(host);
  const render = (requestId: string) => <KnowledgeSavePanel projectId="p" handoff={{ requestId, projectId: "p", contentId: "draft", createdAt: Date.now(), hostSyncRouteId: route.routeId }} />;
  async function ready(predicate: () => boolean) { for (let n = 0; n < 80; n++) { if (predicate()) return; await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); }); } assert.fail(host.textContent!); }
  try {
    await act(async () => root.render(render("host-bound"))); await ready(() => !!host.querySelector('[aria-label="固定同步关系"]'));
    assert.equal(host.querySelector('[aria-label="知识页保存方式"]')!.getAttribute("value"), "sync"); assert.equal(host.querySelector('[aria-label="固定同步关系"]')!.getAttribute("value"), route.routeId); assert.equal(host.querySelector('[aria-label="入库项目草稿"]')!.getAttribute("value"), "draft"); assert.equal(previews, 0); assert.equal(writes, 0);
    bound = false; await act(async () => root.render(render("forged-client"))); await ready(() => host.textContent!.includes("同步稿件缺少真实宿主来源")); assert.equal(host.querySelector('[aria-label="固定同步关系"]'), null); assert.equal(previews, 0); assert.equal(writes, 0);
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeApi, original); projectContentApi.list = originalList; }
});

test("同步组件来源稿件diff完整审阅、关系确认门与取消清空、空授权禁写", async () => {
  const original = { ...knowledgeApi }, originalList = projectContentApi.list; let confirmations = 0;
  knowledgeApi.status = async () => ({ configured: true, connection: { root: "/fixture/vault", allowedDirectories: ["规范"], enabled: true, readonly: true }, health: { ok: true } });
  knowledgeApi.list = async () => ({ scanned: 0, truncated: false, entries: [] });
  projectContentApi.list = async () => [{ id: "draft", title: "沟通稿", kind: "text", status: "draft", path: "/fixture/draft.md", tool: "创作会话", timestamp: 1 }];
  const route = { routeId: "fixed", sourceFile: "config/CLAUDE.md", section: "沟通原则", article: "规范/沟通.md", zone: "communication" };
  knowledgeApi.syncRoutes = async () => ({ routes: [route], reason: "已授权", unauthorized: 0 });
  knowledgeApi.syncPreview = async input => { assert.deepEqual(input, { projectId: "p", contentId: "draft", routeId: "fixed" }); return { previewId: "preview", previewHash: "hash", expiresAt: Date.now() + 60000, targetPath: route.article, target: route.article, title: "沟通稿", originalContent: "原文", addedContent: "完整稿", content: "最终文", diff: "原CLI差异", bytes: 9, sha256: "sha", sourceSha256: "draft", operation: "replace_zone", version: "fixture", route, sourceContent: "来源规则", sourceFileSha256: "source", draftContent: "完整稿", draftProjectId: "p", draftContentId: "draft", draftSource: { threadId: "thread", turnId: "turn" } }; };
  knowledgeApi.syncConfirm = async input => { assert.deepEqual(input, { previewId: "preview", expectedPreviewHash: "hash", confirmed: true }); confirmations++; return { status: "saved", path: route.article, target: route.article, operation: "replace_zone", content: "最终文", bytes: 9, sha256: "sha" }; };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLSelectElement: window.HTMLSelectElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === text)!;
  async function ready(predicate: () => boolean) { for (let n = 0; n < 100; n++) { if (predicate()) return; await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); } assert.fail(host.textContent!); }
  async function select(label: string, value: string) { await act(async () => (host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement).click()); const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(node => node.dataset.value === value); assert.ok(option); await act(async () => option.click()); }
  try {
    await act(async () => root.render(<KnowledgeSavePanel projectId="p" />)); await ready(() => !button("刷新项目草稿与目录").disabled);
    await select("知识页保存方式", "sync"); await ready(() => !button("刷新项目草稿与目录").disabled);
    await select("入库项目草稿", "draft"); await select("固定同步关系", "fixed");
    await act(async () => button("预览固定同步区").click()); await ready(() => !!host.querySelector('[aria-label="规则来源正文"]'));
    for (const [label, content] of [["规则来源正文", "来源规则"], ["同步稿件完整正文", "完整稿"], ["更新前完整原文", "原文"], ["保存后完整正文", "最终文"], ["当前状态区更新差异", "原CLI差异"]]) assert.equal(host.querySelector(`[aria-label="${label}"]`)!.textContent, content);
    assert.equal(button("确认只写入这个固定同步区").disabled, true); assert.match(host.textContent!, /thread/);
    const checkbox = host.querySelector('input[type="checkbox"]') as HTMLInputElement; await act(async () => { checkbox.checked = true; checkbox.dispatchEvent(new window.Event("click", { bubbles: true })); });
    await act(async () => { button("确认只写入这个固定同步区").click(); button("确认只写入这个固定同步区").click(); }); await ready(() => confirmations === 1);
    await select("入库项目草稿", ""); assert.equal(host.querySelector('[aria-label="同步来源与草稿关系"]'), null);
    knowledgeApi.syncRoutes = async () => ({ routes: [], reason: "当前授权没有交集，没有读取正文", unauthorized: 1 });
    await select("知识页保存方式", "create_only"); await select("知识页保存方式", "sync"); await ready(() => host.textContent!.includes("当前授权没有交集"));
    assert.equal(button("预览固定同步区").disabled, true); assert.equal((host.querySelector('button[aria-label="固定同步关系"]') as HTMLButtonElement).disabled, true);
    const dir = path.resolve(".tmp/echo-sync-write-20261013"); await fs.mkdir(dir, { recursive: true }); await fs.writeFile(path.join(dir, "ui-empty-intersection.html"), host.innerHTML);
    knowledgeApi.syncRoutes = async () => ({ routes: [route], reason: "已授权", unauthorized: 0 });
    await select("知识页保存方式", "create_only"); await select("知识页保存方式", "sync"); await ready(() => !button("刷新项目草稿与目录").disabled);
    await select("入库项目草稿", "draft"); await select("固定同步关系", "fixed");
    const provider = knowledgeApi.syncPreview; let resolve!: () => void; const gate = new Promise<void>(done => { resolve = done; });
    knowledgeApi.syncPreview = async input => { await gate; return provider(input); };
    await act(async () => button("预览固定同步区").click()); await act(async () => root.render(<KnowledgeSavePanel projectId="other" />));
    await act(async () => resolve()); await ready(() => !button("刷新项目草稿与目录").disabled);
    assert.equal(host.querySelector('[aria-label="同步来源与草稿关系"]'), null);
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeApi, original); projectContentApi.list = originalList; }
});

test("章节组件只选真实章节，完整四项预览后单次确认，未授权规范不请求读取", async () => {
  const original = { ...knowledgeApi }, originalList = projectContentApi.list;
  const targetPath = "项目/样本/踩坑记录.md", before = "# 踩坑\r\n## 工具\r\n旧\r\n## 后文\r\n尾文";
  const after = "# 踩坑\n## 工具\n旧\n\n新经验\n## 后文\n尾文";
  const previews: Parameters<typeof knowledgeApi.previewSave>[0][] = [], sections: Parameters<typeof knowledgeApi.saveSections>[0][] = [];
  let confirmations = 0;
  knowledgeApi.status = async () => ({ configured: true, connection: { root: "/fixture/vault", allowedDirectories: ["项目/样本"], enabled: true, readonly: true }, health: { ok: true } });
  knowledgeApi.list = async () => ({ scanned: 2, truncated: false, entries: [targetPath, "项目/样本/其他.md"].map(value => ({ path: value, name: value.split("/").at(-1)!, type: "file" as const })) });
  projectContentApi.list = async () => [{ id: "draft", title: "踩坑草稿", kind: "text", status: "draft", path: "/fixture/project/draft.md", tool: "创作会话", timestamp: 1 }];
  knowledgeApi.saveSections = async input => { sections.push(input); return { ...input, anchors: ["## 工具", "## 后文"] }; };
  knowledgeApi.previewSave = async input => { previews.push(input); return { previewId: "section-preview", previewHash: "hash", expiresAt: Date.now() + 60000, targetPath, target: targetPath, title: "踩坑草稿", originalContent: before, addedContent: "新经验", content: after, diff: "+新经验", bytes: Buffer.byteLength(after), sha256: "after", sourceSha256: "draft", operation: "section_append", captureType: "pitfall", anchor: input.anchor, version: "fixture" }; };
  knowledgeApi.confirmSave = async () => { confirmations++; return { status: "saved", path: targetPath, target: targetPath, operation: "section_append", content: after, bytes: Buffer.byteLength(after), sha256: "after" }; };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLSelectElement: window.HTMLSelectElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === text)!;
  async function ready(predicate: () => boolean) { for (let n = 0; n < 100; n++) { if (predicate()) return; await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); } assert.fail(host.textContent!); }
  async function select(label: string, value: string) { await act(async () => (host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement).click()); const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(node => node.dataset.value === value); assert.ok(option); await act(async () => option.click()); }
  async function snapshot(name: string) { const dir = path.resolve(".tmp/echo-next-20261013/section-update"); await fs.mkdir(dir, { recursive: true }); await fs.writeFile(path.join(dir, name + ".html"), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><body>${host.innerHTML}</body></html>`); }
  try {
    await act(async () => root.render(<KnowledgeSavePanel projectId="fixture" />)); await ready(() => !button("刷新项目草稿与目录").disabled);
    await select("知识页保存方式", "pitfall"); await select("入库项目草稿", "draft");
    await act(async () => (host.querySelector('button[aria-label="已有知识页"]') as HTMLButtonElement).click());
    assert.equal(document.querySelector('[role="option"][data-value="项目/样本/其他.md"]'), null);
    await act(async () => (document.querySelector(`[role="option"][data-value="${targetPath}"]`) as HTMLButtonElement).click());
    await ready(() => sections.length === 1 && !button("刷新项目草稿与目录").disabled);
    assert.equal(button("预览这篇知识页").disabled, true);
    await select("目标章节", "## 工具"); await act(async () => button("预览这篇知识页").click()); await ready(() => !!host.querySelector('[aria-label="单篇知识页保存预览"]'));
    assert.deepEqual(previews[0], { projectId: "fixture", contentId: "draft", targetPath, operation: "section_append", captureType: "pitfall", anchor: "## 工具" });
    assert.equal(host.querySelector('[aria-label="章节追加前原文"]')!.textContent, before); assert.equal(host.querySelector('[aria-label="本次新增内容"]')!.textContent, "新经验");
    assert.equal(host.querySelector('[aria-label="保存后完整正文"]')!.textContent, after); assert.equal(host.querySelector('[aria-label="章节追加差异"]')!.textContent, "+新经验");
    await snapshot("preview"); const confirm = button("确认补充这一章节"); await act(async () => { confirm.click(); confirm.click(); }); await ready(() => !!host.querySelector('[aria-label="单篇知识页读回结果"]')); assert.equal(confirmations, 1);
    assert.match(host.textContent!, /补充选定章节并读回核对/);
    await select("知识页保存方式", "standard"); await ready(() => !!host.querySelector('[role="alert"]'));
    assert.match(host.textContent!, /规范\/内容系统总规范.md 不在已授权目录内/); assert.equal(sections.length, 1); assert.equal(button("预览这篇知识页").disabled, true); await snapshot("standard-unauthorized");
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeApi, original); projectContentApi.list = originalList; }
});

test("当前状态区组件：现存目标、完整预览、一次确认、切换隔离和失败不重试", async () => {
  const original = { ...knowledgeApi }; const originalList = projectContentApi.list;
  const oldContent = "# 页面\n\n区外原文\n<!-- current:start -->\n旧状态\n<!-- current:end -->\n尾部保留";
  const newContent = oldContent.replace("旧状态", "新状态");
  const diff = "-旧状态\n+新状态";
  const requests: Parameters<typeof knowledgeApi.previewSave>[0][] = [];
  const confirmations: Parameters<typeof knowledgeApi.confirmSave>[0][] = [];
  let gate: Promise<void> | undefined; let release!: () => void;
  let previewError = false; let confirmError: "none" | "not_written" | "update_unverified" = "none";
  knowledgeApi.status = async () => ({ configured: true, connection: { root: "/fixture/vault", allowedDirectories: ["项目/样本", "项目/另一项"], enabled: true, readonly: true }, health: { ok: true } });
  knowledgeApi.list = async (directory) => ({ scanned: 2, truncated: false, entries: ["当前.md", "另一页.md"].map((name) => ({ path: `${directory}/${name}`, name, type: "file" as const })) });
  projectContentApi.list = async () => ["draft-a", "draft-b"].map(id => ({ id, title: id, kind: "text" as const, status: "draft" as const, path: `/fixture/project/${id}.md`, tool: "创作会话", timestamp: 1 }));
  knowledgeApi.previewSave = async (input) => {
    requests.push(input); await gate;
    if (previewError) throw new KnowledgeApiError("页面缺少当前状态区，请核对目标文件。", "CURRENT_ZONE_MISSING", [], input.targetPath, "not_written");
    return { previewId: "preview-current", previewHash: "preview-hash", expiresAt: Date.now() + 60000, targetPath: input.targetPath, target: input.targetPath,
      title: "状态草稿", content: newContent, originalContent: oldContent, addedContent: "新状态", diff, bytes: 128, sha256: "after-hash", originalSha256: "before-hash", sourceSha256: "draft-hash", operation: input.operation, version: "fixture" };
  };
  knowledgeApi.confirmSave = async (input) => {
    confirmations.push(input); await gate;
    if (confirmError !== "none") throw new KnowledgeApiError(confirmError === "not_written" ? "原文已变化，请重新预览。" : "读回核对失败。", "UPDATE_FAILED", [], "项目/样本/当前.md", confirmError);
    return { status: "saved", operation: "replace_zone", path: "项目/样本/当前.md", target: "项目/样本/当前.md", content: newContent, bytes: 128, sha256: "after-hash" };
  };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLSelectElement: window.HTMLSelectElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll("button")].find((entry) => entry.textContent === text)!;
  const shownPreview = () => host.querySelector('[aria-label="单篇知识页保存预览"]');
  async function ready(predicate: () => boolean) {
    for (let n = 0; n < 100; n++) { if (predicate()) return; await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); }); }
    assert.fail("当前状态区组件异步读取未完成：" + host.textContent);
  }
  async function select(label: string, value: string) {
    await act(async () => (host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement).click());
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(node => node.dataset.value === value)!.click());
  }
  async function preview() { await act(async () => button("预览这篇知识页").click()); await ready(() => !!shownPreview()); }
  async function snapshot(name: string) {
    const evidence = path.resolve(".tmp/knowledge-current-20261013/ui"); await fs.mkdir(evidence, { recursive: true });
    await fs.writeFile(path.join(evidence, name + ".html"), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>工作台当前状态区组件隔离渲染</title></head><body>${host.innerHTML}</body></html>`);
  }
  try {
    await act(async () => root.render(<KnowledgeSavePanel projectId="fixture-a" />));
    await ready(() => !button("刷新项目草稿与目录").disabled);
    await select("知识页保存方式", "replace_zone");
    assert.equal(host.querySelector('[aria-label="新知识页文件名"]'), null);
    assert.match(host.textContent!, /只更新选中页面已有的当前状态区，区外内容保持/);
    assert.match(host.textContent!, /原文变化后需要重新预览/);
    await select("入库项目草稿", "draft-a"); await select("已有知识页", "项目/样本/当前.md"); await preview();
    assert.deepEqual(requests[0], { projectId: "fixture-a", contentId: "draft-a", targetPath: "项目/样本/当前.md", operation: "replace_zone" });
    assert.equal(host.querySelector('[aria-label="更新前完整原文"]')!.textContent, oldContent);
    assert.equal(host.querySelector('[aria-label="保存后完整正文"]')!.textContent, newContent);
    assert.equal(host.querySelector('[aria-label="当前状态区更新差异"]')!.textContent, diff);
    assert.equal(confirmations.length, 0); await snapshot("preview");
    await select("入库项目草稿", "draft-b"); assert.equal(shownPreview(), null); await preview();
    await select("已有知识页", "项目/样本/另一页.md"); assert.equal(shownPreview(), null); await preview();
    await select("新页授权目录", "项目/另一项"); await ready(() => !button("刷新项目草稿与目录").disabled);
    assert.equal(shownPreview(), null); assert.equal(button("预览这篇知识页").disabled, true);
    await select("已有知识页", "项目/另一项/当前.md"); await preview();
    await select("知识页保存方式", "append"); assert.equal(shownPreview(), null);
    await select("知识页保存方式", "replace_zone"); await select("已有知识页", "项目/另一项/当前.md");
    gate = new Promise<void>((resolve) => { release = resolve; });
    await act(async () => button("预览这篇知识页").click());
    await act(async () => root.render(<KnowledgeSavePanel projectId="fixture-b" />));
    await ready(() => !button("刷新项目草稿与目录").disabled);
    await act(async () => release()); gate = undefined;
    assert.equal(shownPreview(), null); assert.equal(host.querySelector('[aria-label="单篇知识页读回结果"]'), null);
    await select("入库项目草稿", "draft-a"); await select("已有知识页", "项目/样本/当前.md"); await preview();
    gate = new Promise<void>((resolve) => { release = resolve; });
    await act(async () => { const confirm = button("确认只更新当前状态区"); confirm.click(); confirm.click(); });
    assert.deepEqual(confirmations, [{ previewId: "preview-current", expectedPreviewHash: "preview-hash", confirmed: true }]);
    assert.equal(shownPreview(), null);
    await act(async () => release()); gate = undefined;
    await ready(() => !!host.querySelector('[aria-label="单篇知识页读回结果"]'));
    assert.match(host.textContent!, /已更新当前状态区并读回核对/); await snapshot("saved");
    await select("入库项目草稿", "draft-b"); await preview();
    gate = new Promise<void>((resolve) => { release = resolve; });
    await act(async () => button("确认只更新当前状态区").click());
    await act(async () => root.render(<KnowledgeSavePanel projectId="fixture-c" />));
    await ready(() => !button("刷新项目草稿与目录").disabled);
    await act(async () => release()); gate = undefined;
    assert.equal(shownPreview(), null); assert.equal(host.querySelector('[aria-label="单篇知识页读回结果"]'), null);
    await select("已有知识页", "项目/样本/当前.md");
    await select("入库项目草稿", "draft-b"); confirmError = "not_written"; await preview();
    await act(async () => button("确认只更新当前状态区").click());
    assert.match(host.textContent!, /原文已变化，请重新预览/); assert.match(host.textContent!, /本次未写入/);
    assert.equal(shownPreview(), null); assert.equal(host.querySelector('[aria-label="单篇知识页读回结果"]'), null);
    confirmError = "update_unverified"; await preview(); await act(async () => button("确认只更新当前状态区").click());
    assert.match(host.textContent!, /更新结果尚未核实，请核对文件，本次不会自动重试/);
    assert.doesNotMatch(host.textContent!, /已更新当前状态区并读回核对|本次未写入/); await snapshot("update-unverified");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); }); assert.equal(confirmations.length, 4);
    previewError = true; const beforeRequests = requests.length;
    await act(async () => button("预览这篇知识页").click());
    assert.match(host.textContent!, /页面缺少当前状态区/); assert.equal(shownPreview(), null);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); }); assert.equal(requests.length, beforeRequests + 1);
    previewError = false; await select("知识页保存方式", "append");
    await select("已有知识页", "项目/样本/当前.md"); await preview();
    assert.deepEqual(requests.at(-1), { projectId: "fixture-c", contentId: "draft-b", targetPath: "项目/样本/当前.md", operation: "append" });
    assert.equal(host.querySelector('[aria-label="追加前原文"]')!.textContent, oldContent);
    assert.ok(button("确认只追加这一篇知识页"));
    await select("知识页保存方式", "create_only");
    const field = host.querySelector('[aria-label="新知识页文件名"]') as HTMLInputElement; field.type = "text";
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "新页.md"); field.dispatchEvent(new window.Event("input", { bubbles: true })); });
    await preview();
    assert.deepEqual(requests.at(-1), { projectId: "fixture-c", contentId: "draft-b", targetPath: "项目/样本/新页.md", operation: "create_only" });
    assert.ok(button("确认新建这一篇知识页")); assert.equal(confirmations.length, 4);
  } finally { await act(async () => root.unmount()); Object.assign(knowledgeApi, original); projectContentApi.list = originalList; }
});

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
  async function select(label: string, value: string) { await act(async () => (host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement).click()); await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(node => node.dataset.value === value)!.click()); }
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
  const render = async (requestId: string, projectId = "project", createdAt = Date.now(), suggestion: { suggestedName?: string; suggestedDirectory?: string; directorySuggestion?: string } = {}) => {
    await act(async () => root.render(<React.StrictMode><KnowledgeSavePanel projectId={projectId} handoff={{ requestId, projectId: "project", contentId: item.id, createdAt, ...suggestion }} onHandoffConsumed={(id) => consumed.push(id)} /></React.StrictMode>));
  };
  const selection = () => host.querySelector('[aria-label="入库项目草稿"]')?.getAttribute("value") || "";
  try {
    await render("valid"); assert.equal(selection(), item.id); assert.deepEqual(consumed, ["valid"]);
    await render("suggested", "project", Date.now(), { suggestedName: "建议标题.md", suggestedDirectory: "项目/样本" });
    assert.equal(host.querySelector<HTMLInputElement>('[aria-label="新知识页文件名"]')!.value, "建议标题.md");
    await render("outside-suggestion", "project", Date.now(), { suggestedName: "../非法.md", suggestedDirectory: "决策", directorySuggestion: "决策" });
    assert.equal(host.querySelector<HTMLInputElement>('[aria-label="新知识页文件名"]')!.value, "");
    assert.match(host.textContent!, /计划建议目录：决策/); assert.match(host.textContent!, /现存父目录：项目\/样本/);
    await render("without-suggestion");
    assert.equal(host.querySelector<HTMLInputElement>('[aria-label="新知识页文件名"]')!.value, ""); assert.doesNotMatch(host.textContent!, /计划建议目录/);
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
    await act(async () => (host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement).click());
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(node => node.dataset.value === value)!.click());
  }
  async function preview() { await act(async () => button("预览这篇知识页").click()); await ready(() => !!host.querySelector('[aria-label="单篇知识页保存预览"]')); }
  async function snapshot(name: string) {
    const evidence = path.resolve(".tmp/knowledge-append-20261009/component"); await fs.mkdir(evidence, { recursive: true });
    await fs.writeFile(path.join(evidence, name + ".html"), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>工作台追加组件隔离渲染</title><link rel="stylesheet" href="../../../web/src/styles.css"><link rel="stylesheet" href="../../../web/src/settings.css"></head><body><main class="studio-settings-main" style="max-width:1000px;margin:24px auto;padding:24px"><div class="studio-settings-main__body">${host.innerHTML}</div></main></body></html>`);
  }
  try {
    await act(async () => root.render(<React.StrictMode><KnowledgeSavePanel projectId="fixture" /></React.StrictMode>));
    await ready(() => !button("刷新项目草稿与目录").disabled && !(host.querySelector('[aria-label="入库项目草稿"]') as HTMLButtonElement).disabled);
    await select("入库项目草稿", item.id); await select("知识页保存方式", "append");
    await act(async () => (host.querySelector('button[aria-label="已有知识页"]') as HTMLButtonElement).click());
    const files = document.querySelector('[role="listbox"]')!;
    assert.match(files.textContent!, /已有知识.md/); assert.doesNotMatch(files.textContent!, /无关.txt/); assert.equal(button("预览这篇知识页").disabled, true);
    await act(async () => (host.querySelector('button[aria-label="已有知识页"]') as HTMLButtonElement).click());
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
    await act(async () => (host.querySelector('button[aria-label="入库项目草稿"]') as HTMLButtonElement).click());
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(node => node.dataset.value === value)!.click());
  }
  const evidence = path.resolve(".tmp/knowledge-append-20261009/component");
  async function snapshot(name: string) {
    await fs.mkdir(evidence, { recursive: true });
    await fs.writeFile(path.join(evidence, name + ".html"), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>工作台组件隔离渲染</title><link rel="stylesheet" href="../../../web/src/styles.css"><link rel="stylesheet" href="../../../web/src/settings.css"></head><body><main class="studio-settings-main" style="max-width:1000px;margin:24px auto;padding:24px"><div class="studio-settings-main__body">${host.innerHTML}</div></main></body></html>`);
  }
  try {
    await act(async () => root.render(<React.StrictMode><KnowledgeSavePanel projectId="fixture" /></React.StrictMode>));
    await ready(() => !!button("进入目录 子目录") && !button("刷新项目草稿与目录").disabled);
    assert.equal(confirms, 0); assert.equal(button("预览这篇知识页").disabled, true);
    await select(item.id); await input("知识页.md");
    await act(async () => button("进入目录 子目录").click());
    await ready(() => !!button("返回上级目录") && !button("刷新项目草稿与目录").disabled);
    assert.match(host.querySelector('[aria-label="新页现存父目录"]')!.textContent!, /项目\/样本\/子目录/);
    assert.equal(host.querySelector('[aria-label="新页授权目录"]')?.getAttribute("value"), "项目/样本");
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
