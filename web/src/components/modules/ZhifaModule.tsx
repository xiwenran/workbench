import { useEffect, useRef, useState } from "react";
import type { SetStateAction } from "react";
import type { DraftImage, LocalDraft } from "@core/zhifa-preparation.js";
import type { LocalPlan, PlanEntry, PlanPreview } from "@core/zhifa-planning.js";
import { getWorkbenchApi, type ProjectArtifactEntry } from "../../lib/workbench-api.js";
import { projectContentApi, type ProjectContentItem } from "../../lib/project-content-api.js";
import { toFileUrl } from "../../lib/helpers.js";
import { WorkbenchSelect } from "../WorkbenchSelect.js";
import { WorkbenchFileField } from "../WorkbenchFileField.js";
import { useZhifaWorkspaceState, type ZhifaWorkspaceState } from "../zhifa/zhifa-workspace-types.js";
import { useZhifaRemoteWorkspace } from "../zhifa/ZhifaRemoteWorkspace.js";
import { PublishingWorkspacePanel } from '../PublishingWorkspacePanel.js';
import type { PublishingConversationProps } from '../PublishingConversation.js';

type Tab = "overview" | "publish" | "import";
const pageCopy: Record<Tab, { label: string; icon: string; title: string; description: string }> = {
  overview: { label: "总览", icon: "overview", title: "发布排期", description: "右侧根据所选分类显示服务状态、任务和运行日志。" },
  publish: { label: "发布", icon: "publish", title: "账号待发布记录", description: "选择中栏账号或本地计划，右侧查看对应详情。" },
  import: { label: "导入", icon: "import", title: "素材导入", description: "选择素材来源，右侧查看扫描统计、笔记预览和导入结果。" },
};
const navIcons: Record<string, string> = {
  overview: "M3 11 12 3l9 8v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1v-9Z",
  publish: "m21 3-9 18-2.5-7.5L3 11l18-8ZM21 3 9.5 13.5",
  import: "M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"
};
type Overview = "status" | "task" | "upcoming" | "window" | "activity";
type Account = PlanEntry["account"];
type Assignment = { xhs: string; dy: string; time: string; manual: boolean };
type Material = { id: string; title: string; topic: string; imagePaths: string[] };
type Editor = { artifactId: string; draftId: string; images: DraftImage[]; coverIndex: number; title: string; body: string };
const LOCAL_ONLY = "本地计划尚未导入飞书，请先在导入页整理素材并确认导入";
const presets = [{ label: "6–8点", start: "06:00", end: "08:00" }, { label: "10–12点", start: "10:00", end: "12:00" }, { label: "13–14:30", start: "13:00", end: "14:30" }, { label: "18–20点", start: "18:00", end: "20:00" }, { label: "21–22点", start: "21:00", end: "22:00" }];
const blankAssignment = (): Assignment => ({ xhs: "", dy: "", time: "", manual: false });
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
function material(entry: ProjectArtifactEntry): Material | null {
  if (entry.kind === "visual") return entry.imagePaths.length ? { id: entry.id, title: entry.skillName, topic: entry.skillName, imagePaths: entry.imagePaths } : null;
  return entry.isImage ? { id: entry.id, title: entry.fileName, topic: entry.toolDir, imagePaths: [entry.path] } : null;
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
function LegacyZhifaModule({ projectId, onOpenSettings }: { projectId: string | null; onOpenSettings: () => void }) {
  const api = getWorkbenchApi();
  const workspace = useZhifaWorkspaceState(projectId);
  function field<K extends keyof ZhifaWorkspaceState>(key: K) {
    return (next: SetStateAction<ZhifaWorkspaceState[K]>) => workspace.update((current) => ({ ...current, [key]: typeof next === "function" ? (next as (value: ZhifaWorkspaceState[K]) => ZhifaWorkspaceState[K])(current[key]) : next }));
  }
  const [tab, setTab] = useState<Tab>("overview");
  const [overview, setOverview] = useState<Overview>("status");
  const [materials, setMaterials] = useState<Material[]>([]);
  const [drafts, setDrafts] = useState<LocalDraft[]>([]);
  const [plans, setPlans] = useState<LocalPlan[]>([]);
  const [texts, setTexts] = useState<ProjectContentItem[]>([]);
  const topic = workspace.state.activeTopic, setTopic = field("activeTopic");
  const [editor, setEditor] = useState<Editor>();
  const [imageIndex, setImageIndex] = useState(0);
  const assignments = workspace.state.assignments, setAssignments = field("assignments");
  const accounts = workspace.state.accounts, setAccounts = field("accounts");
  const [newAccount, setNewAccount] = useState("");
  const [newStore, setNewStore] = useState("");
  const [newPlatform, setNewPlatform] = useState<Account["platform"]>("xiaohongshu");
  const windows = workspace.state.windows, setWindows = field("windows");
  const interval = workspace.state.intervalMin, setIntervalMinutes = field("intervalMin");
  const startDate = workspace.state.startDate, setStartDate = field("startDate");
  const [entries, setEntries] = useState<PlanEntry[]>([]);
  const [preview, setPreview] = useState<PlanPreview>();
  const [planId, setPlanId] = useState("");
  const [search, setSearch] = useState("");
  const [selectedGroup, setSelectedGroup] = useState("");
  const [localBusy, setBusy] = useState(false);
  const busy = localBusy || Boolean(projectId && !workspace.ready);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [localReady, setLocalReady] = useState(false);
  const generation = useRef(0);
  const editorRequest = useRef(0);
  const remote = useZhifaRemoteWorkspace({ projectId, tab, workspace, onOpenSettings, onSelectRemote: () => setEditor(undefined) });
  const topics = [...new Set(materials.map((item) => item.topic))];
  const activeTopic = topics.includes(topic) ? topic : topics[0] ?? "";
  const visible = materials.filter((item) => item.topic === activeTopic);
  const latest = new Map<string, LocalDraft>();
  for (const draft of drafts) if (!latest.has(draft.artifactId)) latest.set(draft.artifactId, draft);
  const xhsAccounts = accounts.filter((account) => account.platform === "xiaohongshu");
  const dyAccounts = accounts.filter((account) => account.platform === "douyin");
  const filteredEntries = entries.filter((entry) => `${drafts.find((draft) => draft.id === entry.draftId)?.title ?? ""} ${entry.account.label}`.toLowerCase().includes(search.toLowerCase()));
  const groups = groupZhifaEntries(filteredEntries);
  const activeGroup = groups.find(([key]) => key === selectedGroup);
  let capacity = "请完善时间窗口";
  try { capacity = `每天 ${windowMinutes(windows, interval).length} 个素材时点，超出顺延至次日`; } catch { /* 编辑未完成的时间窗口有明确可见提示，分配时返回具体错误。 */ }

  async function load(id: string, version: number) {
    const [artifacts, savedDrafts, savedPlans, contents] = await Promise.all([api.listProjectArtifacts(id), api.listLocalDrafts(id, ""), api.listLocalPlans(id), projectContentApi.list(id)]);
    if (generation.current !== version) return;
    setMaterials(artifacts.map(material).filter((item): item is Material => Boolean(item)));
    setDrafts(savedDrafts); setPlans(savedPlans); setTexts(contents.filter((item) => item.kind === "text")); setLocalReady(true);
  }
  useEffect(() => {
    const version = ++generation.current;
    ++editorRequest.current;
    setMaterials([]); setDrafts([]); setPlans([]); setTexts([]); setEditor(undefined); setEntries([]); setPreview(undefined); setPlanId(""); setSelectedGroup(""); setError(""); setNotice(""); setLocalReady(false); setBusy(Boolean(projectId));
    if (projectId) void load(projectId, version).catch((cause) => { if (generation.current === version) setError(cause instanceof Error ? cause.message : String(cause)); }).finally(() => { if (generation.current === version) setBusy(false); });
    return () => { ++generation.current; ++editorRequest.current; };
  }, [projectId]);
  async function act(action: () => Promise<void>) {
    const version = generation.current;
    setBusy(true); setError(""); setNotice("");
    try { await action(); } catch (cause) { if (generation.current === version) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (generation.current === version) setBusy(false); }
  }
  async function openMaterial(item: Material, draftId?: string) {
    if (!projectId) return;
    remote.clearSelected();
    const request = ++editorRequest.current;
    const version = generation.current;
    await act(async () => {
      const draft = draftId ?? latest.get(item.id)?.id;
      const value = draft ? await api.readLocalDraft(projectId, draft) : await api.previewLocalDraft(projectId, { artifactId: item.id });
      if (request !== editorRequest.current || version !== generation.current) return;
      setEditor({ artifactId: item.id, draftId: draft ?? "", images: value.images, coverIndex: value.coverIndex, title: value.title, body: "body" in value ? value.body : "" }); setImageIndex(0);
    });
  }
  function changeEditor(patch: Partial<Editor>) { setEditor((value) => value ? { ...value, ...patch, draftId: "" } : value); }
  function moveImage(index: number, direction: number) {
    if (!editor) return;
    const target = index + direction;
    if (target < 0 || target >= editor.images.length) return;
    const images = [...editor.images];
    [images[index], images[target]] = [images[target]!, images[index]!];
    changeEditor({ images, coverIndex: editor.coverIndex === index ? target : editor.coverIndex === target ? index : editor.coverIndex }); setImageIndex(target);
  }
  function setAssignment(id: string, patch: Partial<Assignment>) { setAssignments((old) => ({ ...old, [id]: { ...old[id] ?? blankAssignment(), ...patch, manual: true } })); }
  function invalidatePlan() { setPreview(undefined); setPlanId(""); setSelectedGroup(""); }
  function autoAssign() {
    setError(""); setNotice("");
    try {
      if (!accounts.length) throw new Error("请先添加本地目标账号及店铺分组");
      const allMaterials = [...materials, ...remote.notes.map((note) => ({ id: note.noteKey, title: note.folderName, topic: `${note.sourceId}:${note.topic}`, imagePaths: [] }))];
      const allTopics = [...new Set(allMaterials.map((item) => item.topic))];
      const grouped = allTopics.map((name) => allMaterials.filter((item) => item.topic === name));
      const ordered = Array.from({ length: Math.max(0, ...grouped.map((group) => group.length)) }, (_, index) => grouped.map((group) => group[index]).filter((item): item is Material => Boolean(item))).flat();
      const times = zhifaTimeSlots(ordered.length, windows, interval, startDate);
      setAssignments((old) => ({ ...old, ...Object.fromEntries(ordered.map((item, index) => [item.id, old[item.id]?.manual ? old[item.id]! : { xhs: xhsAccounts.length ? xhsAccounts[index % xhsAccounts.length]!.label : "", dy: dyAccounts.length ? dyAccounts[index % dyAccounts.length]!.label : "", time: times[index]!, manual: false }])) }));
      setNotice("已分配本地账号和时间，手动修改项保持。保存素材草稿后可校验本地计划。");
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }
  async function buildPlan() {
    if (!projectId) return;
    await act(async () => {
      const version = generation.current;
      const next: PlanEntry[] = [];
      for (const item of materials) {
        const assignment = assignments[item.id];
        if (!assignment?.xhs && !assignment?.dy) continue;
        const draft = latest.get(item.id);
        if (!draft) throw new Error(`请先保存「${item.title}」的本地草稿`);
        if (!assignment.time) throw new Error(`请为「${item.title}」设置北京时间`);
        for (const [label, platform] of [[assignment.xhs, "xiaohongshu"], [assignment.dy, "douyin"]] as const) {
          if (!label) continue;
          const account = accounts.find((value) => value.label === label && value.platform === platform);
          if (!account) throw new Error(`本地目标账号「${label}」已移出账号池，请重新分配`);
          next.push({ draftId: draft.id, account, scheduledAt: `${assignment.time.slice(0, 16)}:00+08:00` });
        }
      }
      const result = await api.previewLocalPlan(projectId, { entries: next });
      if (version !== generation.current) return;
      setEntries(result.entries); setPreview(result); setPlanId(""); setSelectedGroup(""); setTab("publish"); setNotice("本地计划校验完成，尚未保存或提交远端。");
    });
  }
  const controls = remote.controls;
  const summaryRows: { key: Overview; label: string; value: string }[] = [{ key: "status", label: "运行概况", value: remote.status ? remote.status.scheduler.running ? "运行中" : "已停止" : "尚未读取" }, { key: "task", label: "当前任务", value: remote.status?.scheduler.currentProgress?.stage || "—" }, { key: "upcoming", label: "即将发布", value: remote.status ? `${remote.status.scheduler.scheduledCount} 条` : "—" }, { key: "window", label: "扫描窗口", value: "查看设置" }, { key: "activity", label: "最近动态", value: remote.status?.scheduler.recentLogs.at(-1)?.time || "—" }];
  return <section className="zhifa-module" aria-label="发布排期">
    <aside className="zf-primary-rail" aria-label="发布排期导航">
      <nav aria-label="发布排期页面">{(["overview", "publish", "import"] as const).map(value => <button type="button" key={value} className={`zf-primary-nav-btn${tab === value ? " active" : ""}`} aria-current={tab === value ? "page" : undefined} onClick={() => setTab(value)}><span className="zf-primary-nav-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={navIcons[pageCopy[value].icon]} /></svg></span><span className="zf-primary-nav-label">{pageCopy[value].label}</span></button>)}</nav>
      {projectId && workspace.ready && <div className="zf-rail-footer"><span className="zf-workspace-save" role="status">{workspace.saving ? "正在保存项目工作草稿…" : workspace.error ? "工作草稿未保存" : "项目工作草稿已保存"}</span></div>}
    </aside>
    <div className="zf-content">
    {remote.status?.capabilities.publisherControl === false && <p className="zf-feedback">素材导入与历史记录保留。发布请进入「发布管理」，选择比特浏览器或蚁小二渠道，并重新核对内容与排期。</p>}
    {error && <p className="zf-feedback zf-error" role="alert">{error}</p>}{notice && <p className="zf-feedback" role="status">{notice}</p>}
    {remote.feedback}
    {workspace.notice && <p className="zf-feedback" role="status">{workspace.notice}</p>}
    {workspace.error && <p className="zf-feedback zf-error" role="alert">{workspace.error}<button type="button" onClick={workspace.retry}>重试保存工作草稿</button></p>}
    {!projectId && <p className="zf-feedback">还没有工作台项目，请先在设置的项目管理中新建或登记项目文件夹。</p>}
    <div className={`zf-shell${tab === "import" ? " zf-shell--import" : ""}`} inert={Boolean(projectId && !workspace.ready)}>
      <main className="zf-workspace-main">
        {tab === "overview" && <div className="zf-workspace-scroll"><section className="zf-card"><h3>运行总览</h3><p className="zf-intro">选择下方分类，右侧查看对应详情。</p>{controls}<div className="zf-nav-list">{summaryRows.map((row) => <button type="button" key={row.key} className={overview === row.key ? "selected" : ""} aria-pressed={overview === row.key} onClick={() => setOverview(row.key)}><span>{row.label}</span><span>{row.value}</span></button>)}</div></section></div>}
        {tab === "publish" && <div className="zf-workspace-scroll"><section className="zf-card">{remote.recordsMain}<h3>本地排期计划</h3><p className="zf-intro">按日期和账号分组，右侧查看所选分组。本地计划尚未发布。</p>{controls}<WorkbenchSelect label="已保存本地计划" value={planId} displayLabel={planId ? `已保存 · ${entries.length} 条` : "重新打开本地计划"} disabled={busy || !plans.length} options={plans.map((plan) => ({ value: plan.id, label: `${plan.entries.length} 条 · ${new Date(plan.createdAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}` }))} onChange={(id) => projectId && void act(async () => { const version = generation.current; const value = await api.readLocalPlan(projectId, id); if (version !== generation.current) return; setEntries(value.entries); setPreview(value); setPlanId(id); setSelectedGroup(""); })} />
          <label className="zf-field">搜索记录<input placeholder="搜索标题或账号…" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
          <div className="zf-record-section"><h4>本地安排（{entries.length}）</h4><div className="zf-nav-list">{groups.map(([key, group]) => <button type="button" key={key} className={selectedGroup === key ? "selected" : ""} onClick={() => setSelectedGroup(selectedGroup === key ? "" : key)}><span>{key}</span><span>{group.length} 条</span></button>)}</div>{!groups.length && <p className="zf-empty">{search ? "没有匹配记录" : "尚未加入本地安排。到导入页选择素材，或重新打开计划。"}</p>}</div>
          <WorkbenchFileField label="导入计划 JSON" buttonText="选择文件" accept=".json,application/json" disabled={busy || !projectId} onFiles={(files) => { const file = files[0]; if (!file || !projectId) return; void act(async () => { const version = generation.current; if (file.size > 1024 * 1024) throw new Error("计划文件须小于 1 MB"); let input: unknown; try { input = JSON.parse(await file.text()); } catch { throw new Error("计划文件不是有效 JSON"); } const result = await api.previewLocalPlan(projectId, input as { entries: PlanEntry[] }); if (version !== generation.current) return; setEntries(result.entries); setPreview(result); setPlanId(""); setSelectedGroup(""); setNotice("计划已导入并完成本地校验，尚未保存。"); }); }} />
          <details><summary>查看计划文件格式</summary><p>entries 包含 draftId、account（label、platform、storeGroup）和带 +08:00 的 scheduledAt。草稿必须属于当前项目。</p></details>
          <div className="zf-actions"><button type="button" disabled={busy || !entries.length || !projectId} onClick={() => projectId && void act(async () => { const version = generation.current; const result = await api.previewLocalPlan(projectId, { entries }); if (version === generation.current) setPreview(result); })}>校验本地计划</button><button type="button" className="zf-primary" disabled={busy || !entries.length || !projectId || Boolean(planId)} onClick={() => projectId && void act(async () => { const version = generation.current; const value = await api.saveLocalPlan(projectId, { entries }); if (version !== generation.current) return; setPlans([value, ...plans]); setPlanId(value.id); setPreview(value); setNotice("已保存本地计划，未提交远端。"); })}>{planId ? "已保存本地计划" : "保存本地计划"}</button></div>
        </section></div>}
        {tab === "import" && <><div className="zf-import-header"><span>项目素材</span><button type="button" disabled={busy || !projectId} onClick={() => projectId && void act(() => load(projectId, generation.current))}>刷新素材</button><span className="zf-muted">{localReady ? `${materials.length} 份图片作品` : "—"}</span></div><div className="zf-import-workspace">
          <section className="zf-batch-group">{remote.sourceControls}<h3>批量配置 · 全部 {localReady ? topics.length : "—"} 组项目作品 ＋ {remote.notes.length} 份目录素材</h3><p className="zf-intro">目标账号与店铺分组仅用于本地计划，不表示账号已连接。</p>
            <div className="zf-pool-grid">{([xhsAccounts, dyAccounts]).map((pool, index) => <div key={index}><h4>{index ? "抖音账号池" : "小红书账号池"}</h4><div className="zf-tags">{pool.map((account) => <span key={account.label}>{account.label}<button type="button" aria-label={`移出${account.label}`} disabled={busy} onClick={() => setAccounts(accounts.filter((candidate) => candidate !== account))}>×</button></span>)}{!pool.length && <span className="zf-muted">未添加候选账号</span>}</div></div>)}</div>
            <details className="zf-account-add"><summary>添加本地目标账号</summary><WorkbenchSelect label="账号平台" value={newPlatform} options={[{ value: "xiaohongshu", label: "小红书" }, { value: "douyin", label: "抖音" }]} onChange={(value) => setNewPlatform(value as Account["platform"])} /><label className="zf-field">账号名称<input value={newAccount} onChange={(event) => setNewAccount(event.target.value)} /></label><label className="zf-field">店铺分组<input value={newStore} onChange={(event) => setNewStore(event.target.value)} placeholder="同一店铺填写相同名称" /></label><button type="button" disabled={busy || !newAccount.trim() || !newStore.trim()} onClick={() => { const label = newAccount.trim(); const storeGroup = newStore.trim(); if (accounts.some((account) => account.label.toLowerCase() === label.toLowerCase() && account.storeGroup !== storeGroup)) { setError("同名账号的店铺分组须一致"); return; } setAccounts([...accounts.filter((account) => account.label !== label || account.platform !== newPlatform), { label, storeGroup, platform: newPlatform }]); setNewAccount(""); setError(""); }}>加入账号池</button></details>
            <h4>时间窗口</h4>{windows.map((window, index) => <div className="zf-time-window" key={index}><input type="time" aria-label={`窗口${index + 1}开始`} value={window.start} onChange={(event) => setWindows(windows.map((value, i) => i === index ? { ...value, start: event.target.value } : value))} /><span>—</span><input type="time" aria-label={`窗口${index + 1}结束`} value={window.end} onChange={(event) => setWindows(windows.map((value, i) => i === index ? { ...value, end: event.target.value } : value))} /><button type="button" aria-label={`移除窗口${index + 1}`} disabled={windows.length <= 1} onClick={() => setWindows(windows.filter((_, i) => i !== index))}>×</button></div>)}
            <div className="zf-actions zf-presets">{presets.map((preset) => <button type="button" key={preset.label} disabled={windows.some((window) => window.start === preset.start && window.end === preset.end)} onClick={() => setWindows([...windows, { start: preset.start, end: preset.end }])}>{preset.label}</button>)}</div><button type="button" onClick={() => setWindows([...windows, { start: "09:00", end: "10:00" }])}>＋ 自定义时间段</button>
            <div className="zf-time-meta"><label className="zf-field">发布间隔<WorkbenchSelect label="发布间隔" value={String(interval)} options={[5, 10, 15, 20, 30, 45, 60, 90, 120].map((value) => ({ value: String(value), label: `${value} 分钟` }))} onChange={(value) => setIntervalMinutes(Number(value))} /></label><label className="zf-field">起始日期<input type="date" value={startDate} onChange={(event) => setStartDate(event.target.value)} /></label></div>
            <p className="zf-intro">容量预览：{capacity}。</p><button type="button" className="zf-primary zf-fill" disabled={busy || !(materials.length + remote.notes.length) || !accounts.length} onClick={autoAssign}>一键自动分配（账号 ＋ 时间）</button><p className="zf-intro">跨主题轮流分配，保留手动修改。时间均为北京时间。</p>
          </section>
          <div className="zf-material-area">{remote.scanTable}<h4>工作台项目作品</h4><div className="zf-topic-nav"><span>当前主题：{activeTopic || "—"}</span><div className="zf-actions"><button type="button" disabled={topics.indexOf(activeTopic) <= 0 || busy} onClick={() => { setTopic(topics[topics.indexOf(activeTopic) - 1]!); setEditor(undefined); }}>← 上一组</button><button type="button" disabled={topics.indexOf(activeTopic) >= topics.length - 1 || busy} onClick={() => { setTopic(topics[topics.indexOf(activeTopic) + 1]!); setEditor(undefined); }}>下一组 →</button></div></div>
          <div className="zf-topic-tabs">{topics.map((name) => <button type="button" key={name} className={name === activeTopic ? "active" : ""} onClick={() => { setTopic(name); setEditor(undefined); }}>{name}</button>)}</div>
          <div className="zf-table-scroll"><table className="zf-import-table"><thead><tr><th>序号</th><th>缩略图</th><th><WorkbenchSelect label="批量设置小红书" value="" displayLabel="小红书 ▾" options={[{ value: "", label: "清空该列" }, ...xhsAccounts.map((account) => ({ value: account.label, label: account.label }))]} onChange={(label) => { for (const item of visible) setAssignment(item.id, { xhs: label }); }} /></th><th><WorkbenchSelect label="批量设置抖音" value="" displayLabel="抖音 ▾" options={[{ value: "", label: "清空该列" }, ...dyAccounts.map((account) => ({ value: account.label, label: account.label }))]} onChange={(label) => { for (const item of visible) setAssignment(item.id, { dy: label }); }} /></th><th>北京时间</th></tr></thead><tbody>{visible.map((item, index) => { const assignment = assignments[item.id] ?? blankAssignment(); return <tr key={item.id} className={editor?.artifactId === item.id ? "selected" : ""}><td>{index + 1}</td><td><button type="button" className="zf-thumb-button" aria-label={`查看${item.title}`} disabled={busy} onClick={() => void openMaterial(item)}><img src={toFileUrl(item.imagePaths[0]!)} alt={item.title} /></button><button type="button" className="zf-material-name" disabled={busy} onClick={() => void openMaterial(item)}>{item.title}</button><small>{latest.has(item.id) ? "已存草稿" : "尚未保存草稿"} · {assignment.manual ? "手动改过" : assignment.time ? "批量分配" : "未分配"}</small></td><td><WorkbenchSelect label={`${item.title}小红书账号`} value={assignment.xhs} displayLabel={assignment.xhs || "未分配"} options={[{ value: "", label: "未分配" }, ...xhsAccounts.map((account) => ({ value: account.label, label: account.label }))]} onChange={(value) => setAssignment(item.id, { xhs: value })} /></td><td><WorkbenchSelect label={`${item.title}抖音账号`} value={assignment.dy} displayLabel={assignment.dy || "未分配"} options={[{ value: "", label: "未分配" }, ...dyAccounts.map((account) => ({ value: account.label, label: account.label }))]} onChange={(value) => setAssignment(item.id, { dy: value })} /></td><td><input aria-label={`${item.title}北京时间`} type="datetime-local" step="60" value={assignment.time} onChange={(event) => setAssignment(item.id, { time: event.target.value })} /></td></tr>; })}</tbody></table>{!visible.length && <p className="zf-empty">{busy ? "正在读取项目素材…" : "当前项目尚无图片作品，先在内容做图中生成图片。"}</p>}</div>
          <button type="button" className="zf-primary zf-fill" disabled={busy || !materials.length} onClick={() => void buildPlan()}>校验并预览本地安排 →</button></div>
        </div></>}
      </main>
      <aside className="zf-workspace-preview" aria-label="知发详情">
        <header className="zf-preview-hero"><span className="zf-workspace-eyebrow">预览</span><h3>{pageCopy[tab].title}</h3><p>{pageCopy[tab].description}</p></header>
        {tab === "overview" && <section className="zf-overview-details"><h4>{summaryRows.find((row) => row.key === overview)?.label}</h4>{remote.overviewPreview(overview)}</section>}
        {tab === "publish" && <>{remote.recordsPreview}<h3>{activeGroup?.[0] ?? "本地计划详情"}</h3><p className="zf-intro">账号名称仅为本地计划目标。未核对远端排期；校验只覆盖当前计划，同主题关系依据来源作品判断。</p>{preview && <section className="zf-preview-block" role="status"><p>本地校验完成{preview.validation.approvals.length ? "，存在需审批项" : ""}；未提交远端。</p>{preview.validation.stats.warnings.map((warning, index) => <p key={index}>提醒：{warning}</p>)}{preview.validation.approvals.map((approval, index) => <p key={index}>需审批：{approval.message || "请核对本地计划"}</p>)}</section>}{activeGroup ? activeGroup[1].map((entry, index) => { const draft = drafts.find((value) => value.id === entry.draftId); return <section className="zf-preview-block" key={`${index}:${entry.draftId}:${entry.scheduledAt}`}><dl className="zf-meta"><dt>标题</dt><dd>{draft?.title || "未填写标题"}</dd><dt>北京时间</dt><dd>{entry.scheduledAt.slice(0, 16).replace("T", " ")}</dd><dt>素材数量</dt><dd>{draft?.images.length ?? "—"}</dd><dt>店铺分组</dt><dd>{entry.account.storeGroup}</dd><dt>状态</dt><dd>本地计划</dd></dl>{draft && <><img className="zf-plan-cover" src={toFileUrl(draft.images[draft.coverIndex]!.path)} alt="计划封面" /><p className="zf-text-body">{draft.body}</p></>}<div className="zf-actions"><button type="button" disabled title={LOCAL_ONLY}>立即发布</button><button type="button" disabled title="此计划引用已保存草稿，请到素材预览中编辑文案">AI 生成标题／正文／标签</button><button type="button" disabled={busy} onClick={() => { setEntries(entries.filter((candidate) => candidate !== entry)); invalidatePlan(); }}>从本地计划移除</button></div></section>; }) : <p className="zf-empty">选择左侧日期和账号，查看该分组的本地安排。</p>}</>}
        {tab === "import" && <>{remote.importReport}{remote.notePreview ? remote.notePreview : editor ? <><div className="zf-preview-head"><h3>笔记预览</h3><button type="button" disabled={busy} onClick={() => setEditor(undefined)}>返回预演</button></div><WorkbenchSelect label="重新打开草稿" value={editor.draftId} displayLabel={editor.draftId ? "已保存的本地草稿" : "重新打开已有草稿"} disabled={busy || !drafts.some((draft) => draft.artifactId === editor.artifactId)} options={drafts.filter((draft) => draft.artifactId === editor.artifactId).map((draft) => ({ value: draft.id, label: `${draft.title || "未填写标题"} · ${new Date(draft.createdAt).toLocaleString("zh-CN")}` }))} onChange={(id) => { const item = materials.find((item) => item.id === editor.artifactId); if (item) void openMaterial(item, id); }} />
          {editor.images[imageIndex] && <img className="zf-preview-main-image" src={toFileUrl(editor.images[imageIndex]!.path)} alt={`图片 ${imageIndex + 1}`} />}
          <ol className="zf-preview-thumbs">{editor.images.map((image, index) => <li key={image.imageIndex} className={index === imageIndex ? "active" : ""}><button type="button" aria-label={`预览图片${index + 1}`} onClick={() => setImageIndex(index)}><img src={toFileUrl(image.path)} alt={`图片 ${index + 1}`} /></button><span>{index + 1}{index === editor.coverIndex ? " · 封面" : ""}</span><div className="zf-actions"><button type="button" disabled={busy || index === 0} onClick={() => moveImage(index, -1)}>前移</button><button type="button" disabled={busy || index === editor.images.length - 1} onClick={() => moveImage(index, 1)}>后移</button></div></li>)}</ol>
          <WorkbenchSelect label="草稿封面" value={String(editor.coverIndex)} disabled={busy} options={editor.images.map((_, index) => ({ value: String(index), label: `图片 ${index + 1}` }))} onChange={(value) => changeEditor({ coverIndex: Number(value) })} />
          <WorkbenchSelect label="带入已有文字" value="" displayLabel="选择当前项目的文字作品" disabled={busy || !texts.length} options={texts.map((text) => ({ value: text.id, label: text.title }))} onChange={(id) => projectId && void act(async () => { const request = editorRequest.current; const version = generation.current; const value = await projectContentApi.get(projectId, id); if (request === editorRequest.current && version === generation.current) changeEditor({ title: value.item.title, body: value.text ?? "" }); })} />
          <label className="zf-field">标题<input aria-label="草稿标题" disabled={busy} value={editor.title} onChange={(event) => changeEditor({ title: event.target.value })} /></label><label className="zf-field">正文<textarea aria-label="草稿正文" disabled={busy} rows={7} value={editor.body} onChange={(event) => changeEditor({ body: event.target.value })} /></label>
          <button type="button" className="zf-primary zf-fill" disabled={busy || Boolean(editor.draftId)} onClick={() => projectId && void act(async () => { const version = generation.current; const request = editorRequest.current; const draft = await api.saveLocalDraft(projectId, { artifactId: editor.artifactId, imageIndexes: editor.images.map((image) => image.imageIndex), coverIndex: editor.coverIndex, title: editor.title, body: editor.body }); if (version !== generation.current) return; setDrafts([draft, ...drafts]); if (request === editorRequest.current) setEditor({ ...editor, draftId: draft.id }); setNotice("已保存本地草稿，可在本页重开或加入本地安排。"); })}>{editor.draftId ? "已保存本地草稿" : "保存本地草稿"}</button>
          <div className="zf-actions"><button type="button" disabled={busy || materials.findIndex((item) => item.id === editor.artifactId) <= 0} onClick={() => { const index = materials.findIndex((item) => item.id === editor.artifactId); if (materials[index - 1]) void openMaterial(materials[index - 1]!); }}>上一篇</button><button type="button" disabled={busy || materials.findIndex((item) => item.id === editor.artifactId) >= materials.length - 1} onClick={() => { const index = materials.findIndex((item) => item.id === editor.artifactId); if (materials[index + 1]) void openMaterial(materials[index + 1]!); }}>下一篇</button></div>
        </> : <><h3>笔记发布安排</h3><p className="zf-intro">点击左侧素材查看图片与文稿，调整顺序和封面，保存本地草稿。</p>{materials.some((item) => assignments[item.id]?.xhs || assignments[item.id]?.dy) ? accounts.map((account) => { const assigned = materials.filter((item) => assignments[item.id]?.[account.platform === "xiaohongshu" ? "xhs" : "dy"] === account.label); return assigned.length ? <section className="zf-preview-block" key={`${account.platform}:${account.label}`}><h4>{account.platform === "xiaohongshu" ? "小红书" : "抖音"} · {account.label}</h4>{assigned.map((item) => <button type="button" className="zf-preview-note" key={item.id} disabled={busy} onClick={() => void openMaterial(item)}><span>{item.topic} / {item.title}</span><span>{assignments[item.id]?.time.replace("T", " ") || "尚未安排时间"}</span></button>)}</section> : null; }) : <ol className="zf-instructions"><li>选择含图片作品的工作台项目。</li><li>设置本地账号池和时间窗口，执行自动分配。</li><li>逐篇检查图片与文字，保存本地草稿。</li><li>校验本地安排，保存计划。</li></ol>}<p className="zf-intro">目录素材在同一项目内扫描和导入；项目作品可保存本地草稿与计划，云端发布以飞书实际记录为准。</p></>}</>}
      </aside>
    </div>
    </div>
  </section>;
}
