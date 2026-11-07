import { useId, useState } from "react";
import { PublishingFailureNotice } from '../PublishingFailureNotice.js';
import { PublishingWorkspacePanel } from '../PublishingWorkspacePanel.js';
import type { PlanEntry } from "@core/zhifa-planning.js";
import { useZhifaWorkspaceState } from "../zhifa/zhifa-workspace-types.js";
import { useZhifaRemoteWorkspace } from "../zhifa/ZhifaRemoteWorkspace.js";
import type { PublishingConversationProps } from '../PublishingConversation.js';

type Overview = "status" | "task" | "schedule" | "window";
const scheduleDetails = [
  { key: "upcoming", label: "即将发布" },
  { key: "activity", label: "最近动态" },
] as const;
function windowMinutes(windows: { start: string; end: string }[], interval: number): number[] {
  const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
  if (!Number.isFinite(interval) || interval < 5 || interval > 480) throw new Error("请选择有效发布间隔");
  const slots = [...new Set(windows.flatMap((window) => {
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(window.start) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(window.end) || minutes(window.start) >= minutes(window.end)) throw new Error("时间窗口须在同一天内，且开始早于结束");
    const output: number[] = [];
    for (let time = minutes(window.start); time < minutes(window.end); time += interval) output.push(time);
    return output;
  }))].sort((a, b) => a - b);
  if (!slots.length) throw new Error("请至少设置一个时间窗口");
  return slots;
}
export function groupZhifaEntries(entries: PlanEntry[]) {
  const groups = new Map<string, PlanEntry[]>();
  for (const entry of [...entries].sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt))) {
    const key = `${entry.scheduledAt.slice(0, 10)} · ${entry.account.platform === "xiaohongshu" ? "小红书" : "抖音"} · ${entry.account.label}`;
    groups.set(key, [...groups.get(key) ?? [], entry]);
  }
  return [...groups];
}
/** 原界面的时间窗口分配：跨主题轮流取材，手动修改项由调用方保留。最终仍走服务端校验。 */
export function zhifaTimeSlots(count: number, windows: { start: string; end: string }[], interval: number, date: string): string[] {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(interval) || interval < 5 || interval > 480) throw new Error("请选择起始日期与有效发布间隔");
  const slots = windowMinutes(windows, interval);
  const start = new Date(`${date}T00:00:00+08:00`).getTime();
  if (!Number.isFinite(start) || new Date(start + 8 * 3600_000).toISOString().slice(0, 10) !== date) throw new Error("起始日期无效");
  return Array.from({ length: count }, (_, index) => {
    const day = new Date(start + Math.floor(index / slots.length) * 86400_000 + 8 * 3600_000).toISOString().slice(0, 10);
    const time = slots[index % slots.length]!;
    return `${day}T${String(Math.floor(time / 60)).padStart(2, "0")}:${String(time % 60).padStart(2, "0")}`;
  });
}

export function ZhifaModule(props: { projectId: string | null; onOpenSettings: () => void; onOpenLegacySettings?: () => void; conversation?: PublishingConversationProps }) {
  const workspace = useZhifaWorkspaceState(props.projectId);
  const [tasksProject, setTasksProject] = useState<string | null>(null);
  const [overview, setOverview] = useState<Overview>("schedule");
  const [scheduleDetail, setScheduleDetail] = useState<(typeof scheduleDetails)[number]["key"]>("upcoming");
  const detailId = useId();
  const openScheduleSettings = props.onOpenLegacySettings || props.onOpenSettings;
  const remote = useZhifaRemoteWorkspace({ projectId: props.projectId, tab: "overview", workspace, onOpenSettings: openScheduleSettings, onSelectRemote: () => undefined });
  const rows: { key: Overview; label: string; value: string }[] = [
    { key: "status", label: "运行概况", value: remote.status ? remote.status.scheduler.running ? "运行中" : "已停止" : "尚未读取" },
    { key: "task", label: "当前任务", value: remote.stageLabel },
    { key: "schedule", label: "排期与动态", value: remote.status ? `${remote.status.scheduler.scheduledCount} 条待发布` : "—" },
    { key: "window", label: "扫描窗口", value: "查看设置" },
  ];
  const paired = overview === "schedule";
  const details = paired ? scheduleDetails : rows.filter(row => row.key === overview);
  return <section className="zhifa-module zhifa-module--single" aria-label="发布排期">
    <div className="zf-content">
      <div className="zf-shell">
        <aside className="zf-workspace-main" aria-labelledby="zf-overview-title">
          <header className="zf-page-head"><h3 id="zf-overview-title">运行总览</h3></header>
          <div className="zf-workspace-scroll">
            {remote.controls}
            <div className="zf-nav-list">{rows.map(row =>
              <button type="button" key={row.key} className={overview === row.key ? "selected" : ""} aria-pressed={overview === row.key} onClick={() => setOverview(row.key)}><span>{row.label}</span><span title={row.value}>{row.value}</span></button>)}</div>
          </div>
        </aside>
        <section className="zf-workspace-preview" aria-label="发布预览">
          <header className="zf-page-head"><h2>发布排期</h2><div className="zf-page-actions"><button type="button" onClick={props.onOpenSettings}>发布账号设置</button><button type="button" onClick={openScheduleSettings}>发布设置</button></div></header>
          <div className="zf-overview-scroll" tabIndex={paired ? undefined : 0}>
            {remote.feedback}
            <PublishingFailureNotice projectId={props.projectId} onOpenTasks={() => setTasksProject(props.projectId)} />
            {props.projectId && tasksProject === props.projectId && <section aria-label="比特发布任务"><button type="button" onClick={() => setTasksProject(null)}>收起发布任务</button><PublishingWorkspacePanel projectId={props.projectId} onOpenSettings={props.onOpenSettings} conversation={props.conversation} initialSection="tasks" /></section>}
            {workspace.error && <p className="zf-feedback zf-error" role="alert">{workspace.error}<button type="button" onClick={workspace.retry}>重试保存</button></p>}
            {!props.projectId && <p className="zf-feedback">请先选择工作台项目。</p>}
            {paired && <div className="zf-seg zf-overview-switch" role="group" aria-label="排期与动态视图">
              {scheduleDetails.map(({ key, label }) => <button key={key} type="button" aria-pressed={scheduleDetail === key}
                aria-controls={`${detailId}-${key}`} onClick={() => setScheduleDetail(key)}>{label}</button>)}
            </div>}
            <div className={paired ? "zf-overview-pair" : undefined}>
              {details.map(({ key, label }) => {
                const panelId = `${detailId}-${key}`;
                const titleId = `${panelId}-title`;
                return <section className="zf-overview-details" key={key} id={panelId}
                  data-current={paired ? key === scheduleDetail : undefined} aria-labelledby={titleId}>
                  <h3 id={titleId}>{label}</h3>
                  <div className="zf-overview-body" tabIndex={paired ? 0 : undefined}>
                    {remote.overviewPreview(key)}
                  </div>
                </section>;
              })}
            </div>
          </div>
        </section>
      </div>
    </div>
  </section>;
}
