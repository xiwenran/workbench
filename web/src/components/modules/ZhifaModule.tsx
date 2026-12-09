import { useId, useState } from "react";
import type { PlanEntry } from "@core/zhifa-planning.js";
import { useZhifaWorkspaceState } from "../zhifa/zhifa-workspace-types.js";
import { useZhifaRemoteWorkspace } from "../zhifa/ZhifaRemoteWorkspace.js";
import type { PublishingConversationProps } from '../PublishingConversation.js';

const scheduleDetails = [
  { key: "upcoming", label: "待发布笔记" },
  { key: "activity", label: "最近发布记录" },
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
  const [scheduleDetail, setScheduleDetail] = useState<(typeof scheduleDetails)[number]["key"]>("upcoming");
  const detailId = useId();
  const openScheduleSettings = props.onOpenLegacySettings || props.onOpenSettings;
  const remote = useZhifaRemoteWorkspace({ projectId: props.projectId, tab: "overview", workspace, onOpenSettings: openScheduleSettings, onSelectRemote: () => undefined, active: props.conversation?.active });
  const upcomingCount = remote.status?.scheduler.scheduledCount;

  return <section className="zhifa-module zhifa-module--single zhifa-module--unified" aria-label="发布排期">
    <div className="zf-content">
      <div className="zf-single-shell" aria-label="发布预览">
        {remote.renderSingleBar(props.onOpenSettings)}
        <div className="zf-overview-scroll">
          {remote.activeTaskBanner}
          {remote.feedback}
          {workspace.error && <p className="zf-feedback zf-error" role="alert">{workspace.error}<button type="button" onClick={workspace.retry}>重试保存</button></p>}
          {!props.projectId && <p className="zf-feedback">请先选择一个工作台项目。</p>}
          <div className="zf-seg zf-overview-switch" role="group" aria-label="排期与记录视图">
            {scheduleDetails.map(({ key, label }) => <button key={key} type="button" aria-pressed={scheduleDetail === key}
              aria-controls={`${detailId}-${key}`} onClick={() => setScheduleDetail(key)}>
              {label}{key === "upcoming" && typeof upcomingCount === "number" ? `（${upcomingCount}）` : ""}
            </button>)}
          </div>
          <div className="zf-overview-pair">
            {scheduleDetails.map(({ key, label }) => {
              const panelId = `${detailId}-${key}`;
              const titleId = `${panelId}-title`;
              return <section className="zf-overview-details" key={key} id={panelId}
                data-current={key === scheduleDetail} aria-labelledby={titleId}>
                <div className="zf-card-head">
                  <h3 id={titleId}>{label}</h3>
                  {key === "upcoming" && typeof upcomingCount === "number" && <span className="zf-card-badge">{upcomingCount} 条</span>}
                </div>
                <div className="zf-overview-body" tabIndex={0}>
                  {remote.overviewPreview(key)}
                </div>
              </section>;
            })}
          </div>
        </div>
      </div>
    </div>
  </section>;
}
