import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import type { ZhifaSettings } from "@core/integration-settings-types.js";
import { ZhifaSettings as Settings } from "../ZhifaSettings.js";
import { useZhifaRemoteWorkspace } from "./ZhifaRemoteWorkspace.js";
import { useZhifaWorkspaceState } from "./zhifa-workspace-types.js";

test("Tauri 发布开关、驻留页刷新、空时段与过期表单走同一设置合同", async () => {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  const project = "publishing";
  const schedule: ZhifaSettings["schedule"] = { isMasterPublisher: false, periods: [] };
  let revision = 0, readFailed = false, stopFailed = false;
  const mutations: unknown[] = [];
  const scheduler = () => ({ running: schedule.isMasterPublisher, schedule, scheduleRevision: String(revision), activePlatforms: [], nextCheck: null, scheduledCount: 0, recentLogs: [], currentProgress: null });
  const originalFetch = globalThis.fetch;
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: { invoke: async (command: string, args: { project: string; action: Record<string, unknown> }) => {
    assert.equal(args.project, project);
    if (command === "workbench_feishu_settings" || args.action.type === "read") return {};
    if (readFailed) throw new Error("发布主机配置不可读");
    const { action } = args;
    if (action.type !== "readSchedule") {
      mutations.push(action);
      if (action.expectedRevision !== String(revision)) throw new Error("排期配置已经变化，请重新读取");
      if (action.type === "setPublishingHost") schedule.isMasterPublisher = action.enabled === true;
      else { assert.equal(action.type, "saveSchedulePeriods"); schedule.periods = action.periods as ZhifaSettings["schedule"]["periods"]; }
      revision++;
    }
    return { schedule: structuredClone(schedule), revision: String(revision) };
  } } });
  globalThis.fetch = async (path, options) => {
    const url = String(path);
    if (url.includes("/zhifa/workspace-state?")) return Response.json({ revision: 0, state: null });
    if (url.includes("/zhifa/status?")) return readFailed ? Response.json({ error: "定时服务状态不可读" }, { status: 400 }) : Response.json({ capabilities: { publisherControl: true, schedulerPlatforms: ["xiaohongshu", "douyin"] }, configured: { feishu: false, yixiaoer: false }, scheduler: scheduler(), imports: [] });
    if (url.endsWith("/scheduler/start") || url.endsWith("/scheduler/stop")) {
      const body = JSON.parse(String(options?.body));
      mutations.push(body);
      assert.equal(body.expectedRevision, String(revision));
      if (url.endsWith("/scheduler/stop") && stopFailed) return Response.json({ error: "停止结果待核对" }, { status: 400 });
      schedule.isMasterPublisher = url.endsWith("/scheduler/start");
      revision++;
      return Response.json(scheduler());
    }
    throw new Error(`测试未覆盖的调用 ${url}`);
  };
  function Harness({ page }: { page: "publish" | "settings" }) {
    const workspace = useZhifaWorkspaceState(project);
    const remote = useZhifaRemoteWorkspace({ projectId: project, tab: "overview", workspace, active: page === "publish", onOpenSettings() {}, onSelectRemote() {} });
    return <><div hidden={page !== "publish"}>{remote.controls}{remote.feedback}</div>{page === "settings" && <Settings projectId={project} />}</>;
  }
  const root = createRoot(document.getElementById("root")!);
  const open = (page: "publish" | "settings") => act(async () => root.render(<Harness page={page} />));
  const button = (label: string) => {
    const control = [...document.querySelectorAll("button")].find(node => node.textContent === label);
    assert.ok(control, label);
    return control as HTMLButtonElement;
  };
  const click = (label: string) => act(async () => button(label).click());
  const hostSwitch = () => document.querySelector('[role="switch"][aria-label="此设备作为发布主机"]') as HTMLInputElement | null;

  try {
    await open("publish");
    assert.equal(button("开启发布").disabled, false);
    assert.equal(button("立即补发").disabled, true);
    await click("开启发布");
    assert.match(document.querySelector('[role="dialog"]')!.textContent!, /已审批且到期的小红书、抖音任务/);
    assert.equal(mutations.length, 0);
    await click("启动服务");
    assert.deepEqual(mutations[0], { projectId: project, platforms: ["xiaohongshu", "douyin"], expectedRevision: "0" });
    assert.equal(button("暂停发布").disabled, false);

    await open("settings");
    await click("定时任务");
    assert.equal(hostSwitch()?.checked, true);
    assert.match(document.body.textContent!, /尚未设置发布时段/);
    assert.equal(button("添加时间段").disabled, false);
    await click("保存更改");
    assert.deepEqual(mutations[1], { type: "saveSchedulePeriods", periods: [], expectedRevision: "1" });
    assert.equal(schedule.isMasterPublisher, true);

    const control = hostSwitch()!;
    await act(async () => { control.checked = false; control.dispatchEvent(new window.Event("click", { bubbles: true })); });
    assert.equal(mutations.length, 2);
    await click("停止服务");
    assert.deepEqual(mutations[2], { type: "setPublishingHost", enabled: false, expectedRevision: "2" });
    await open("publish");
    assert.equal(button("开启发布").disabled, false);
    assert.equal(button("暂停发布").disabled, true);

    await click("开启发布"); await click("启动服务");
    stopFailed = true;
    await click("暂停发布"); await click("停止服务");
    assert.match(document.body.textContent!, /停止结果待核对/);
    assert.doesNotMatch(document.querySelector(".zf-toolbar-status")!.textContent!, /已暂停/);
    assert.equal(button("开启发布").disabled, true);

    stopFailed = false;
    await click("刷新"); await click("暂停发布"); await click("停止服务");
    await open("settings"); await click("定时任务");
    assert.equal(hostSwitch()?.checked, false);
    schedule.isMasterPublisher = true;
    revision++;
    await click("保存更改");
    assert.match(document.body.textContent!, /排期配置已经变化/);
    assert.equal(hostSwitch(), null);
    assert.equal(schedule.isMasterPublisher, true);
    await click("重新读取");
    assert.equal(hostSwitch()?.checked, true);

    readFailed = true;
    await open("publish");
    assert.match(document.body.textContent!, /定时服务状态不可读/);
    assert.doesNotMatch(document.querySelector(".zf-toolbar-status")!.textContent!, /已暂停/);
    await open("settings");
    await click("定时任务");
    assert.match(document.body.textContent!, /发布主机配置不可读/);
    assert.equal(hostSwitch(), null);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
  }
});
