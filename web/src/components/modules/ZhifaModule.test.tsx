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

test("发布排期以账号数据同款看板展示：概况卡、多条进度、按日柱状图、账号分布时间轴与去噪记录", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, HTMLButtonElement: window.HTMLButtonElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const methods = ["getZhifaStatus", "getZhifaWorkspaceState", "saveZhifaWorkspaceState"] as const;
  const originals = Object.fromEntries(methods.map(name => [name, workbenchApi[name]]));
  const now = Date.now();
  workbenchApi.getZhifaStatus = async () => ({
    capabilities: { publisherControl: true, schedulerPlatforms: ["xiaohongshu"] },
    configured: { feishu: true, yixiaoer: true },
    scheduler: {
      running: true,
      activePlatforms: ["xiaohongshu"],
      nextCheck: new Date(now + 600_000).toISOString(),
      scheduledCount: 2,
      scheduledTasks: [
        { recordId: "r1", title: "语文拼音课件", account: "示例账号A", platform: "xiaohongshu", publishTime: now + 15 * 60_000, remainingMs: 15 * 60_000 },
        { recordId: "r2", title: "英语语法课件", account: "示例账号B", platform: "xiaohongshu", publishTime: now + 24 * 3600_000, remainingMs: 24 * 3600_000 },
      ],
      activeJobs: [
        { recordId: "a1", title: "赤壁赋课件", account: "示例账号A", platform: "xiaohongshu", phase: "running", message: "正在提交" },
        { recordId: "a2", title: "劝学课件", account: "示例账号C", platform: "xiaohongshu", phase: "following", message: "等待平台回执" },
        { recordId: "a3", title: "已删测试笔记", account: "示例账号B", platform: "xiaohongshu", phase: "review", message: "飞书原记录已删除或移出当前数据表，已跳过核对" },
        { recordId: "a4", title: "已改期旧笔记", account: "示例账号C", platform: "xiaohongshu", phase: "review", message: "飞书排期时间已调整，请重新扫描排期" },
      ],
      reviewCount: 2,
      recentLogs: [
        { level: "info", time: new Date(now - 60_000).toISOString(), message: "定时检查完成：2 条待发布" },
        { level: "info", time: new Date(now - 120_000).toISOString(), message: "小红书（示例账号A）《登泰山记》发布成功" },
      ],
      currentProgress: null,
      schedule: { periods: [{ startTime: "06:00", endTime: "23:52", intervalMinutes: 10 }] },
    },
    imports: [],
  } as Awaited<ReturnType<typeof workbenchApi.getZhifaStatus>>);
  workbenchApi.getZhifaWorkspaceState = async () => ({ revision: 0, state: null });
  workbenchApi.saveZhifaWorkspaceState = async (_project, revision, state) => ({ revision: revision + 1, state });
  const root = createRoot(document.getElementById("root")!); let settings = 0;
  const button = (name: string) => [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === name)!;
  try {
    await act(async () => root.render(<ZhifaModule projectId="p1" onOpenSettings={() => settings++} />));
    assert.equal(document.querySelector(".zf-nav-list"), null, "不再有左侧四页签切换栏");
    assert.ok(document.querySelector('[aria-label="发布排期看板"]'));
    assert.ok(document.querySelector('[aria-label="当前处理进度"]'));
    assert.match(document.body.textContent!, /赤壁赋课件/);
    assert.match(document.body.textContent!, /劝学课件/);
    assert.doesNotMatch(document.body.textContent!, /已删测试笔记/, "飞书原记录已删除不作为待核对异常刷屏");
    assert.doesNotMatch(document.body.textContent!, /已改期旧笔记/, "飞书排期时间已调整的旧快照不作为待核对异常刷屏");
    assert.doesNotMatch(document.body.textContent!, /未来排期节奏/, "已移除冗余按日柱状图模块");
    assert.match(document.body.textContent!, /排期明细与账号分布/);
    assert.ok(document.querySelector('[aria-label="按日期分组筛选"]'));
    assert.ok(document.querySelector('[aria-label="按状态分组筛选日志"]'));
    assert.match(document.body.textContent!, /15 分钟后/);
    assert.doesNotMatch(document.body.textContent!, /定时检查完成/, "默认折叠心跳刷屏日志");
    assert.match(document.body.textContent!, /登泰山记/);

    // 点击「今天」日期分组筛选
    const todayBtn = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="按日期分组筛选"] button')].find(b => (b.textContent ?? "").startsWith("今天"))!;
    await act(async () => todayBtn.click());
    assert.match(document.querySelector(".zf-timeline-pane")?.textContent ?? "", /语文拼音课件/);
    assert.doesNotMatch(document.querySelector(".zf-timeline-pane")?.textContent ?? "", /英语语法课件/);
    const allDayBtn = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="按日期分组筛选"] button')].find(b => (b.textContent ?? "").startsWith("全部"))!;
    await act(async () => allDayBtn.click());

    // 点击左侧「示例账号B」筛选时间轴
    const accountBtn = [...document.querySelectorAll<HTMLButtonElement>(".feedback-topics__list button")].find(b => (b.textContent ?? "").includes("示例账号B"))!;
    await act(async () => accountBtn.click());
    const timelineText = document.querySelector(".zf-timeline-pane")?.textContent ?? "";
    assert.match(timelineText, /英语语法课件/);
    assert.doesNotMatch(timelineText, /语文拼音课件/);

    await act(async () => button("发布账号").click()); assert.equal(settings, 1);
    await act(async () => button("发布设置").click()); assert.equal(settings, 2);
  } finally {
    await act(async () => root.unmount());
    for (const name of methods) Object.assign(workbenchApi, { [name]: originals[name] });
  }
});
