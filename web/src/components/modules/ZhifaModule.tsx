import { useState } from "react";
import type { PlanEntry } from "@core/zhifa-planning.js";
import { useZhifaWorkspaceState } from "../zhifa/zhifa-workspace-types.js";
import { useZhifaRemoteWorkspace } from "../zhifa/ZhifaRemoteWorkspace.js";
import { PublishingWorkspacePanel } from '../PublishingWorkspacePanel.js';
import type { PublishingConversationProps } from '../PublishingConversation.js';

type Tab = "overview" | "publish" | "import";
const pageCopy: Record<Tab, { label: string; icon: string; title: string; description: string }> = {
  overview: { label: "总览", icon: "overview", title: "发布排期", description: "右侧根据所选分类显示服务状态、任务和运行日志。" },
  publish: { label: "发布", icon: "publish", title: "账号待发布记录", description: "选择左侧账号，右侧查看发布记录。" },
  import: { label: "导入", icon: "import", title: "素材导入", description: "选择素材来源，右侧查看扫描统计、笔记预览和导入结果。" },
};
const navIcons: Record<string, string> = {
  overview: "M3 11 12 3l9 8v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1v-9Z",
  publish: "m21 3-9 18-2.5-7.5L3 11l18-8ZM21 3 9.5 13.5",
  import: "M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"
};
type Overview = "status" | "task" | "upcoming" | "window" | "activity";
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
  const [view, setView] = useState<'publishing' | 'materials'>('publishing');
  return <div className="publishing-shell"><div className="publishing-shell__switch" role="group" aria-label="发布工作区"><button type="button" aria-pressed={view === 'publishing'} onClick={() => setView('publishing')}>发布管理</button><button type="button" aria-pressed={view === 'materials'} onClick={() => setView('materials')}>素材与历史记录</button></div><div className="publishing-shell__content"><div hidden={view !== 'publishing'} style={{ height: '100%', display: view === 'publishing' ? undefined : 'none' }}><PublishingWorkspacePanel {...props} /></div>{view === 'materials' && <LegacyZhifaModule {...props} onOpenSettings={props.onOpenLegacySettings || props.onOpenSettings} />}</div></div>;
}
export function LegacyZhifaModule({ projectId, onOpenSettings }: { projectId: string | null; onOpenSettings: () => void }) {
  const workspace = useZhifaWorkspaceState(projectId);
  const [tab, setTab] = useState<Tab>("overview");
  const [overview, setOverview] = useState<Overview>("status");
  const remote = useZhifaRemoteWorkspace({ projectId, tab, workspace, onOpenSettings, onSelectRemote: () => undefined });
  const rows: { key: Overview; label: string; value: string }[] = [
    { key: "status", label: "运行概况", value: remote.status ? remote.status.scheduler.running ? "运行中" : "已停止" : "尚未读取" },
    { key: "task", label: "当前任务", value: remote.status?.scheduler.currentProgress?.stage || "—" },
    { key: "upcoming", label: "即将发布", value: remote.status ? `${remote.status.scheduler.scheduledCount} 条` : "—" },
    { key: "window", label: "扫描窗口", value: "查看设置" },
    { key: "activity", label: "最近动态", value: remote.status?.scheduler.recentLogs.at(-1)?.time || "—" },
  ];
  return <section className="zhifa-module" aria-label="发布排期">
    <aside className="zf-primary-rail" aria-label="发布排期导航">
      <nav aria-label="发布排期页面">{(["overview", "publish", "import"] as const).map(value =>
        <button type="button" key={value} className={`zf-primary-nav-btn${tab === value ? " active" : ""}`} aria-current={tab === value ? "page" : undefined} onClick={() => setTab(value)}>
          <span className="zf-primary-nav-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={navIcons[pageCopy[value].icon]} /></svg></span>
          <span className="zf-primary-nav-label">{pageCopy[value].label}</span>
        </button>)}</nav>
      <button type="button" onClick={onOpenSettings}>发布设置</button>
    </aside>
    <div className="zf-content">
      {remote.feedback}
      {workspace.error && <p className="zf-feedback zf-error" role="alert">{workspace.error}<button type="button" onClick={workspace.retry}>重试保存</button></p>}
      {!projectId && <p className="zf-feedback">请先选择工作台项目。</p>}
      <div className={`zf-shell${tab === "import" ? " zf-shell--lean-import" : ""}`}>
        <main className="zf-workspace-main"><div className="zf-workspace-scroll">
          {tab === "overview" && <section className="zf-card"><h3>运行总览</h3>{remote.controls}<div className="zf-nav-list">{rows.map(row =>
            <button type="button" key={row.key} className={overview === row.key ? "selected" : ""} aria-pressed={overview === row.key} onClick={() => setOverview(row.key)}><span>{row.label}</span><span>{row.value}</span></button>)}</div></section>}
          {tab === "publish" && remote.recordsMain}
          {tab === "import" && <>{remote.sourceControls}{remote.scanTable}</>}
        </div></main>
        <aside className="zf-workspace-preview" aria-label="发布预览">
          {tab === "overview" && <section className="zf-overview-details"><h3>{rows.find(row => row.key === overview)?.label}</h3>{remote.overviewPreview(overview)}</section>}
          {tab === "publish" && (remote.recordsPreview || <p className="zf-empty">选择左侧账号，查看发布记录。</p>)}
          {tab === "import" && <>{remote.notePreview || <p className="zf-empty">选择左侧素材，查看图片和文案。</p>}{remote.importReport}</>}
        </aside>
      </div>
    </div>
  </section>;
}
