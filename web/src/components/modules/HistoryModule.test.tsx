import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { parseHTML } from "linkedom";
import { HistoryModule } from "./HistoryModule.js";
import { workbenchApi } from "../../lib/workbench-api.js";
import { projectContentApi, type ProjectContentItem } from "../../lib/project-content-api.js";
import type { BootstrapState } from "../../shared/contracts.js";

function setupDom() {
  const { window } = parseHTML("<html><body></body></html>");
  globalThis.window = window as typeof globalThis.window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.HTMLButtonElement = window.HTMLButtonElement;
  globalThis.Event = window.Event;
  globalThis.MouseEvent = window.MouseEvent;
  globalThis.Node = window.Node;
  globalThis.getComputedStyle = window.getComputedStyle ? window.getComputedStyle.bind(window) : (() => ({}) as CSSStyleDeclaration);
  globalThis.React = React;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = window.document.createElement("div");
  window.document.body.append(host);
  return { window, host };
}

const bootstrap = { projects: [{ id: "p1", name: "项目一" }] } as BootstrapState;
const visualPath = "/tmp/projects/one/visuals/tuyan-cover-1000-1.png";
const items: ProjectContentItem[] = [
  { id: "visual:tuyan-cover::1000", title: "封面", kind: "image", status: "draft", path: visualPath, preview: visualPath, tool: "tuyan-cover", timestamp: 1000, artifactId: "tuyan-cover::1000" },
  { id: "saved-1", title: "正文", kind: "text", status: "confirmed", path: "/tmp/projects/one/content/items/saved-1.md", tool: "创作会话", timestamp: 900 }
];
const artifact = { kind: "visual" as const, id: "tuyan-cover::1000", skillName: "tuyan-cover", timestamp: 1000, imagePaths: [visualPath], promptPaths: [], pptxPaths: [] };

function button(host: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(host.querySelectorAll("button")).find((entry) => entry.textContent?.includes(label));
  assert.ok(found, `button ${label}`);
  return found as HTMLButtonElement;
}

test("历史图片可以打开融景面板，未准备资源时展示真实不可用状态", async () => {
  const list = projectContentApi.list, artifacts = workbenchApi.listProjectArtifacts, templates = workbenchApi.listRongjingTemplates;
  projectContentApi.list = async () => [items[0]!];
  workbenchApi.listProjectArtifacts = async () => [artifact];
  workbenchApi.listRongjingTemplates = async () => ({ available: false, templates: [], message: "当前版本尚未准备图片合成资源" });
  const { window, host } = setupDom();
  const root = createRoot(host);
  try {
    await act(async () => root.render(<HistoryModule bootstrap={bootstrap} selectedProjectId="p1" onShowToast={() => undefined} onError={() => undefined} />));
    await act(async () => button(host, "融景合成").dispatchEvent(new window.Event("click", { bubbles: true })));
    assert.ok(document.querySelector('[role="dialog"][aria-label="融景合成"]'));
    assert.match(document.body.textContent!, /当前版本尚未准备图片合成资源/);
    assert.equal(document.querySelector(".rongjing-panel .studio-btn-primary"), null);
    await act(async () => (document.querySelector('[aria-label="关闭弹窗"]') as HTMLElement).dispatchEvent(new window.Event("click", { bubbles: true })));
    assert.equal(document.querySelector('[role="dialog"][aria-label="融景合成"]'), null);
  } finally {
    await act(async () => root.unmount());
    projectContentApi.list = list; workbenchApi.listProjectArtifacts = artifacts; workbenchApi.listRongjingTemplates = templates;
  }
});

test("历史页筛选、选择正文预览、确认成品和继续编辑", async () => {
  const originalList = projectContentApi.list;
  const originalGet = projectContentApi.get;
  const originalConfirm = projectContentApi.confirm;
  const originalArtifacts = workbenchApi.listProjectArtifacts;
  projectContentApi.list = async () => items;
  projectContentApi.get = async (_projectId, contentId) => ({ item: items.find((entry) => entry.id === contentId)!, text: "正文内容" });
  projectContentApi.confirm = async () => ({ ...items[0]!, status: "confirmed" });
  workbenchApi.listProjectArtifacts = async () => [artifact];
  try {
    const { window, host } = setupDom();
    const root = createRoot(host);
    let continued = "";
    await act(async () => root.render(<HistoryModule bootstrap={bootstrap} selectedProjectId="p1" onShowToast={() => undefined} onError={() => undefined} onContinueEditing={(entry) => { continued = entry.id; }} />));
    assert.equal(host.querySelectorAll(".history-row").length, 2);
    assert.ok(host.querySelector(".history-workspace__preview img"));
    await act(async () => button(host, "继续编辑").dispatchEvent(new window.Event("click", { bubbles: true })));
    assert.equal(continued, artifact.id);
    await act(async () => button(host, "确认成品").dispatchEvent(new window.Event("click", { bubbles: true })));
    assert.match(host.querySelector(".history-workspace__preview-head")?.textContent ?? "", /已确认成品/);
    const selectText = host.querySelector('[aria-label="查看 正文"]') as HTMLButtonElement;
    assert.ok(selectText);
    await act(async () => selectText.dispatchEvent(new window.Event("click", { bubbles: true })));
    assert.match(host.querySelector(".history-workspace__preview-body")?.textContent ?? "", /正文内容/);
    await act(async () => button(host, "创作会话").dispatchEvent(new window.Event("click", { bubbles: true })));
    assert.equal(host.querySelectorAll(".history-row").length, 1);
    await act(async () => root.unmount());
  } finally {
    projectContentApi.list = originalList; projectContentApi.get = originalGet;
    projectContentApi.confirm = originalConfirm; workbenchApi.listProjectArtifacts = originalArtifacts;
  }
});

test("历史页删除沿用已有确认和废纸篓接口", async () => {
  const originalList = projectContentApi.list;
  const originalGet = projectContentApi.get;
  const originalArtifacts = workbenchApi.listProjectArtifacts;
  const originalTrash = workbenchApi.trashProjectArtifact;
  let current = items;
  projectContentApi.list = async () => current;
  projectContentApi.get = async () => ({ item: items[0]! });
  workbenchApi.listProjectArtifacts = async () => current.length ? [artifact] : [];
  const calls: string[][] = [];
  workbenchApi.trashProjectArtifact = async (input) => { calls.push(input.paths); current = []; return { trashed: input.paths, failed: [] }; };
  try {
    const { window, host } = setupDom();
    const root = createRoot(host);
    await act(async () => root.render(<HistoryModule bootstrap={bootstrap} selectedProjectId="p1" onShowToast={() => undefined} onError={() => undefined} />));
    await act(async () => button(host, "删除").dispatchEvent(new window.Event("click", { bubbles: true })));
    const confirm = window.document.querySelector(".studio-btn-danger-lg") as HTMLButtonElement;
    assert.ok(confirm);
    await act(async () => confirm.dispatchEvent(new window.Event("click", { bubbles: true })));
    assert.deepEqual(calls, [[visualPath]]);
    assert.equal(host.querySelectorAll(".history-row").length, 0);
    await act(async () => root.unmount());
  } finally {
    projectContentApi.list = originalList; projectContentApi.get = originalGet;
    workbenchApi.listProjectArtifacts = originalArtifacts; workbenchApi.trashProjectArtifact = originalTrash;
  }
});
