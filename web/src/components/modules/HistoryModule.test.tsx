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

test("全局记录按来源区分同名编号，切换会话项目不重读，操作沿用源归属", async context => {
  const first = { id: "p1", name: "会话资料", path: "/tmp/one", status: "active" };
  const second = { id: "p2", name: "内容雷达", path: "/tmp/two", status: "active" };
  const state = { projects: [first, second], businessWorkspaces: { research: second } } as unknown as BootstrapState;
  const listCalls: string[] = [], confirmCalls: string[] = [], trashCalls: string[] = [];
  const confirmed = new Set<string>(), deleted = new Set<string>();
  context.mock.method(projectContentApi, "list", async (projectId: string) => {
    listCalls.push(projectId);
    return deleted.has(projectId) ? [] : [{ ...items[0]!, title: projectId, path: `/${projectId}.png`, preview: `/${projectId}.png`, status: confirmed.has(projectId) ? "confirmed" : "draft" }];
  });
  context.mock.method(workbenchApi, "listProjectArtifacts", async (projectId: string) => deleted.has(projectId) ? [] : [{ ...artifact, imagePaths: [`/${projectId}.png`] }]);
  context.mock.method(projectContentApi, "confirm", async (projectId: string) => {
    confirmCalls.push(projectId); confirmed.add(projectId); return { ...items[0]!, title: projectId, status: "confirmed" as const };
  });
  context.mock.method(workbenchApi, "trashProjectArtifact", async (input: { projectId: string; paths: string[] }) => {
    trashCalls.push(input.projectId); deleted.add(input.projectId); return { trashed: input.paths, failed: [] };
  });
  const composeOwners: string[] = [], draftOwners: string[] = [];
  context.mock.method(workbenchApi, "listRongjingTemplates", async (projectId: string) => {
    composeOwners.push(projectId); return { available: false, templates: [], message: "资源尚未准备" };
  });
  context.mock.method(workbenchApi, "previewLocalDraft", async (projectId: string) => {
    draftOwners.push(projectId); return { images: [] };
  });
  context.mock.method(workbenchApi, "listLocalDrafts", async () => []);
  const { window, host } = setupDom();
  const root = createRoot(host);
  const continued: string[] = [], mobile: string[] = [];
  const render = (selectedProjectId: string) => <HistoryModule bootstrap={state} selectedProjectId={selectedProjectId}
    onShowToast={() => undefined} onError={error => assert.fail(error)}
    onContinueEditing={item => continued.push(item.projectId)} onMobileDouyin={(_name, paths, projectId) => mobile.push(`${projectId}:${paths[0]}`)} />;
  try {
    await act(async () => root.render(render("p1")));
    assert.deepEqual(listCalls.sort(), ["p1", "p2"]);
    assert.equal(host.querySelectorAll(".history-row").length, 2);
    await act(async () => root.render(render("unrelated")));
    assert.equal(listCalls.length, 2);
    assert.equal(host.querySelectorAll(".history-row").length, 2);
    await act(async () => (host.querySelector('[aria-label="查看 p2"]') as HTMLElement).dispatchEvent(new window.Event("click", { bubbles: true })));
    await act(async () => button(host, "继续编辑").click());
    await act(async () => button(host, "存入抖音草稿").click());
    assert.deepEqual(continued, ["p2"]);
    assert.deepEqual(mobile, ["p2:/p2.png"]);
    await act(async () => button(host, "融景合成").click());
    assert.deepEqual(composeOwners, ["p2"]);
    await act(async () => (document.querySelector('[aria-label="关闭弹窗"]') as HTMLElement).click());
    await act(async () => button(host, "整理草稿").click());
    assert.deepEqual(draftOwners, ["p2"]);
    await act(async () => (document.querySelector('[aria-label="关闭弹窗"]') as HTMLElement).click());
    await act(async () => button(host, "确认成品").click());
    assert.deepEqual(confirmCalls, ["p2"]);
    assert.match(host.querySelector('[aria-label="查看 p1"]')?.textContent ?? "", /草稿/);
    await act(async () => button(host, "删除").click());
    await act(async () => (document.querySelector(".studio-btn-danger-lg") as HTMLElement).click());
    assert.deepEqual(trashCalls, ["p2"]);
    assert.equal(host.querySelectorAll(".history-row").length, 1);
    assert.ok(host.querySelector('[aria-label="查看 p1"]'));
  } finally { await act(async () => root.unmount()); }
});

test("全局记录展示来源读取失败并保留其他来源，正文读取使用源编号", async context => {
  const state = { projects: [{ id: "p1", name: "正常来源", path: "/one" }, { id: "bad", name: "不可读来源", path: "/bad" }] } as BootstrapState;
  context.mock.method(projectContentApi, "list", async (projectId: string) => {
    if (projectId === "bad") throw new Error("目录不可读");
    return [items[1]!];
  });
  context.mock.method(workbenchApi, "listProjectArtifacts", async () => []);
  const readOwners: string[] = [], editedOwners: string[] = [];
  context.mock.method(projectContentApi, "get", async (projectId: string) => { readOwners.push(projectId); return { item: items[1]!, text: "正文" }; });
  const { host } = setupDom();
  const root = createRoot(host);
  try {
    await act(async () => root.render(<HistoryModule bootstrap={state} selectedProjectId="" onShowToast={() => undefined} onError={() => undefined} onContinueContentEditing={item => editedOwners.push(item.projectId)} />));
    assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /不可读来源：目录不可读/);
    assert.deepEqual(readOwners, ["p1"]);
    await act(async () => button(host, "继续编辑").click());
    assert.deepEqual(editedOwners, ["p1"]);
    assert.equal(host.querySelectorAll(".history-row").length, 1);
  } finally { await act(async () => root.unmount()); }
});
