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

test("发布排期合并为单页通览，去掉左栏四页签切换并直接展示待发布笔记与最近发布记录", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, HTMLButtonElement: window.HTMLButtonElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const methods = ["getZhifaStatus", "getZhifaWorkspaceState", "saveZhifaWorkspaceState"] as const;
  const originals = Object.fromEntries(methods.map(name => [name, workbenchApi[name]]));
  workbenchApi.getZhifaStatus = async () => ({ capabilities: { publisherControl: true, schedulerPlatforms: ["xiaohongshu"] }, configured: { feishu: false, yixiaoer: false }, scheduler: { running: false, activePlatforms: [], nextCheck: null, scheduledCount: 0, recentLogs: [], currentProgress: null, schedule: { periods: [{ startTime: "06:00", endTime: "23:52", intervalMinutes: 10 }] } }, imports: [] } as Awaited<ReturnType<typeof workbenchApi.getZhifaStatus>>);
  workbenchApi.getZhifaWorkspaceState = async () => ({ revision: 0, state: null });
  workbenchApi.saveZhifaWorkspaceState = async (_project, revision, state) => ({ revision: revision + 1, state });
  const root = createRoot(document.getElementById("root")!); let settings = 0;
  const button = (name: string) => [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === name)!;
  try {
    await act(async () => root.render(<ZhifaModule projectId="p1" onOpenSettings={() => settings++} />));
    assert.equal(button("知发调度"), undefined, "不再有顶部两个标签");
    assert.equal(button("发布管理"), undefined);
    assert.equal(document.querySelector(".zf-nav-list"), null, "不再有左侧四页签切换栏");
    assert.ok(document.querySelector('[aria-label="发布预览"]'));
    assert.ok(document.querySelector('[aria-label="发布状态与操作"]'));
    assert.match(document.body.textContent!, /自动发布已暂停/);
    assert.match(document.body.textContent!, /06:00–23:52/);
    assert.ok(button("开启发布"));
    assert.equal(document.querySelector('.zf-overview-switch button[aria-pressed="true"]')?.textContent, "待发布笔记（0）");
    await act(async () => button("最近发布记录").click());
    assert.equal(document.querySelector('.zf-overview-switch button[aria-pressed="true"]')?.textContent, "最近发布记录");
    assert.doesNotMatch(document.body.textContent!, /扫描窗口|运行总览|本地排期计划|导入计划 JSON|加入账号池/);
    assert.equal(document.querySelector('[aria-label="当前发布进度"]'), null, "空闲时不展示多余的当前任务栏");
    await act(async () => button("发布账号").click()); assert.equal(settings, 1);
    await act(async () => button("发布设置").click()); assert.equal(settings, 2);
  } finally {
    await act(async () => root.unmount());
    for (const name of methods) Object.assign(workbenchApi, { [name]: originals[name] });
  }
});
