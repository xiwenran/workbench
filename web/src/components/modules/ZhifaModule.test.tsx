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

test("发布页沿用账号列表与右侧预览，额外计划和项目作品不再铺开", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, HTMLButtonElement: window.HTMLButtonElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const methods = ["getZhifaStatus", "getZhifaWorkspaceState", "saveZhifaWorkspaceState"] as const;
  const originals = Object.fromEntries(methods.map(name => [name, workbenchApi[name]]));
  workbenchApi.getZhifaStatus = async () => ({ capabilities: { publisherControl: true, schedulerPlatforms: ["xiaohongshu"] }, configured: { feishu: false, yixiaoer: false, writing: false }, scheduler: { running: false, activePlatforms: [], nextCheck: null, scheduledCount: 0, recentLogs: [], currentProgress: null, schedule: {} }, imports: [] } as Awaited<ReturnType<typeof workbenchApi.getZhifaStatus>>);
  workbenchApi.getZhifaWorkspaceState = async () => ({ revision: 0, state: null });
  workbenchApi.saveZhifaWorkspaceState = async (_project, revision, state) => ({ revision: revision + 1, state });
  const root = createRoot(document.getElementById("root")!); let settings = 0;
  const button = (name: string) => [...document.querySelectorAll("button")].find(button => button.textContent === name)!;
  try {
    await act(async () => root.render(<ZhifaModule projectId="p1" onOpenSettings={() => settings++} />));
    assert.equal(button("知发调度").getAttribute("aria-pressed"), "true");
    assert.equal(button("发布管理").getAttribute("aria-pressed"), "false");
    await act(async () => button("发布").click());
    assert.match(document.body.textContent!, /飞书发布记录/);
    assert.doesNotMatch(document.body.textContent!, /本地排期计划|导入计划 JSON/);
    assert.ok(document.querySelector('[aria-label="发布预览"]'));
    assert.equal(button("导入"), undefined);
    assert.doesNotMatch(document.body.textContent!, /加入账号池|工作台项目作品|一键自动分配/);
    assert.equal(document.querySelector('[role="dialog"]'), null);
    await act(async () => button("发布设置").click()); assert.equal(settings, 1);
  } finally {
    await act(async () => root.unmount());
    for (const name of methods) Object.assign(workbenchApi, { [name]: originals[name] });
  }
});
