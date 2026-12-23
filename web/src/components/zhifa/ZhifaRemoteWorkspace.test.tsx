import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { workbenchApi } from "../../lib/workbench-api.js";
import type { ZhifaIntegrationStatus, ZhifaRecord, ZhifaWorkspaceState } from "@core/zhifa-integration-types.js";
import { useZhifaRemoteWorkspace } from "./ZhifaRemoteWorkspace.js";
import { createZhifaWorkspace, useZhifaWorkspaceState, ZHIFA_WORKSPACE_RESTORED } from "./zhifa-workspace-types.js";

test("原工作台接真实typed业务桥：恢复项目草稿、审批阻断、预览确认导入和外部动作显式确认", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, HTMLButtonElement: window.HTMLButtonElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 20, top: 20, bottom: 40, right: 200, height: 20, width: 180, x: 20, y: 20, toJSON: () => ({}) });
  Object.defineProperty(window, "innerWidth", { value: 1280 }); Object.defineProperty(window, "innerHeight", { value: 900 });
  const methods = ["getZhifaStatus", "getZhifaWorkspaceState", "saveZhifaWorkspaceState", "scanZhifaSources", "listZhifaAccounts", "listZhifaRecords", "validateZhifaSchedule", "previewZhifaImport", "confirmZhifaImport", "getZhifaImportJob", "startZhifaScheduler", "publishZhifaRecord", "createZhifaUploadSession", "uploadZhifaSourceFile", "completeZhifaUploadSession"] as const;
  const originals = Object.fromEntries(methods.map((name) => [name, workbenchApi[name]]));
  const state: ZhifaWorkspaceState = { ...createZhifaWorkspace(), sourceIds: ["source-1"], activeTopic: "source-1:教学", selectedNoteKey: "note-1", accounts: [{ label: "账号一", platform: "xiaohongshu", storeGroup: "店铺一" }], assignments: { "note-1": { xhs: "账号一", dy: "", time: "2026-10-19T10:00", manual: true } }, noteDrafts: { "note-1": { title: "已编辑标题", body: "已编辑正文", tags: ["教学"], imageIndexes: [0], skipped: false } } };
  const serviceStatus: ZhifaIntegrationStatus = { capabilities: { sourceScan: true, remoteAccounts: true, remoteRecords: true, import: true, publisherControl: true, musicValidation: true, schedulerPlatforms: ["xiaohongshu"] }, configured: { feishu: true, yixiaoer: true }, scheduler: { running: true, channels: { yixiaoer: { running: false, scheduledCount: 2 }, bitbrowser: { running: true, scheduledCount: 3 } }, activePlatforms: ["xiaohongshu"], nextCheck: null, scheduledCount: 5, scheduledTasks: [], schedule: {}, recentLogs: [], currentProgress: null }, imports: [] };
  let approval = true, previewCalls = 0, confirmCalls = 0, startCalls = 0, publishCalls = 0, scanCalls = 0;
  const writes: { projectId: string; revision: number; state: ZhifaWorkspaceState }[] = [];
  workbenchApi.getZhifaStatus = async () => serviceStatus;
  workbenchApi.getZhifaWorkspaceState = async () => ({ revision: 4, state });
  workbenchApi.saveZhifaWorkspaceState = async (projectId, revision, next) => { writes.push({ projectId, revision, state: next }); return { revision: revision + 1, state: next }; };
  workbenchApi.scanZhifaSources = async (_project, ids) => { scanCalls++; assert.deepEqual(ids, ["source-1"]); return { sources: [{ sourceId: "source-1", label: "素材", relativePath: "materials" }], topics: [{ sourceId: "source-1", topic: "教学", notes: [{ sourceId: "source-1", noteKey: "note-1", folderName: "笔记一", topic: "教学", images: [{ name: "1.png", size: 5, imageIndex: 0, url: "/api/zhifa/media?sourceId=source-1&noteKey=note-1" }], videos: [], imageCount: 1, videoCount: 0, hasVideo: false, warnings: [] }] }] }; };
  workbenchApi.listZhifaAccounts = async () => ({ accounts: [{ id: "a1", platformName: "小红书", platformAccountName: "账号一", aliases: [], loginStatus: 1 }], authorization: { xiaohongshu: ["账号一"], douyin: [] } });
  workbenchApi.listZhifaRecords = async () => ({ records: [], nextCursor: null, hasMore: false });
  workbenchApi.validateZhifaSchedule = async () => ({ ok: true, approvals: approval ? [{ message: "主题跨账号需核对" }] : [], schedule: [], stats: { warnings: [], scheduledCount: 1 }, constraints: {} });
  workbenchApi.previewZhifaImport = async (_project, records) => { previewCalls++; assert.equal(records[0]?.title, "已编辑标题"); assert.equal(records[0]?.body, "已编辑正文"); assert.equal(records[0]?.sourceId, "source-1"); return { previewId: "preview-1", records: [{ noteKey: "note-1", status: "preview" }], summary: { total: 1, ready: 1, skipped: 0, failed: 0 } }; };
  workbenchApi.confirmZhifaImport = async () => { confirmCalls++; return { jobId: "job-1" }; };
  workbenchApi.getZhifaImportJob = async () => ({ id: "job-1", state: "completed", progress: { done: 1, total: 1, imageDone: 1, imageTotal: 1 }, results: [{ noteKey: "note-1", status: "created", recordId: "r1" }] });
  workbenchApi.startZhifaScheduler = async (_project, platforms) => { assert.deepEqual(platforms, ["xiaohongshu"]); startCalls++; return {} as any; };
  workbenchApi.publishZhifaRecord = async () => { publishCalls++; return {} as any; };
  const uploaded: string[] = []; let uploadComplete = 0;
  workbenchApi.createZhifaUploadSession = async (_project, label) => { assert.equal(label, "教学"); return { uploadId: "upload-1", sourceId: "source-1" }; };
  workbenchApi.uploadZhifaSourceFile = async (_project, uploadId, relativePath) => { assert.equal(uploadId, "upload-1"); uploaded.push(relativePath); return {}; };
  workbenchApi.completeZhifaUploadSession = async () => { uploadComplete++; return { sourceId: "source-1", label: "素材", relativePath: ".zhifa/uploads/source-1" }; };
  function Harness({ projectId, tab = "import" }: { projectId: string; tab?: "overview" | "publish" | "import" }) {
    const workspace = useZhifaWorkspaceState(projectId);
    const remote = useZhifaRemoteWorkspace({ projectId, tab, workspace, onOpenSettings() {}, onSelectRemote() {} });
    return <div>{remote.feedback}{remote.controls}{remote.sourceControls}{remote.scanTable}{remote.notePreview}{remote.importReport}<button onClick={() => workspace.update({ startDate: "2026-10-20" })}>修改日期</button></div>;
  }
  const root = createRoot(document.getElementById("root")!);
  const button = (text: string) => { const result = [...document.querySelectorAll("button")].find((entry) => entry.textContent === text); assert.ok(result, text); return result as HTMLButtonElement; };
  try {
    await act(async () => root.render(<Harness projectId="p1" tab="overview" />));
    assert.equal(scanCalls, 0);
    assert.doesNotMatch(document.body.textContent!, /比特/);
    assert.match(document.querySelector(".zf-toolbar-status")!.textContent!, /待发布 2/);
    await act(async () => root.render(<Harness projectId="p1" tab="publish" />));
    assert.equal(scanCalls, 0);
    await act(async () => root.render(<Harness projectId="p1" />));
    assert.equal(scanCalls, 1);
    assert.doesNotMatch(document.body.textContent!, /允许工作台使用此账号|保存所选账号授权/);
    assert.match(document.body.textContent!, /手动改过/);
    await act(async () => button("修改日期").click()); assert.equal(writes[0]?.projectId, "p1"); assert.equal(writes[0]?.revision, 4);
    await act(async () => button("校验并预览导入").click()); assert.equal(previewCalls, 0); assert.match(document.body.textContent!, /排期需审批/); assert.equal(confirmCalls, 0);
    approval = false;
    await act(async () => button("校验并预览导入").click()); assert.equal(previewCalls, 1);
    await act(async () => button("确认导入飞书").click()); assert.equal(confirmCalls, 0); assert.ok(document.querySelector('[role="dialog"]'));
    await act(async () => (document.querySelector('[role="dialog"] .workbench-modal__actions button:last-child') as HTMLButtonElement).click()); assert.equal(confirmCalls, 1); assert.match(document.body.textContent!, /已创建飞书记录/);
    assert.match(document.body.textContent!, /自动发布 已暂停/);
    assert.doesNotMatch(document.body.textContent!, /比特/);
    assert.equal(button("开启发布").disabled, false);
    await act(async () => button("开启发布").click()); assert.equal(startCalls, 0);
    await act(async () => button("取消").click()); assert.equal(startCalls, 0);
    await act(async () => button("立即补发").click()); assert.equal(publishCalls, 0);
    await act(async () => button("取消").click()); assert.equal(publishCalls, 0);
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(fileInput, "files", { configurable: true, value: [{ name: "1.png", webkitRelativePath: "教学/1/1.png", size: 5 }, { name: ".env", webkitRelativePath: "教学/.env", size: 3 }, { name: "notes.txt", webkitRelativePath: "教学/notes.txt", size: 3 }] });
    await act(async () => fileInput.dispatchEvent(new window.Event("change", { bubbles: true })));
    assert.deepEqual(uploaded, ["教学/1/1.png"]); assert.equal(uploadComplete, 1); assert.match(document.body.textContent!, /跳过 2 个非媒体或隐藏文件/);
    assert.equal(document.querySelector("[src^='file:']"), null);
  } finally {
    await act(async () => root.unmount());
    for (const name of methods) Object.assign(workbenchApi, { [name]: originals[name] });
  }
});

test("飞书发布记录按各平台状态折叠已发布，忽略旧总列", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, HTMLButtonElement: window.HTMLButtonElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 20, top: 20, bottom: 40, right: 200, height: 20, width: 180, x: 20, y: 20, toJSON: () => ({}) });
  Object.defineProperty(window, "innerWidth", { value: 1280 });
  Object.defineProperty(window, "innerHeight", { value: 900 });
  const original = { status: workbenchApi.getZhifaStatus, workspace: workbenchApi.getZhifaWorkspaceState, records: workbenchApi.listZhifaRecords };
  workbenchApi.getZhifaStatus = async () => ({
    capabilities: { sourceScan: true, remoteAccounts: true, remoteRecords: true, import: true, publisherControl: true, musicValidation: true, schedulerPlatforms: ["xiaohongshu"] },
    configured: { feishu: true, yixiaoer: true },
    scheduler: { running: false, activePlatforms: [], nextCheck: null, scheduledCount: 0, schedule: {}, recentLogs: [], currentProgress: null },
    imports: [],
  });
  workbenchApi.getZhifaWorkspaceState = async () => ({ revision: 0, state: null });
  workbenchApi.listZhifaRecords = async (_project, { platform } = {}) => {
    const isDouyin = platform === "douyin";
    const record = (pending: boolean): ZhifaRecord => {
      const status = pending ? "待发布" : "已发布";
      const otherStatus = pending ? "已发布" : "待发布";
      return {
        recordId: pending ? "pending" : "done", platform: isDouyin ? "抖音" : "小红书",
        title: pending ? "本平台仍待发布" : "本平台已经发布", description: "", tags: [], contentType: "图文", attachments: [],
        xiaohongshuAccount: "图文号", douyinAccount: "抖音号",
        xiaohongshuStatus: isDouyin ? otherStatus : status, douyinStatus: isDouyin ? status : otherStatus,
        publishTime: null, published: pending, note: "", topic: "",
      };
    };
    return { records: [record(true), record(false)], nextCursor: null, hasMore: false };
  };
  function Harness() {
    const workspace = useZhifaWorkspaceState("p1");
    const remote = useZhifaRemoteWorkspace({ projectId: "p1", tab: "publish", workspace, onOpenSettings() {}, onSelectRemote() {} });
    return <>{remote.recordsMain}{remote.recordsPreview}</>;
  }
  const root = createRoot(document.getElementById("root")!);
  const click = (selector: string) => {
    const button = document.querySelector<HTMLButtonElement>(selector);
    assert.ok(button, selector);
    button.click();
  };
  const assertPendingOnly = () => {
    assert.match(document.body.textContent!, /本平台仍待发布/);
    assert.doesNotMatch(document.body.textContent!, /本平台已经发布/);
  };
  try {
    await act(async () => root.render(<Harness />));
    await act(async () => click(".zf-nav-list button"));
    assertPendingOnly();
    const toggle = () => click(".zf-remote-records > .zf-actions:last-child button:last-child");
    await act(async () => toggle());
    assert.match(document.body.textContent!, /本平台已经发布/);
    await act(async () => toggle());
    await act(async () => click('button[aria-label="记录平台"]'));
    await act(async () => click('button[data-value="douyin"]'));
    assertPendingOnly();
  } finally {
    await act(async () => root.unmount());
    workbenchApi.getZhifaStatus = original.status;
    workbenchApi.getZhifaWorkspaceState = original.workspace;
    workbenchApi.listZhifaRecords = original.records;
  }
});

test("项目切换时旧项目排队保存不串入新项目，重新挂载读取已保存字段", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const original = { get: workbenchApi.getZhifaWorkspaceState, save: workbenchApi.saveZhifaWorkspaceState };
  const values = new Map<string, ZhifaWorkspaceState>();
  let finish: (() => void) | undefined;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const saves: string[] = [];
  workbenchApi.getZhifaWorkspaceState = async (projectId) => ({ revision: 0, state: values.get(projectId) ?? null });
  workbenchApi.saveZhifaWorkspaceState = async (projectId, revision, state) => { saves.push(projectId); if (projectId === "p1") await pending; values.set(projectId, state); return { revision: revision + 1, state }; };
  function Harness({ projectId }: { projectId: string }) { const workspace = useZhifaWorkspaceState(projectId); return <><p>{projectId}:{workspace.state.activeTopic}</p><button disabled={!workspace.ready} onClick={() => workspace.update({ activeTopic: "已保存主题", startDate: "2026-10-20", accounts: [{ label: "账号一", platform: "xiaohongshu", storeGroup: "店铺一" }], assignments: { note: { xhs: "账号一", dy: "", time: "2026-10-20T10:00", manual: true } } })}>保存编辑</button></>; }
  let root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(<Harness projectId="p1" />));
    await act(async () => (document.querySelector("button") as HTMLButtonElement).click());
    await act(async () => root.render(<Harness projectId="p2" />)); assert.doesNotMatch(document.body.textContent!, /已保存主题/);
    await act(async () => { finish!(); await pending; }); assert.deepEqual(saves, ["p1"]);
    await act(async () => root.unmount()); root = createRoot(document.getElementById("root")!);
    await act(async () => root.render(<Harness projectId="p1" />)); assert.match(document.body.textContent!, /p1:已保存主题/);
    assert.equal(values.get("p1")?.assignments.note?.manual, true); assert.equal(values.get("p2"), undefined);
  } finally { finish?.(); await act(async () => root.unmount()); workbenchApi.getZhifaWorkspaceState = original.get; workbenchApi.saveZhifaWorkspaceState = original.save; }
});

test("恢复事件只重载当前项目，停止旧排队写并沿恢复revision保存", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const original = { get: workbenchApi.getZhifaWorkspaceState, save: workbenchApi.saveZhifaWorkspaceState };
  let serverState = { ...createZhifaWorkspace(), activeTopic: "原稿" }, serverRevision = 1, reads = 0;
  let release: (() => void) | undefined;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const writes: { revision: number; topic: string }[] = [];
  workbenchApi.getZhifaWorkspaceState = async () => { reads++; return { revision: serverRevision, state: serverState }; };
  workbenchApi.saveZhifaWorkspaceState = async (_project, revision, next) => {
    writes.push({ revision, topic: next.activeTopic });
    if (revision === 1) await pending;
    if (revision !== serverRevision) throw new Error("版本冲突");
    serverRevision++; serverState = next; return { revision: serverRevision, state: serverState };
  };
  function Harness() { const workspace = useZhifaWorkspaceState("p1"); return <><p>{workspace.state.activeTopic}</p><p>{workspace.notice}</p><p role="alert">{workspace.error}</p>{["旧编辑一", "旧编辑二", "恢复后编辑"].map((topic) => <button key={topic} disabled={!workspace.ready} onClick={() => workspace.update({ activeTopic: topic })}>{topic}</button>)}</>; }
  const root = createRoot(document.getElementById("root")!);
  const click = (text: string) => ([...document.querySelectorAll("button")].find((button) => button.textContent === text) as HTMLButtonElement).click();
  try {
    await act(async () => root.render(<Harness />));
    await act(async () => click("旧编辑一"));
    await act(async () => click("旧编辑二"));
    await act(async () => window.dispatchEvent(new window.CustomEvent(ZHIFA_WORKSPACE_RESTORED, { detail: { projectId: "p2", revision: 2 } }))); assert.equal(reads, 1);
    serverRevision = 2; serverState = { ...createZhifaWorkspace(), activeTopic: "恢复稿" };
    await act(async () => window.dispatchEvent(new window.CustomEvent(ZHIFA_WORKSPACE_RESTORED, { detail: { projectId: "p1", revision: 2 } })));
    assert.equal(reads, 2); assert.equal(document.querySelector("p")!.textContent, "恢复稿");
    await act(async () => { release!(); await pending; }); assert.equal(writes.length, 1); assert.equal(serverState.activeTopic, "恢复稿");
    assert.match(document.body.textContent!, /未提交的编辑已停止保存/);
    await act(async () => click("恢复后编辑")); assert.equal(writes[1]?.revision, 2); assert.equal(serverRevision, 3); assert.equal(serverState.activeTopic, "恢复后编辑");
  } finally { release?.(); await act(async () => root.unmount()); workbenchApi.getZhifaWorkspaceState = original.get; workbenchApi.saveZhifaWorkspaceState = original.save; }
});
