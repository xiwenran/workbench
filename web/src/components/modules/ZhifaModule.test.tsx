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

test("发布排期以 2x2 四宫格展示：账号分布联动排期明细、左下实时进度与异常单条收口、右下日志单视图折叠与按需展开", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, HTMLButtonElement: window.HTMLButtonElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const methods = ["getZhifaStatus", "getZhifaWorkspaceState", "saveZhifaWorkspaceState", "cancelZhifaScheduledJob"] as const;
  const originals = Object.fromEntries(methods.map(name => [name, workbenchApi[name]]));
  const now = Date.now();
  const beijingDay = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
  const todayPublishTime = beijingDay(now + 15 * 60_000) === beijingDay(now) ? now + 15 * 60_000 : now;
  const cancelledIds: string[] = [];
  let reviewDismissed = false;
  workbenchApi.getZhifaStatus = async () => ({
    capabilities: { publisherControl: true, schedulerPlatforms: ["xiaohongshu"] },
    configured: { feishu: true, yixiaoer: true },
    scheduler: {
      running: true,
      activePlatforms: ["xiaohongshu"],
      nextCheck: new Date(now + 600_000).toISOString(),
      scheduledCount: 2,
      scheduledTasks: [
        { recordId: "r1", title: "语文拼音课件", account: "示例账号A", platform: "xiaohongshu", publishTime: todayPublishTime, remainingMs: 15 * 60_000 },
        { recordId: "r2", title: "英语语法课件", account: "示例账号B", platform: "xiaohongshu", publishTime: now + 24 * 3600_000, remainingMs: 24 * 3600_000 },
      ],
      activeJobs: [
        { id: "job-a1", recordId: "a1", title: "赤壁赋课件", account: "示例账号A", platform: "xiaohongshu", phase: "running", message: "正在提交" },
        { id: "job-a2", recordId: "a2", title: "劝学课件", account: "示例账号C", platform: "xiaohongshu", phase: "following", message: "等待平台回执" },
        { id: "job-a3", recordId: "a3", title: "已删测试笔记", account: "示例账号B", platform: "xiaohongshu", phase: "review", message: "飞书原记录已删除或移出当前数据表，已跳过核对" },
        { id: "job-a4", recordId: "a4", title: "已改期旧笔记", account: "示例账号C", platform: "xiaohongshu", phase: "review", message: "飞书排期时间已调整，请重新扫描排期" },
        ...(reviewDismissed
          ? []
          : [{ id: "job-real-review", recordId: "a5", title: "需人工核对笔记", account: "示例账号A", platform: "xiaohongshu", phase: "review", message: "原渠道回执待核对" }]),
      ],
      reviewCount: reviewDismissed ? 0 : 1,
      recentLogs: [
        { level: "info", time: new Date(now - 20_000).toISOString(), message: "飞书排期扫描完成" },
        { level: "info", time: new Date(now - 30_000).toISOString(), message: "定时检查完成：2 条待发布" },
        { level: "info", time: new Date(now - 60_000).toISOString(), message: "《登泰山记》发布成功，飞书已同步" },
        { level: "info", time: new Date(now - 90_000).toISOString(), message: "《登泰山记》已受理，飞书已同步发布中，等待原任务结果" },
        { level: "info", time: new Date(now - 120_000).toISOString(), message: "《孤立历史笔记》正在执行原排期" },
        { level: "info", time: new Date(now - 10_000).toISOString(), message: "《赤壁赋课件》正在执行原排期" },
      ],
      currentProgress: null,
      schedule: { periods: [{ startTime: "06:00", endTime: "23:52", intervalMinutes: 10 }] },
    },
    imports: [],
  } as unknown as Awaited<ReturnType<typeof workbenchApi.getZhifaStatus>>);
  workbenchApi.getZhifaWorkspaceState = async () => ({ revision: 0, state: null });
  workbenchApi.saveZhifaWorkspaceState = async (_project, revision, state) => ({ revision: revision + 1, state });
  workbenchApi.cancelZhifaScheduledJob = async (_project, id) => {
    cancelledIds.push(id);
    reviewDismissed = true;
    return { id, phase: "cancelled" };
  };
  const root = createRoot(document.getElementById("root")!); let settings = 0;
  const button = (name: string) => [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === name)!;
  try {
    await act(async () => root.render(<ZhifaModule projectId="p1" onOpenSettings={() => settings++} />));
    assert.equal(document.querySelector(".zf-nav-list"), null, "不再有左侧四页签切换栏");
    assert.ok(document.querySelector(".zf-dashboard__grid"), "应渲染 2x2 四宫格网格");
    assert.ok(document.querySelector('[aria-label="账号分布"]'));
    assert.ok(document.querySelector('[aria-label="排期明细"]'));
    assert.ok(document.querySelector('[aria-label="实时进度与待核对异常"]'));
    assert.ok(document.querySelector('[aria-label="最近发布记录"]'));
    assert.ok(document.querySelector('[aria-label="当前处理进度"]'));
    assert.ok(document.querySelector('[aria-label="待核对异常"]'));
    assert.match(document.body.textContent!, /赤壁赋课件/);
    assert.match(document.body.textContent!, /劝学课件/);
    assert.match(document.body.textContent!, /需人工核对笔记/);
    assert.doesNotMatch(document.body.textContent!, /已删测试笔记/, "飞书原记录已删除不作为待核对异常刷屏");
    assert.doesNotMatch(document.body.textContent!, /已改期旧笔记/, "飞书排期时间已调整的旧快照不作为待核对异常刷屏");
    assert.ok(document.querySelector('[aria-label="按日期分组筛选"]'));
    assert.ok(document.querySelector('[aria-label="按状态分组筛选日志"]'));
    assert.match(document.body.textContent!, /15 分钟后/);

    // 单视图默认隐藏心跳和飞书排期扫描；《登泰山记》折叠为 1 条成功；《孤立历史笔记》不误标进行中；仅《赤壁赋课件》标进行中
    assert.equal(button("完整流水"), undefined, "不再有双视图切换按钮");
    const logListText = document.querySelector(".zf-log-list")?.textContent ?? "";
    assert.doesNotMatch(logListText, /定时检查完成/, "默认隐藏定时检查心跳日志");
    assert.doesNotMatch(logListText, /飞书排期扫描完成/, "默认隐藏飞书排期扫描日志");
    assert.match(logListText, /登泰山记/);
    assert.equal(document.querySelectorAll(".zf-log-row").length, 3, "《登泰山记》2条应折叠为1条，共3条任务摘要");
    const infoFilterBtn = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="按状态分组筛选日志"] button')].find(b => (b.textContent ?? "").startsWith("进行中"))!;
    assert.equal(infoFilterBtn.textContent?.trim(), "进行中 (1)", "只有当前活跃的《赤壁赋课件》计入进行中");

    // 点击合并条数可原地展开过程明细
    const expandBtn = document.querySelector<HTMLButtonElement>(".zf-log-merged")!;
    assert.ok(expandBtn, "合并日志应提供可点击展开按钮");
    await act(async () => expandBtn.click());
    assert.equal(document.querySelectorAll(".zf-log-detail-item").length, 2, "展开后应看到该任务 2 条完整过程");
    await act(async () => expandBtn.click());
    assert.equal(document.querySelectorAll(".zf-log-detail-item").length, 0, "再次点击应收起过程明细");

    // 按需开启「含系统扫描」开关后可查看系统扫描日志
    await act(async () => button("含系统扫描 (2)").click());
    assert.equal(document.querySelectorAll(".zf-log-row").length, 5);
    assert.match(document.querySelector(".zf-log-list")?.textContent ?? "", /飞书排期扫描完成/);
    await act(async () => button("隐藏系统扫描").click());
    assert.equal(document.querySelectorAll(".zf-log-row").length, 3);

    // 点击「已发布 · 收口」按钮单条关闭待核对异常（确认同时存在「确认未发 · 补发」按钮）
    assert.ok(button("确认未发 · 补发"), "待核对异常行应提供「确认未发 · 补发」按钮");
    await act(async () => button("已发布 · 收口").click());
    assert.deepEqual(cancelledIds, ["job-real-review"]);
    assert.equal(document.querySelector('[aria-label="待核对异常"]'), null, "收口后待核对异常区消失");

    // 点击「今天」日期分组筛选
    const todayBtn = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="按日期分组筛选"] button')].find(b => (b.textContent ?? "").startsWith("今天"))!;
    await act(async () => todayBtn.click());
    assert.match(document.querySelector(".zf-timeline-pane")?.textContent ?? "", /语文拼音课件/);
    assert.doesNotMatch(document.querySelector(".zf-timeline-pane")?.textContent ?? "", /英语语法课件/);
    const allDayBtn = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="按日期分组筛选"] button')].find(b => (b.textContent ?? "").startsWith("全部"))!;
    await act(async () => allDayBtn.click());

    // 点击左上「示例账号B」联动筛选右上时间轴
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

test("无执行任务且无待核对异常时，左下宫格渲染固定空态占位", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, HTMLButtonElement: window.HTMLButtonElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const methods = ["getZhifaStatus", "getZhifaWorkspaceState", "saveZhifaWorkspaceState"] as const;
  const originals = Object.fromEntries(methods.map(name => [name, workbenchApi[name]]));
  workbenchApi.getZhifaStatus = async () => ({
    capabilities: { publisherControl: true, schedulerPlatforms: ["xiaohongshu"] },
    configured: { feishu: true, yixiaoer: true },
    scheduler: {
      running: true,
      activePlatforms: ["xiaohongshu"],
      nextCheck: null,
      scheduledCount: 0,
      scheduledTasks: [],
      activeJobs: [],
      reviewCount: 0,
      recentLogs: [],
      currentProgress: null,
      schedule: { periods: [] },
    },
    imports: [],
  } as unknown as Awaited<ReturnType<typeof workbenchApi.getZhifaStatus>>);
  workbenchApi.getZhifaWorkspaceState = async () => ({ revision: 0, state: null });
  workbenchApi.saveZhifaWorkspaceState = async (_project, revision, state) => ({ revision: revision + 1, state });
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(<ZhifaModule projectId="p1" onOpenSettings={() => undefined} />));
    const statusPanel = document.querySelector('[aria-label="实时进度与待核对异常"]');
    assert.ok(statusPanel, "左下宫格在空态时仍固定占位");
    assert.match(statusPanel.textContent ?? "", /当前无执行中任务，暂无待核对异常/);
  } finally {
    await act(async () => root.unmount());
    for (const name of methods) Object.assign(workbenchApi, { [name]: originals[name] });
  }
});

test("待核对异常点击「确认未发 · 补发」经确认后调用单条补发接口，取消不触发且不调用收口", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, HTMLButtonElement: window.HTMLButtonElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const methods = ["getZhifaStatus", "getZhifaWorkspaceState", "saveZhifaWorkspaceState", "publishZhifaRecord", "cancelZhifaScheduledJob"] as const;
  const originals = Object.fromEntries(methods.map(name => [name, workbenchApi[name]]));
  const publishCalls: Array<unknown[]> = [];
  const cancelCalls: Array<unknown[]> = [];
  const baseScheduler = {
    running: true,
    activePlatforms: ["xiaohongshu"],
    nextCheck: null,
    scheduledCount: 0,
    scheduledTasks: [],
    activeJobs: [
      { id: "job-review-1", recordId: "recRetry1", title: "待补发测试笔记", account: "小陈老师", platform: "xiaohongshu", phase: "review", message: "提交状态待核对" },
    ],
    reviewCount: 1,
    recentLogs: [],
    currentProgress: null,
    schedule: { periods: [{ startTime: "06:00", endTime: "23:52", intervalMinutes: 10 }] },
  };
  workbenchApi.getZhifaStatus = async () => ({
    capabilities: { publisherControl: true, schedulerPlatforms: ["xiaohongshu"] },
    configured: { feishu: true, yixiaoer: true },
    scheduler: baseScheduler,
    imports: [],
  } as unknown as Awaited<ReturnType<typeof workbenchApi.getZhifaStatus>>);
  workbenchApi.getZhifaWorkspaceState = async () => ({ revision: 0, state: null });
  workbenchApi.saveZhifaWorkspaceState = async (_project, revision, state) => ({ revision: revision + 1, state });
  workbenchApi.cancelZhifaScheduledJob = async (...args) => {
    cancelCalls.push(args);
    return {};
  };
  workbenchApi.publishZhifaRecord = async (...args) => {
    publishCalls.push(args);
    return {
      ...baseScheduler,
      activeJobs: [
        { id: "job-review-1", recordId: "recRetry1", title: "待补发测试笔记", account: "小陈老师", platform: "xiaohongshu", phase: "retry_queued", message: "已安排核对原发布任务" },
      ],
      reviewCount: 0,
      currentProgress: { stage: "checking", detail: "已安排核对 1 条原排期；已发布的同步飞书，确认未发布的按原账号补发。" },
    } as Awaited<ReturnType<typeof workbenchApi.publishZhifaRecord>>;
  };
  const root = createRoot(document.getElementById("root")!);
  const button = (name: string) => [...document.querySelectorAll("button")].find(btn => btn.textContent?.trim() === name);
  try {
    await act(async () => root.render(<ZhifaModule projectId="p1" onOpenSettings={() => undefined} />));
    assert.ok(button("确认未发 · 补发"));
    assert.ok(button("已发布 · 收口"));

    // 先点取消，不触发补发也不触发收口
    await act(async () => button("确认未发 · 补发")!.click());
    assert.ok(button("确认补发"), "应弹出确认弹窗");
    await act(async () => button("取消")!.click());
    assert.equal(publishCalls.length, 0);
    assert.equal(cancelCalls.length, 0);

    // 再次点击并确认补发，精确调用单条补发接口且异常区转入处理中
    await act(async () => button("确认未发 · 补发")!.click());
    await act(async () => button("确认补发")!.click());
    assert.deepEqual(publishCalls, [["p1", "recRetry1", undefined, "xiaohongshu"]]);
    assert.equal(cancelCalls.length, 0);
    assert.equal(document.querySelector('[aria-label="待核对异常"]'), null, "转入补发核对后应离开待核对异常区");
    assert.match(document.body.textContent ?? "", /已安排核对 1 条原排期/);
  } finally {
    await act(async () => root.unmount());
    for (const name of methods) Object.assign(workbenchApi, { [name]: originals[name] });
  }
});

test("待核对异常 >= 2 条时展示一键批量补发与批量收口按钮，并走二次确认", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, HTMLButtonElement: window.HTMLButtonElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const methods = ["getZhifaStatus", "getZhifaWorkspaceState", "saveZhifaWorkspaceState", "publishZhifaRecord", "cancelZhifaScheduledJob"] as const;
  const originals = Object.fromEntries(methods.map(name => [name, workbenchApi[name]]));
  const publishCalls: Array<unknown[]> = [];
  const cancelCalls: Array<unknown[]> = [];
  let activeJobs = [
    { id: "job-r1", recordId: "recR1", title: "异常笔记一", account: "小陈老师", platform: "xiaohongshu", phase: "review", message: "原回执待核对" },
    { id: "job-r2", recordId: "recR2", title: "异常笔记二", account: "小鱼老师", platform: "xiaohongshu", phase: "review", message: "原回执待核对" },
  ];
  const makeScheduler = () => ({
    running: true,
    activePlatforms: ["xiaohongshu"],
    nextCheck: null,
    scheduledCount: 0,
    scheduledTasks: [],
    activeJobs,
    reviewCount: activeJobs.filter(job => job.phase === "review").length,
    recentLogs: [],
    currentProgress: null,
    schedule: { periods: [{ startTime: "06:00", endTime: "23:52", intervalMinutes: 10 }] },
  });
  workbenchApi.getZhifaStatus = async () => ({
    capabilities: { publisherControl: true, schedulerPlatforms: ["xiaohongshu"] },
    configured: { feishu: true, yixiaoer: true },
    scheduler: makeScheduler(),
    imports: [],
  } as unknown as Awaited<ReturnType<typeof workbenchApi.getZhifaStatus>>);
  workbenchApi.getZhifaWorkspaceState = async () => ({ revision: 0, state: null });
  workbenchApi.saveZhifaWorkspaceState = async (_project, revision, state) => ({ revision: revision + 1, state });
  workbenchApi.publishZhifaRecord = async (...args) => {
    publishCalls.push(args);
    return {
      ...makeScheduler(),
      activeJobs: activeJobs.filter(job => job.recordId !== args[1]),
      currentProgress: { stage: "checking", detail: "已安排核对 1 条原排期" },
    } as Awaited<ReturnType<typeof workbenchApi.publishZhifaRecord>>;
  };
  workbenchApi.cancelZhifaScheduledJob = async (...args) => {
    cancelCalls.push(args);
    activeJobs = activeJobs.filter(job => job.id !== args[1]);
    return {};
  };
  const root = createRoot(document.getElementById("root")!);
  const button = (name: string) => [...document.querySelectorAll("button")].find(btn => btn.textContent?.trim() === name);
  try {
    await act(async () => root.render(<ZhifaModule projectId="p1" onOpenSettings={() => undefined} />));
    assert.ok(button("全部确认未发 · 补发"), "多条待核对异常应显示一键批量补发按钮");
    assert.ok(button("全部已发布 · 收口"), "多条待核对异常应显示一键批量收口按钮");

    // 点击批量补发并确认
    await act(async () => button("全部确认未发 · 补发")!.click());
    assert.ok(button("确认补发 (2)"));
    await act(async () => button("确认补发 (2)")!.click());
    assert.deepEqual(publishCalls, [
      ["p1", "recR1", undefined, "xiaohongshu"],
      ["p1", "recR2", undefined, "xiaohongshu"],
    ]);

    // 点击批量收口并确认
    await act(async () => button("全部已发布 · 收口")!.click());
    assert.ok(button("确认收口 (2)"));
    await act(async () => button("确认收口 (2)")!.click());
    assert.deepEqual(cancelCalls, [
      ["p1", "job-r1"],
      ["p1", "job-r2"],
    ]);
    assert.equal(document.querySelector('[aria-label="待核对异常"]'), null);
  } finally {
    await act(async () => root.unmount());
    for (const name of methods) Object.assign(workbenchApi, { [name]: originals[name] });
  }
});

test("排期账号在无具名账号时不再显示加载中，且仅对非 Review 活跃任务展示下次检查与触发方式", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, HTMLButtonElement: window.HTMLButtonElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const now = Date.now();
  const beijingDay = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
  const todayPublishTime = beijingDay(now + 15 * 60_000) === beijingDay(now) ? now + 15 * 60_000 : now;
  const methods = ["getZhifaStatus", "getZhifaWorkspaceState", "saveZhifaWorkspaceState"] as const;
  const originals = Object.fromEntries(methods.map(name => [name, workbenchApi[name]])) as Record<typeof methods[number], unknown>;
  workbenchApi.getZhifaStatus = async () => ({
    capabilities: { sourceScan: true, remoteAccounts: true, remoteRecords: true, import: true, publisherControl: true, musicValidation: true, schedulerPlatforms: ["xiaohongshu"] },
    configured: { feishu: true, yixiaoer: true },
    scheduler: {
      running: true,
      activePlatforms: ["xiaohongshu"],
      nextCheck: new Date(now + 10 * 60_000).toISOString(),
      scheduledCount: 1,
      scheduledTasks: [
        { recordId: "rec-no-acc", title: "无账号测试篇", account: "", platform: "xiaohongshu", publishTime: now - 30 * 60_000, remainingMs: 0, nextCheckAt: now + 5 * 60_000, triggerMode: "manual" },
      ],
      activeJobs: [
        { id: "j-follow", recordId: "rec-f", title: "跟进中篇", account: "小王老师", platform: "xiaohongshu", phase: "following", message: "等待回执", nextCheckAt: now + 2 * 60_000, triggerMode: "auto" },
        { id: "j-rev", recordId: "rec-r", title: "待核对篇", account: "小王老师", platform: "xiaohongshu", phase: "review", message: "需人工核对", nextCheckAt: now + 5 * 60_000, triggerMode: "manual" },
      ],
      reviewCount: 1,
      schedule: {},
      recentLogs: [],
      currentProgress: null,
    },
    imports: [],
  } as unknown as Awaited<ReturnType<typeof workbenchApi.getZhifaStatus>>);
  workbenchApi.getZhifaWorkspaceState = async () => ({ revision: 0, state: null });
  workbenchApi.saveZhifaWorkspaceState = async (_project, revision, state) => ({ revision: revision + 1, state });
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(<ZhifaModule projectId="p1" onOpenSettings={() => undefined} />));
    const cards = [...document.querySelectorAll(".feedback-dashboard__stat")];
    const accountCard = cards.find(card => card.textContent?.includes("排期账号"))!;
    assert.ok(accountCard);
    assert.doesNotMatch(accountCard.textContent ?? "", /加载中/, "已返回排期列表时绝不能滞留加载中");
    assert.match(accountCard.textContent ?? "", /未识别账号/);

    const timelineText = document.querySelector(".zf-timeline-pane")?.textContent ?? "";
    assert.match(timelineText, /手动补发/);
    assert.match(timelineText, /下次检查/);

    const activeText = document.querySelector('[aria-label="当前处理进度"]')?.textContent ?? "";
    assert.match(activeText, /自动排期/);
    assert.match(activeText, /下次检查/);

    const reviewText = document.querySelector('[aria-label="待核对异常"]')?.textContent ?? "";
    assert.doesNotMatch(reviewText, /下次检查/, "待核对异常行不得展示下次检查时间");
  } finally {
    await act(async () => root.unmount());
    for (const name of methods) Object.assign(workbenchApi, { [name]: originals[name] });
  }
});

test("批量补发若后端返回仍停留在 review 态，前端必须报错而不得假报已安排成功", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, HTMLButtonElement: window.HTMLButtonElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const methods = ["getZhifaStatus", "getZhifaWorkspaceState", "saveZhifaWorkspaceState", "publishZhifaRecord"] as const;
  const originals = Object.fromEntries(methods.map(name => [name, workbenchApi[name]])) as Record<typeof methods[number], unknown>;
  const activeJobs = [
    { id: "job-f1", recordId: "recF1", title: "冻结笔记一", account: "小茜老师", platform: "xiaohongshu", phase: "review", message: "蚁小二账号已冻结" },
    { id: "job-f2", recordId: "recF2", title: "冻结笔记二", account: "小鱼老师", platform: "xiaohongshu", phase: "review", message: "蚁小二账号已冻结" },
  ];
  const makeScheduler = () => ({
    running: true,
    activePlatforms: ["xiaohongshu"],
    nextCheck: null,
    scheduledCount: 0,
    scheduledTasks: [],
    activeJobs,
    reviewCount: 2,
    recentLogs: [],
    currentProgress: { stage: "review", detail: "蚁小二账号已冻结" },
    schedule: {},
  });
  workbenchApi.getZhifaStatus = async () => ({
    capabilities: { publisherControl: true, schedulerPlatforms: ["xiaohongshu"] },
    configured: { feishu: true, yixiaoer: true },
    scheduler: makeScheduler(),
    imports: [],
  } as unknown as Awaited<ReturnType<typeof workbenchApi.getZhifaStatus>>);
  workbenchApi.getZhifaWorkspaceState = async () => ({ revision: 0, state: null });
  workbenchApi.saveZhifaWorkspaceState = async (_project, revision, state) => ({ revision: revision + 1, state });
  workbenchApi.publishZhifaRecord = async () => makeScheduler() as Awaited<ReturnType<typeof workbenchApi.publishZhifaRecord>>;
  const root = createRoot(document.getElementById("root")!);
  const button = (name: string) => [...document.querySelectorAll("button")].find(btn => btn.textContent?.trim() === name);
  try {
    await act(async () => root.render(<ZhifaModule projectId="p1" onOpenSettings={() => undefined} />));
    await act(async () => button("全部确认未发 · 补发")!.click());
    await act(async () => button("确认补发 (2)")!.click());
    const alertText = document.querySelector('[role="alert"]')?.textContent ?? "";
    assert.match(alertText, /批量核对补发失败/);
    assert.doesNotMatch(document.body.textContent ?? "", /已批量安排 2 条/);
  } finally {
    await act(async () => root.unmount());
    for (const name of methods) Object.assign(workbenchApi, { [name]: originals[name] });
  }
});
