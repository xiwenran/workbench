import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { ZhifaModule, groupZhifaEntries, zhifaTimeSlots } from "./ZhifaModule.js";
import { workbenchApi } from "../../lib/workbench-api.js";

test("时间窗口跨日分配按北京时间，拒绝无效窗口", () => {
  assert.deepEqual(zhifaTimeSlots(3, [{ start: "10:00", end: "11:00" }], 30, "2026-10-18"), ["2026-10-18T10:00", "2026-10-18T10:30", "2026-10-19T10:00"]);
  assert.throws(() => zhifaTimeSlots(1, [{ start: "12:00", end: "10:00" }], 30, "2026-10-18"), /开始早于结束/);
  assert.throws(() => zhifaTimeSlots(1, [{ start: "10:00", end: "11:00" }], 30, "2026-02-30"), /日期无效/);
});

test("发布排期合并为一个入口，内容区默认显示即将发布", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, HTMLButtonElement: window.HTMLButtonElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const methods = ["getZhifaStatus", "getZhifaWorkspaceState", "saveZhifaWorkspaceState"] as const;
  const originals = Object.fromEntries(methods.map(name => [name, workbenchApi[name]]));
  workbenchApi.getZhifaStatus = async () => ({ capabilities: { publisherControl: true, schedulerPlatforms: ["xiaohongshu"] }, configured: { feishu: false, yixiaoer: false }, scheduler: { running: false, activePlatforms: [], nextCheck: null, scheduledCount: 0, recentLogs: [], currentProgress: null, schedule: {} }, imports: [] } as Awaited<ReturnType<typeof workbenchApi.getZhifaStatus>>);
  workbenchApi.getZhifaWorkspaceState = async () => ({ revision: 0, state: null });
  workbenchApi.saveZhifaWorkspaceState = async (_project, revision, state) => ({ revision: revision + 1, state });
  const root = createRoot(document.getElementById("root")!); let settings = 0;
  const button = (name: string) => [...document.querySelectorAll("button")].find(button => button.textContent === name)!;
  try {
    await act(async () => root.render(<ZhifaModule projectId="p1" onOpenSettings={() => settings++} />));
    assert.equal(button("知发调度"), undefined, "不再有顶部两个标签");
    assert.equal(button("发布管理"), undefined);
    assert.equal(button("总览"), undefined, "不再有页内导航");
    assert.ok(document.querySelector('[aria-label="发布预览"]'));
    assert.match(document.body.textContent!, /运行总览/);
    const navigation = [...document.querySelectorAll('.zf-nav-list button')].map(node => node.firstElementChild?.textContent);
    assert.deepEqual(navigation, ["运行概况", "当前任务", "排期与动态", "扫描窗口"]);
    assert.equal(document.querySelector('.zf-nav-list button[aria-pressed="true"]')?.firstElementChild?.textContent, "排期与动态");
    assert.equal(document.querySelector('.zf-overview-switch button[aria-pressed="true"]')?.textContent, "即将发布");
    await act(async () => button("最近动态").click());
    assert.equal(document.querySelector('.zf-overview-switch button[aria-pressed="true"]')?.textContent, "最近动态");
    assert.doesNotMatch(document.body.textContent!, /本地排期计划|导入计划 JSON|加入账号池|工作台项目作品|一键自动分配|查看发布任务|收起发布任务|AI安排|保存发布任务/);
    assert.equal(document.querySelector('[aria-label="比特发布任务"], [aria-label="发布提醒"], .publishing-workspace, textarea'), null);
    assert.equal(document.querySelector('[role="dialog"]'), null);
    await act(async () => button("发布账号设置").click()); assert.equal(settings, 1);
    await act(async () => button("发布设置").click()); assert.equal(settings, 2);
  } finally {
    await act(async () => root.unmount());
    for (const name of methods) Object.assign(workbenchApi, { [name]: originals[name] });
  }
});
