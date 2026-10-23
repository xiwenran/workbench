import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { ZhifaModule, groupZhifaEntries, zhifaTimeSlots } from "./ZhifaModule.js";
import { workbenchApi } from "../../lib/workbench-api.js";
import { projectContentApi } from "../../lib/project-content-api.js";
import type { LocalDraft } from "@core/zhifa-preparation.js";
import type { LocalPlan } from "@core/zhifa-planning.js";

test("时间窗口跨日分配按北京时间，拒绝无效窗口", () => {
  assert.deepEqual(zhifaTimeSlots(3, [{ start: "10:00", end: "11:00" }], 30, "2026-10-18"), ["2026-10-18T10:00", "2026-10-18T10:30", "2026-10-19T10:00"]);
  assert.throws(() => zhifaTimeSlots(1, [{ start: "12:00", end: "10:00" }], 30, "2026-10-18"), /开始早于结束/);
  assert.throws(() => zhifaTimeSlots(1, [{ start: "10:00", end: "11:00" }], 30, "2026-02-30"), /日期无效/);
});

test("知发原三级工作区可达，素材预览调序封面保存，计划重开分组，外部动作禁用", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, HTMLButtonElement: window.HTMLButtonElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 20, top: 20, bottom: 40, right: 200, height: 20, width: 180, x: 20, y: 20, toJSON: () => ({}) });
  Object.defineProperty(window, "innerWidth", { value: 1280 }); Object.defineProperty(window, "innerHeight", { value: 900 });
  const original = { bootstrap: workbenchApi.bootstrap, artifacts: workbenchApi.listProjectArtifacts, list: workbenchApi.listLocalDrafts, plans: workbenchApi.listLocalPlans, preview: workbenchApi.previewLocalDraft, save: workbenchApi.saveLocalDraft, read: workbenchApi.readLocalDraft, plan: workbenchApi.readLocalPlan, contents: projectContentApi.list };
  const remoteOriginal = { get: workbenchApi.getZhifaStatus, workspace: workbenchApi.getZhifaWorkspaceState, save: workbenchApi.saveZhifaWorkspaceState };
  workbenchApi.getZhifaStatus = async () => ({ capabilities: { sourceScan: true, remoteAccounts: true, remoteRecords: true, import: true, publisherControl: true, musicValidation: true, writing: false, schedulerPlatforms: ["xiaohongshu"] }, configured: { feishu: false, yixiaoer: false, writing: false }, scheduler: { running: false, activePlatforms: [], nextCheck: null, scheduledCount: 0, schedule: {}, recentLogs: [], currentProgress: null }, imports: [] });
  workbenchApi.getZhifaWorkspaceState = async () => ({ revision: 0, state: null });
  workbenchApi.saveZhifaWorkspaceState = async (_project, revision, state) => ({ revision: revision + 1, state });
  const images = [0, 1].map((imageIndex) => ({ artifactId: "a1", imageIndex, path: `/tmp/zhifa-page-${imageIndex}.png`, name: `${imageIndex}.png` }));
  const draft: LocalDraft = { schemaVersion: 1, id: "draft-original", projectId: "p1", artifactId: "a1", createdAt: "2026-10-17T08:00:00Z", title: "已保存标题", body: "已保存正文", images, coverIndex: 0 };
  const plan: LocalPlan = { schemaVersion: 1, id: "plan-1", projectId: "p1", status: "local", createdAt: "2026-10-17T08:00:00Z", entries: [{ draftId: draft.id, account: { label: "测试账号", platform: "xiaohongshu", storeGroup: "本地分组" }, scheduledAt: "2026-10-18T10:00:00+08:00" }], sourceDrafts: [draft.id], validation: { ok: true, approvals: [], stats: { warnings: [] } } };
  let stored: LocalDraft | undefined;
  let openedPlan = 0;
  workbenchApi.bootstrap = async () => ({ projects: [{ id: "p1", name: "项目一" }] } as Awaited<ReturnType<typeof workbenchApi.bootstrap>>);
  workbenchApi.listProjectArtifacts = async () => [{ kind: "visual", id: "a1", skillName: "信息图", timestamp: 1, imagePaths: images.map((image) => image.path), pptxPaths: [], promptPaths: [] }];
  workbenchApi.listLocalDrafts = async () => [draft]; workbenchApi.listLocalPlans = async () => [plan]; projectContentApi.list = async () => [];
  workbenchApi.previewLocalDraft = async () => ({ images, title: "", body: "", coverIndex: 0 });
  workbenchApi.readLocalDraft = async (_project, id) => id === stored?.id ? stored : draft;
  workbenchApi.readLocalPlan = async () => { openedPlan++; return plan; };
  workbenchApi.saveLocalDraft = async (_project, input) => stored = { ...draft, id: "draft-new", images: input.imageIndexes!.map((index) => images[index]!), coverIndex: input.coverIndex!, title: input.title!, body: input.body! };
  const root = createRoot(document.getElementById("root")!);
  const button = (text: string) => { const result = [...document.querySelectorAll("button")].find((entry) => entry.textContent === text); assert.ok(result, text); return result as HTMLButtonElement; };
  try {
    await act(async () => root.render(<ZhifaModule projectId="p1" onOpenSettings={() => undefined} />));
    assert.match(document.querySelector(".zf-workspace-main")!.textContent!, /运行总览/);
    assert.equal(document.querySelector(".zf-module-bar"), null);
    assert.equal(document.querySelectorAll('.zf-primary-rail [aria-label="发布排期页面"] button').length, 3);
    assert.equal(document.querySelector('.zf-primary-rail [aria-current="page"] .zf-primary-nav-label')?.textContent, "总览");
    assert.match(document.querySelector(".zf-preview-hero")!.textContent!, /发布排期/);
    const taskCategory = [...document.querySelectorAll<HTMLButtonElement>('.zf-nav-list button')].find(entry => entry.textContent?.startsWith("当前任务"))!;
    await act(async () => taskCategory.click());
    assert.equal(taskCategory.getAttribute("aria-pressed"), "true");
    assert.match(document.querySelector('.zf-overview-details')!.textContent!, /当前任务/);
    assert.ok(button("立即补发").disabled);
    await act(async () => button("导入").click());
    assert.ok(document.querySelector(".zf-import-table"));
    assert.match(document.querySelector(".zf-workspace-main")!.textContent!, /小红书账号池/);
    await act(async () => (document.querySelector('[aria-label="查看信息图"]') as HTMLButtonElement).click());
    assert.equal(document.querySelectorAll(".zf-preview-thumbs li").length, 2);
    assert.equal((document.querySelector('[aria-label="草稿标题"]') as HTMLInputElement).value, "已保存标题");
    await act(async () => button("后移").click());
    await act(async () => button("保存本地草稿").click());
    assert.equal(stored?.images[0]?.imageIndex, 1); assert.equal(stored?.coverIndex, 1);
    assert.ok(button("已保存本地草稿").disabled);
    await act(async () => button("发布").click());
    await act(async () => (document.querySelector('[aria-label="已保存本地计划"]') as HTMLButtonElement).click());
    await act(async () => (document.querySelector('[role="option"]') as HTMLButtonElement).click());
    assert.equal(openedPlan, 1); assert.equal(groupZhifaEntries(plan.entries).length, 1);
    const group = [...document.querySelectorAll(".zf-nav-list button")].find((element) => element.textContent?.includes("测试账号")) as HTMLButtonElement;
    assert.ok(group); await act(async () => group.click());
    assert.match(document.querySelector(".zf-workspace-preview")!.textContent!, /已保存标题/);
    assert.ok(button("立即发布").disabled); assert.match(document.querySelector(".zf-workspace-preview")!.textContent!, /本地计划/);
    assert.equal(document.querySelector(".zf-rail-footer button"), null); assert.equal(document.querySelector('[aria-label="知发项目"]'), null);
    assert.equal(document.querySelector('[role="dialog"]'), null);
  } finally {
    await act(async () => root.unmount());
    workbenchApi.bootstrap = original.bootstrap; workbenchApi.listProjectArtifacts = original.artifacts; workbenchApi.listLocalDrafts = original.list; workbenchApi.listLocalPlans = original.plans; workbenchApi.previewLocalDraft = original.preview; workbenchApi.saveLocalDraft = original.save; workbenchApi.readLocalDraft = original.read; workbenchApi.readLocalPlan = original.plan; projectContentApi.list = original.contents;
    workbenchApi.getZhifaStatus = remoteOriginal.get; workbenchApi.getZhifaWorkspaceState = remoteOriginal.workspace; workbenchApi.saveZhifaWorkspaceState = remoteOriginal.save;
  }
});
