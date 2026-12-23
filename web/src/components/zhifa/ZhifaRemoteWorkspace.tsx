import { useEffect, useRef, useState } from "react";
import type { ZhifaAccount, ZhifaAccounts, ZhifaActiveJob, ZhifaImportInput, ZhifaImportJob, ZhifaImportPreview, ZhifaIntegrationStatus, ZhifaPlatform, ZhifaRecord, ZhifaScanResult, ZhifaScheduleValidation, ZhifaRecoveryConfirmation, ZhifaSchedulerStatus } from "@core/zhifa-integration-types.js";
import { getWorkbenchApi, type WorkbenchZhifaScheduler } from "../../lib/workbench-api.js";
import { isTauriRuntime } from "../../lib/tauri-bridge.js";
import { WorkbenchSelect } from "../WorkbenchSelect.js";
import { WorkbenchFileField } from "../WorkbenchFileField.js";
import { WorkbenchModal } from "../WorkbenchModal.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import type { useZhifaWorkspaceState } from "./zhifa-workspace-types.js";
import { schedulerConfirmation } from "./scheduler-confirmation.js";

const platformOf = (account: ZhifaAccount): ZhifaPlatform | null => /抖音|douyin/i.test(account.platformName) ? "douyin" : /小红书|xiaohongshu|xhs/i.test(account.platformName) ? "xiaohongshu" : null;
const platformOfRecord = (record: ZhifaRecord): ZhifaPlatform | undefined => {
  if (record.platform === "小红书" || record.platform === "xiaohongshu") return "xiaohongshu";
  if (record.platform === "抖音" || record.platform === "douyin") return "douyin";
};
const message = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
const dateLabel = (value: string | number | Date | null) => value ? new Date(value).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "未安排";
const shortTimeLabel = (value: string | number | Date | null) => {
  if (!value) return "—";
  const target = new Date(value);
  if (Number.isNaN(target.getTime())) return "—";
  const fmt = (date: Date, opts: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour12: false, ...opts }).format(date);
  const sameDay = fmt(target, { year: "numeric", month: "2-digit", day: "2-digit" }) === fmt(new Date(), { year: "numeric", month: "2-digit", day: "2-digit" });
  return sameDay
    ? fmt(target, { hour: "2-digit", minute: "2-digit" })
    : fmt(target, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
};
const countdownLabel = (remainingMs: number) => {
  if (remainingMs <= 0) return "即将发出";
  const mins = Math.ceil(remainingMs / 60000);
  if (mins < 60) return `${mins} 分钟后`;
  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  return rest ? `${hours} 小时 ${rest} 分钟后` : `${hours} 小时后`;
};
const activityTimeLabel = (value?: string) => {
  if (!value) return "";
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return value;
  return shortTimeLabel(parsed);
};
function scheduleLabels(schedule: unknown): string[] {
  if (!schedule || typeof schedule !== "object" || !("periods" in schedule) || !Array.isArray(schedule.periods)) return [];
  return schedule.periods.flatMap((period: unknown) => period && typeof period === "object" && "startTime" in period && "endTime" in period && "intervalMinutes" in period && typeof period.startTime === "string" && typeof period.endTime === "string" && typeof period.intervalMinutes === "number" ? [`${period.startTime}–${period.endTime}，每 ${period.intervalMinutes} 分钟检查`] : []);
}

/** 原工作台的业务片段，嵌入同一总览／发布／导入布局；不创建第二套应用导航。 */
export function useZhifaRemoteWorkspace({ projectId, tab, workspace, onOpenSettings, onSelectRemote, active = true }: { projectId: string | null; tab: "overview" | "publish" | "import"; workspace: ReturnType<typeof useZhifaWorkspaceState>; onOpenSettings: () => void; onSelectRemote: () => void; active?: boolean }) {
  const api = getWorkbenchApi();
  const tauri = isTauriRuntime();
  const [status, setStatus] = useState<ZhifaIntegrationStatus & { scheduler: WorkbenchZhifaScheduler }>();
  const [accounts, setAccounts] = useState<ZhifaAccounts>();
  const [scan, setScan] = useState<ZhifaScanResult>();
  const [records, setRecords] = useState<ZhifaRecord[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [platform, setPlatform] = useState<ZhifaPlatform>("xiaohongshu");
  const [recordStatus, setRecordStatus] = useState("");
  const [search, setSearch] = useState("");
  const [recordGroup, setRecordGroup] = useState("");
  const [showCompleted, setShowCompleted] = useState(false);
  const [sourcePath, setSourcePath] = useState("");
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchXhs, setBatchXhs] = useState("");
  const [batchDy, setBatchDy] = useState("");
  const [preview, setPreview] = useState<ZhifaImportPreview>();
  const [job, setJob] = useState<ZhifaImportJob>();
  const [image, setImage] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [recoveryTaskId, setRecoveryTaskId] = useState("");
  const [confirm, setConfirm] = useState<{ label: string; actionLabel: string; description: string; run: () => Promise<void> }>();
  const epoch = useRef(0);
  const activeProject = useRef(projectId);
  activeProject.current = projectId;
  const recordsRequest = useRef(0);
  const statusRequest = useRef(0);
  const statusProject = useRef<string | null>(null);
  const notes = scan?.topics.flatMap((topic) => topic.notes) ?? [];
  const selectedNote = notes.find((note) => note.noteKey === workspace.state.selectedNoteKey);
  const noteDraft = selectedNote ? workspace.state.noteDrafts[selectedNote.noteKey] ?? { title: "", body: "", tags: [], imageIndexes: selectedNote.images.map((media) => media.imageIndex), skipped: false } : undefined;
  const remoteTopic = scan?.topics.find((topic) => `${topic.sourceId}:${topic.topic}` === workspace.state.activeTopic) ?? scan?.topics[0];
  const filteredRecords = records.filter((record) => {
    const recordPlatform = platformOfRecord(record) ?? platform;
    const status = recordPlatform === "xiaohongshu" ? record.xiaohongshuStatus : record.douyinStatus;
    return (!search || record.title.toLowerCase().includes(search.toLowerCase())) && (showCompleted || status !== "已发布");
  });
  const recordGroups = new Map<string, ZhifaRecord[]>();
  for (const record of filteredRecords) {
    const key = `${record.xiaohongshuAccount ? `小红书：${record.xiaohongshuAccount}` : ""}${record.douyinAccount ? ` 抖音：${record.douyinAccount}` : ""}`.trim() || "未设置账号";
    recordGroups.set(key, [...recordGroups.get(key) ?? [], record]);
  }
  async function refreshStatus() {
    if (!projectId || activeProject.current !== projectId) return;
    const version = epoch.current, request = ++statusRequest.current;
    const current = () => version === epoch.current && activeProject.current === projectId && request === statusRequest.current;
    try {
      const value = await api.getZhifaStatus(projectId);
      if (tauri && !value.scheduler.scheduleRevision) throw new Error("无法核对定时服务状态，请刷新后重试。");
      if (current()) { statusProject.current = projectId; setStatus(value); }
    } catch (cause) {
      if (!current()) return;
      if (tauri) { statusProject.current = null; setStatus(undefined); }
      throw cause;
    }
  }
  async function action(run: () => Promise<void>) {
    const version = epoch.current; setBusy(true); setError(""); setNotice("");
    try { await run(); } catch (cause) { if (version === epoch.current) setError(message(cause)); }
    finally { if (version === epoch.current) setBusy(false); }
  }
  async function loadAccounts() {
    if (!projectId || activeProject.current !== projectId) return;
    const version = epoch.current; const value = await api.listZhifaAccounts(projectId);
    if (version === epoch.current) { setAccounts(value); }
  }
  async function loadRecords(append = false) {
    if (!projectId || activeProject.current !== projectId) return;
    const version = epoch.current, request = ++recordsRequest.current;
    const value = await api.listZhifaRecords(projectId, { platform, cursor: append ? cursor ?? undefined : undefined, limit: 80, status: recordStatus || undefined });
    if (version !== epoch.current || request !== recordsRequest.current) return;
    setRecords((old) => append ? [...old, ...value.records.filter((record) => !old.some((existing) => existing.recordId === record.recordId && existing.platform === record.platform))] : value.records); setCursor(value.nextCursor); setHasMore(value.hasMore);
  }
  useEffect(() => {
    ++epoch.current;
    statusProject.current = null;
    setStatus(undefined); setAccounts(undefined); setScan(undefined); setRecords([]); setCursor(null); setHasMore(false); setPreview(undefined); setJob(undefined); setError(""); setNotice(""); setConfirm(undefined); setRecoveryOpen(false); setRecordGroup(""); setSourcePath(""); setImage(0); setBusy(false);
    if (projectId && !tauri) void action(refreshStatus);
    return () => { ++epoch.current; };
  }, [projectId]);
  useEffect(() => {
    if (!tauri || !active || !projectId) return;
    statusProject.current = null;
    setStatus(undefined);
    setConfirm(undefined);
    void action(refreshStatus);
    return () => { ++statusRequest.current; };
  }, [tauri, active, projectId]);
  useEffect(() => {
    if (tab !== "import" || !projectId || !workspace.ready || !workspace.state.sourceIds.length) return;
    const version = epoch.current; let live = true;
    void api.scanZhifaSources(projectId, workspace.state.sourceIds).then((value) => { if (live && version === epoch.current) setScan(value); }).catch((cause) => { if (live && version === epoch.current) setError(`恢复素材来源失败：${message(cause)}`); });
    return () => { live = false; };
  }, [projectId, tab, workspace.ready]);
  useEffect(() => { if (!workspace.ready) { setScan(undefined); setPreview(undefined); setConfirm(undefined); } }, [workspace.ready]);
  useEffect(() => { if (statusProject.current === projectId && status?.configured.feishu && tab === "publish") void action(() => loadRecords()); }, [projectId, tab, platform, recordStatus, status?.configured.feishu]);
  useEffect(() => { if (statusProject.current === projectId && status?.configured.yixiaoer && tab === "import" && !accounts) void action(loadAccounts); }, [projectId, tab, status]);
  useEffect(() => { setPreview(undefined); }, [workspace.state.assignments, workspace.state.noteDrafts, workspace.state.topicOverrides, workspace.state.sourceIds]);
  useEffect(() => {
    if (statusProject.current !== projectId || job || !status?.imports.length) return;
    setJob(status.imports.find((task) => task.state === "running") ?? status.imports.at(-1));
  }, [status?.imports, job?.id]);
  useEffect(() => {
    if (!projectId || !status?.scheduler.running || (tauri && !active)) return;
    const timer = window.setInterval(() => { if (!document.hidden) void refreshStatus().catch((cause) => setError(message(cause))); }, 10000);
    return () => window.clearInterval(timer);
  }, [projectId, status?.scheduler.running, tauri ? active : true]);
  useEffect(() => {
    if (!projectId || !job || job.state !== "running") return;
    const version = epoch.current; let stopped = false; let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try { const value = await api.getZhifaImportJob(projectId, job.id); if (stopped || version !== epoch.current) return; setJob(value); if (value.state === "running") timer = setTimeout(poll, 1200); else { setNotice("导入已结束，请核对逐条结果；导入不代表平台已发布。"); await refreshStatus(); } }
      catch (cause) { if (!stopped && version === epoch.current) setError(`导入状态读取失败：${message(cause)}。请刷新任务状态，勿重复确认导入。`); }
    };
    timer = setTimeout(poll, 600);
    return () => { stopped = true; clearTimeout(timer); };
  }, [projectId, job?.id, job?.state]);
  function updateNote(patch: Partial<NonNullable<typeof noteDraft>>) {
    if (!selectedNote || !noteDraft) return;
    workspace.update((current) => ({ ...current, noteDrafts: { ...current.noteDrafts, [selectedNote.noteKey]: { ...noteDraft, ...patch } } })); setPreview(undefined);
  }
  function selectNote(key: string) { onSelectRemote(); workspace.update({ selectedNoteKey: key }); setImage(0); }
  function assign(key: string, patch: Partial<{ xhs: string; dy: string; time: string; manual: boolean }>) { workspace.update((current) => ({ ...current, assignments: { ...current.assignments, [key]: { ...(current.assignments[key] ?? { xhs: "", dy: "", time: "", manual: false }), ...patch, manual: true } } })); setPreview(undefined); }
  async function scanSources(sourceIds: string[]) {
    if (!projectId || activeProject.current !== projectId) return;
    const version = epoch.current; const value = await api.scanZhifaSources(projectId, sourceIds);
    if (version === epoch.current) { setScan(value); workspace.update({ sourceIds }); setPreview(undefined); }
  }
  async function uploadFiles(files: File[]) {
    if (!projectId) return;
    const version = epoch.current;
    const allowed = files.filter((file) => {
      const relative = file.webkitRelativePath || file.name;
      const segments = relative.split(/[\\/]/);
      return segments.every((segment) => segment && !segment.startsWith(".") && !/^__MACOSX$/i.test(segment)) && /\.(?:jpg|jpeg|png|webp|gif|mp4|mov|avi|mkv)$/i.test(relative);
    });
    if (!allowed.length) throw new Error(`未找到支持的图片或视频，已跳过 ${files.length} 个非媒体或隐藏文件。`);
    const label = (allowed[0]!.webkitRelativePath || allowed[0]!.name).split("/")[0]!;
    const session = await api.createZhifaUploadSession(projectId, label);
    for (const [index, file] of allowed.entries()) {
      await api.uploadZhifaSourceFile(projectId, session.uploadId, file.webkitRelativePath || file.name, file);
      if (version === epoch.current) setNotice(`正在保存至当前项目：${index + 1}/${allowed.length}；跳过 ${files.length - allowed.length} 个非媒体或隐藏文件。`);
    }
    const source = await api.completeZhifaUploadSession(projectId, session.uploadId);
    if (version !== epoch.current) return;
    await scanSources([...new Set([...workspace.state.sourceIds, source.sourceId])]);
    setNotice(`已导入 ${allowed.length} 个素材文件，跳过 ${files.length - allowed.length} 个非媒体或隐藏文件。`);
  }
  function inputs(onlyKeys?: Set<string>): ZhifaImportInput[] {
    const result: ZhifaImportInput[] = [];
    for (const note of notes) {
      if (onlyKeys && !onlyKeys.has(note.noteKey)) continue;
      const draft = workspace.state.noteDrafts[note.noteKey]; if (draft?.skipped) continue;
      const assignment = workspace.state.assignments[note.noteKey];
      if (!assignment?.xhs && !assignment?.dy) continue;
      if (!assignment.time) throw new Error(`「${note.folderName}」尚未安排北京时间`);
      for (const [accountName, platform] of [[assignment.xhs, "xiaohongshu"], [assignment.dy, "douyin"]] as const) if (accountName) result.push({ sourceId: note.sourceId, noteKey: note.noteKey, imageIndexes: draft?.imageIndexes ?? note.images.map((media) => media.imageIndex), platform, accountName, scheduledAt: `${assignment.time.slice(0, 16)}:00+08:00`, title: draft?.title ?? "", body: draft?.body ?? "", tags: draft?.tags ?? [], topic: workspace.state.topicOverrides[`${note.sourceId}:${note.topic}`] || note.topic });
    }
    if (!result.length) throw new Error("请选择账号、时间和需要导入的素材，跳过项不参与导入");
    return result;
  }
  async function previewImport(onlyKeys?: Set<string>) {
    if (!projectId) return;
    const version = epoch.current; const list = inputs(onlyKeys);
    const accountGroups = Object.fromEntries(workspace.state.accounts.map((account) => [account.label, account.storeGroup]));
    const validation = await api.validateZhifaSchedule(projectId, { schedule: list.map((item) => ({ platform: item.platform, account: item.accountName, noteKey: item.noteKey, publishTime: item.scheduledAt })), currentItems: notes.map((note) => ({ noteKey: note.noteKey, topicKey: note.topic })), accountGroups }) as ZhifaScheduleValidation;
    if (validation?.ok !== true) throw new Error("排期未通过校验，请核对已有安排");
    if (validation.approvals?.length) throw new Error(`排期需审批：${validation.approvals.map((item) => item.message || "请核对跨账号与主题安排").join("；")}。审批完成前不会提交导入。`);
    const value = await api.previewZhifaImport(projectId, list);
    if (version === epoch.current) { setPreview(value); setNotice("预览完成，尚未上传或写入飞书。编辑、跳过或调整安排后需重新预览。"); }
  }
  async function publishAndRefresh(recordId?: string, recovery?: ZhifaRecoveryConfirmation, recordPlatform?: ZhifaPlatform) {
    if (!projectId || activeProject.current !== projectId) return;
    const version = epoch.current;
    const result: ZhifaSchedulerStatus = await api.publishZhifaRecord(projectId, recordId, recovery, recordPlatform);
    if (version !== epoch.current || activeProject.current !== projectId) return;
    ++statusRequest.current;
    setStatus(previous => previous ? { ...previous, scheduler: result } : previous);
    setRecoveryOpen(Boolean(result.recoveryRequired?.length));
    setRecoveryTaskId("");
    const resultStage = result.currentProgress?.stage;
    if (resultStage === "failed" || resultStage === "review") {
      setError(result.currentProgress?.detail || "补发未能推进，请核对原任务状态或账号状态。");
    } else {
      setNotice(result.currentProgress?.detail || "补发操作已返回，请核对实际平台状态。");
    }
    if (tab === "publish") await loadRecords();
  }
  function requestPublish(record?: ZhifaRecord, recordPlatform?: ZhifaPlatform) {
    if (!projectId) return;
    if (record && !recordPlatform) {
      setError("记录平台无法核对，请刷新后重试。");
      return;
    }
    setConfirm({
      label: record ? "确认立即发布" : "确认立即补发",
      actionLabel: record ? "立即发布" : "立即补发",
      description: record
        ? `即将发布${recordPlatform === "xiaohongshu" ? "小红书" : "抖音"}笔记「${record.title || record.recordId}」；如果之前已经提交过，会自动核对，不会重复发布。`
        : "会检查已到点但还没发出的笔记并立即补发；已经提交过的不会重复发。",
      run: () => publishAndRefresh(record?.recordId, undefined, recordPlatform),
    });
  }
  const configured = Boolean(status?.configured.feishu && status.configured.yixiaoer && status.capabilities.publisherControl);
  const stage = status?.scheduler.currentProgress?.stage;
  const stageLabel = !status ? "尚未读取" : !stage || stage === "idle" ? "暂无任务" : ({
    preparing: "准备中", downloading: "下载素材", "downloading-cover": "下载封面",
    publishing: "发布中", failed: "执行失败", "manual-checking": "手动检查",
    checking: "检查中", scanning: "扫描中", stopping: "停止中",
    queued: "已排队", review: "待核对", completed: "已处理",
  } as Record<string, string>)[stage] || "未知阶段";
  const channels = status?.scheduler.channels;
  const yixiaoerRunning = channels?.yixiaoer.running ?? status?.scheduler.running;
  const scheduledCount = channels?.yixiaoer.scheduledCount ?? status?.scheduler.scheduledCount;
  const schedule = status?.scheduler.schedule;
  const hostEnabled = schedule && typeof schedule === "object" && "isMasterPublisher" in schedule && typeof schedule.isMasterPublisher === "boolean"
    ? schedule.isMasterPublisher : undefined;
  const schedulerRevision = status?.scheduler.scheduleRevision;
  const supportedPlatforms = status?.capabilities.schedulerPlatforms ?? [];
  function requestScheduler(enabled: boolean) {
    if (!projectId) return;
    if (!tauri) {
      if (enabled) setConfirm({ label: "确认启动小红书定时服务", actionLabel: "启动服务", description: "启动后会处理已到时间且获准发布的小红书记录。抖音自动调度暂不支持。", run: async () => { await api.startZhifaScheduler(projectId, ["xiaohongshu"]); await refreshStatus(); } });
      else void action(async () => { await api.stopZhifaScheduler(projectId); await refreshStatus(); });
      return;
    }
    if (!schedulerRevision || hostEnabled === undefined || enabled && !supportedPlatforms.length) return;
    const prompt = schedulerConfirmation(enabled, supportedPlatforms);
    setConfirm({ label: prompt.title, actionLabel: prompt.confirmLabel, description: prompt.message, run: async () => {
      const version = epoch.current;
      try {
        const scheduler: WorkbenchZhifaScheduler = enabled
          ? await api.startZhifaScheduler(projectId, supportedPlatforms, schedulerRevision)
          : await api.stopZhifaScheduler(projectId, schedulerRevision);
        if (!scheduler.scheduleRevision) throw new Error("无法核对定时服务状态，请刷新后核对结果。");
        if (version !== epoch.current) return;
        ++statusRequest.current;
        setStatus(previous => previous ? { ...previous, scheduler } : previous);
      } catch (cause) {
        if (version === epoch.current) { ++statusRequest.current; statusProject.current = null; setStatus(undefined); }
        throw cause;
      }
    } });
  }
  const startBlocked = tauri
    ? !schedulerRevision || hostEnabled !== false || !supportedPlatforms.length || !status?.capabilities.publisherControl
    : !configured || yixiaoerRunning;
  const stopBlocked = tauri ? !schedulerRevision || hostEnabled !== true : !status?.scheduler.running;
  const isRunning = Boolean(yixiaoerRunning);
  const toggleBlocked = isRunning ? stopBlocked : startBlocked;
  const windowSummary = scheduleLabels(status?.scheduler.schedule).join("；");
  const missingSetup = status && !configured
    ? [!status.configured.feishu && "飞书表格", !status.configured.yixiaoer && "发布账号"].filter(Boolean).join("、")
    : "";
  const activeProgress = status?.scheduler.currentProgress;
  const hasActiveTask = Boolean(stage && stage !== "idle");
  const activeTaskBanner = hasActiveTask ? (
    <div className={`zf-task-banner${stage === "failed" ? " zf-task-banner--error" : ""}`} role="status" aria-label="当前发布进度">
      <strong>{stageLabel}</strong>
      {activeProgress?.platform && <span>{activeProgress.platform}</span>}
      {activeProgress?.account && <span>{activeProgress.account}</span>}
      {activeProgress?.title && <span className="zf-task-banner__title">{activeProgress.title}</span>}
      {activeProgress?.detail && <span className="zf-task-banner__detail">{activeProgress.detail}</span>}
    </div>
  ) : null;
  const remoteMasterActive = Boolean(status?.remoteMaster?.active || status?.capabilities.publisherControl === false);
  const remoteMasterReachable = status?.remoteMaster?.reachable ?? Boolean(status?.remoteMaster?.hostLabel);
  const remoteMasterLabel = status?.remoteMaster?.hostLabel || "云服务器";
  const renderSingleBar = (onOpenAccountSettings: () => void) => (
    <header className="zf-topbar" aria-label="发布状态与操作">
      <div className="zf-topbar__left">
        <span className="zf-topbar__state" data-running={remoteMasterActive ? String(remoteMasterReachable) : yixiaoerRunning === undefined ? undefined : String(yixiaoerRunning)}>
          <i className="zf-topbar__dot" aria-hidden="true" />
          {status
            ? remoteMasterActive
              ? remoteMasterReachable
                ? `由云端主机发布（${remoteMasterLabel}）· 本机已停用发布`
                : "本机非发布主机（云端暂未连通）· 已停用发布"
              : isRunning ? "自动发布运行中" : "自动发布已暂停"
            : "正在读取状态…"}
        </span>
        <span className="zf-topbar__pill">待发布 <b>{scheduledCount ?? "—"}</b> 条</span>
        {!remoteMasterActive && status?.scheduler.nextCheck && (
          <span className="zf-topbar__meta">下次检查 {shortTimeLabel(status.scheduler.nextCheck)}</span>
        )}
        {!remoteMasterActive && (
          <button type="button" className="zf-topbar__window" onClick={onOpenSettings} title="点击修改自动发布时段">
            {windowSummary ? `时段 ${windowSummary}` : "设置自动发布时段"}
          </button>
        )}
      </div>
      <div className="zf-topbar__actions">
        <button type="button" disabled={busy || !projectId} onClick={() => void action(async () => { await refreshStatus(); if (tab === "publish" && status?.configured.feishu) await loadRecords(); })}>刷新</button>
        {!remoteMasterActive && (
          <>
            <button type="button" disabled={busy || toggleBlocked} onClick={() => requestScheduler(!isRunning)}>
              {isRunning ? "暂停发布" : "开启发布"}
            </button>
            <button type="button" className="zf-primary" disabled={busy || !configured} onClick={() => requestPublish()}>立即补发</button>
          </>
        )}
        <button type="button" onClick={onOpenAccountSettings}>发布账号</button>
        <button type="button" onClick={onOpenSettings}>发布设置</button>
      </div>
      {missingSetup && !remoteMasterActive && (
        <div className="zf-topbar__setup">
          <span>还没有连接{missingSetup}，连接后即可开启定时自动发布。</span>
          <button type="button" onClick={onOpenAccountSettings}>去连接</button>
        </div>
      )}
    </header>
  );
  const controls = <div className="zf-workspace-controls"><div className="zf-toolbar-status"><span data-running={yixiaoerRunning === undefined ? undefined : String(yixiaoerRunning)}>{status ? `自动发布 ${yixiaoerRunning ? "运行中" : "已暂停"}` : "正在读取…"}</span><span>待发布 <b>{scheduledCount ?? "—"}</b></span><span className="zf-next-check">下次检查 <b>{status?.scheduler.nextCheck ? shortTimeLabel(status.scheduler.nextCheck) : "—"}</b></span></div><div className="zf-toolbar-actions"><button type="button" disabled={busy || !projectId} onClick={() => void action(async () => { await refreshStatus(); if (tab === "publish" && status?.configured.feishu) await loadRecords(); })}>刷新</button><button type="button" disabled={busy || startBlocked} onClick={() => requestScheduler(true)}>开启发布</button><button type="button" disabled={busy || stopBlocked} onClick={() => requestScheduler(false)}>暂停发布</button><button type="button" className="zf-primary" disabled={busy || !configured} onClick={() => requestPublish()}>立即补发</button></div>{status && !configured && <div className="zf-setup-hint"><span>{missingSetup}未连接</span><button type="button" onClick={onOpenSettings}>去设置</button></div>}</div>;
  const recoveryItem = status?.scheduler.recoveryRequired?.[0];
  const errorSuggestsSettings = /未连接|未配置|设置|登录|授权|令牌|凭据|飞书|蚁小二|代理/.test(error);
  const feedback = <>{error && <p className="zf-feedback zf-error" role="alert"><span>{error}</span>{errorSuggestsSettings && <button type="button" onClick={onOpenSettings}>检查设置</button>}<button type="button" onClick={() => setError("")}>知道了</button></p>}{notice && <p className="zf-feedback" role="status"><span>{notice}</span><button type="button" onClick={() => setNotice("")}>关闭</button></p>}<ConfirmDialog open={Boolean(confirm)} title={confirm?.label ?? ""} message={confirm?.description ?? ""}
    confirmLabel={confirm?.actionLabel} busy={busy} onCancel={() => setConfirm(undefined)}
    onConfirm={() => { if (confirm) { setConfirm(undefined); void action(confirm.run); } }} />
    {recoveryOpen && recoveryItem && <WorkbenchModal compact label="补发核验" onClose={() => { if (!busy) setRecoveryOpen(false); }}>
      <div className="zf-recovery">
        <div><h3 className="zf-recovery__title">{recoveryItem.title}</h3><p className="zf-recovery__account">小红书 · {recoveryItem.account}</p></div>
        <div className="zf-recovery__reason"><span>上次提交</span><p>{recoveryItem.reason}</p></div>
        {recoveryItem.canConfirmUnpublished ? <p className="zf-recovery__hint">本次核单未找到同账号同标题任务。请先在蚁小二和平台作品中核实，再确认补发。</p>
          : <><p className="zf-recovery__hint">找到可能对应的原任务。核对账号、内容和创建时间后，可关联并继续处理。</p>
            <WorkbenchSelect label="已核实的原任务" value={recoveryTaskId} onChange={setRecoveryTaskId} disabled={busy} options={[{ value: "", label: "选择原任务" }, ...recoveryItem.candidates.filter(task => task.canLink).map(task => ({ value: task.taskId, label: `${task.createdAt ? dateLabel(task.createdAt) : "时间未提供"} · ${({ allsuccessful: "已发布", allfailed: "发布失败", publishing: "发布中", pending: "等待发布" } as Record<string, string>)[task.status] || "待核验"}` }))]} />
            {recoveryItem.candidates.some(task => !task.canLink) && <p className="zf-recovery__hint">部分任务缺少账号信息，需先在蚁小二核对。</p>}
          </>}
        <p className="zf-recovery__footnote">仅处理这条记录，保留原提交回执。</p>
      </div>
      <footer className="workbench-modal__actions">
        <button type="button" className="ghost-button" disabled={busy} onClick={() => setRecoveryOpen(false)}>稍后处理</button>
        <button type="button" className="primary-button" disabled={busy || !recoveryItem.canConfirmUnpublished && !recoveryTaskId} onClick={() => void action(() => publishAndRefresh(recoveryItem.recordId, recoveryItem.canConfirmUnpublished ? { token: recoveryItem.token, confirmUnpublished: true } : { token: recoveryItem.token, confirmExisting: true, taskId: recoveryTaskId }))}>{busy ? "正在核验…" : recoveryItem.canConfirmUnpublished ? "确认未发布并重发" : "关联并继续补发"}</button>
      </footer>
    </WorkbenchModal>}</>;
  const overviewPreview = (section: string) => section === "status" ? <dl className="zf-meta"><dt>自动发布</dt><dd>{status ? status.scheduler.running ? "运行中" : "已暂停" : "正在读取…"}</dd><dt>待发布笔记</dt><dd>{status?.scheduler.scheduledCount ?? "—"}</dd><dt>下次检查</dt><dd>{status?.scheduler.nextCheck ? shortTimeLabel(status.scheduler.nextCheck) : "—"}</dd><dt>飞书表格</dt><dd>{status ? status.configured.feishu ? "已连接" : "未连接" : "—"}</dd><dt>发布账号</dt><dd>{status ? status.configured.yixiaoer ? "已连接" : "未连接" : "—"}</dd></dl> : section === "task" ? <dl className="zf-meta"><dt>状态</dt><dd>{stageLabel}</dd><dt>标题</dt><dd>{status?.scheduler.currentProgress?.title || "—"}</dd><dt>平台</dt><dd>{status?.scheduler.currentProgress?.platform || "—"}</dd><dt>账号</dt><dd>{status?.scheduler.currentProgress?.account || "—"}</dd></dl> : section === "activity" ? status?.scheduler.recentLogs.length ? <ul className="zf-activity-list">{status.scheduler.recentLogs.map((log, index) => <li key={index}>
    <span className="zf-activity-time">{activityTimeLabel(log.time || log.timestamp) || log.level}</span>
    <span>{log.message}</span>
  </li>)}</ul> : <p className="zf-intro">最近还没有发布记录。</p> : section === "upcoming" ? <ol className="zf-queue-list">{status?.scheduler.scheduledTasks ? status.scheduler.scheduledTasks.length ? status.scheduler.scheduledTasks.map((task) => <li className="zf-queue-item" key={`${task.recordId}:${task.publishTime}`}><div className="zf-queue-title">{task.title || task.recordId}</div><div className="zf-queue-meta"><span>{shortTimeLabel(task.publishTime)}</span><span>{countdownLabel(task.remainingMs)}</span></div></li>) : <li className="zf-intro">当前没有排队中的笔记。</li> : <li className="zf-intro">正在读取排队列表…</li>}</ol> : <><div>{scheduleLabels(status?.scheduler.schedule).length ? scheduleLabels(status?.scheduler.schedule).map((label) => <p key={label}>{label}</p>) : <p>尚未设置自动发布时段。</p>}</div><button type="button" onClick={onOpenSettings}>修改时段</button></>;
  const recordsMain = <section className="zf-remote-records"><h3>飞书发布记录</h3><div className="zf-actions"><WorkbenchSelect label="记录平台" value={platform} options={[{ value: "xiaohongshu", label: "小红书" }, { value: "douyin", label: "抖音" }]} onChange={(value) => setPlatform(value as ZhifaPlatform)} /><WorkbenchSelect label="记录状态" value={recordStatus} options={[{ value: "", label: "全部状态" }, ...["待发布", "发布中", "发布失败", "已发布"].map((value) => ({ value, label: value }))]} onChange={setRecordStatus} /><button type="button" disabled={busy || !status?.configured.feishu} onClick={() => void action(() => loadRecords())}>刷新飞书记录</button></div><label className="zf-field">搜索记录标题<input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索标题…" /></label><p className="zf-intro">{status?.configured.feishu ? `当前已读 ${records.length} 条` : "请先完成飞书接入，再读取已有记录。"}</p><div className="zf-nav-list">{[...recordGroups].map(([key, group]) => <button type="button" key={key} className={recordGroup === key ? "selected" : ""} onClick={() => setRecordGroup(recordGroup === key ? "" : key)}><span>{key}</span><span>{group.length} 条</span></button>)}</div><div className="zf-actions"><button type="button" disabled={!hasMore || busy} onClick={() => void action(() => loadRecords(true))}>显示更多</button><button type="button" onClick={() => setShowCompleted(!showCompleted)}>{showCompleted ? "收起已发布" : "展开已发布"}</button></div></section>;
  const recordsPreview = recordGroup && recordGroups.has(recordGroup) ? <section><h3>{recordGroup}</h3>{recordGroups.get(recordGroup)!.map((record) => {
    const recordPlatform = platformOfRecord(record);
    const recordState = recordPlatform === "xiaohongshu" ? record.xiaohongshuStatus : record.douyinStatus;
    return <section key={`${record.platform}:${record.recordId}`} className="zf-preview-block"><dl className="zf-meta"><dt>标题</dt><dd>{record.title || "无标题"}</dd><dt>发布时间</dt><dd>{dateLabel(record.publishTime)}</dd><dt>内容类型</dt><dd>{record.contentType}</dd><dt>素材数量</dt><dd>{record.attachments.length}</dd><dt>小红书</dt><dd>{record.xiaohongshuStatus || "未设置"}</dd><dt>抖音</dt><dd>{record.douyinStatus || "未设置"}</dd></dl><p className="zf-text-body">{record.description}</p><p>{record.tags.join(" ")}</p>{record.note && <p>{record.note}</p>}{!recordPlatform && <p>记录平台无法核对，请刷新后重试。</p>}<button type="button" disabled={busy || !configured || !recordPlatform || recordState !== "待发布"} onClick={() => requestPublish(record, recordPlatform)}>立即发布</button></section>;
  })}</section> : null;
  const sourceControls = <section className="zf-source-controls"><details open={!scan}><summary>选择素材来源</summary><div className="zf-source-path"><label className="zf-field">项目内目录<input value={sourcePath} disabled={busy} placeholder="例如 materials/notes" onChange={(event) => setSourcePath(event.target.value)} /></label><button type="button" disabled={busy || !projectId || !sourcePath.trim() || !workspace.ready} onClick={() => projectId && void action(async () => { const version = epoch.current; const source = await api.registerZhifaSource(projectId, sourcePath.trim()); if (version !== epoch.current) return; await scanSources([...new Set([...workspace.state.sourceIds, source.sourceId])]); setSourcePath(""); })}>扫描目录</button></div><WorkbenchFileField label="电脑文件夹" buttonText="选择文件夹" multiple directory disabled={busy || !projectId || !workspace.ready} onFiles={(files) => { if (!files.length || !projectId) return; void action(async () => { await uploadFiles(files); }); }} /></details><div className="zf-tags">{scan?.sources.map((source) => <span key={source.sourceId}>{source.label}</span>)}</div>{workspace.state.sourceIds.length > 0 && <button type="button" disabled={busy} onClick={() => void action(() => scanSources(workspace.state.sourceIds))}>重新扫描已有来源</button>}
    <button type="button" onClick={onOpenSettings}>导入排期设置</button>
    <button type="button" disabled={busy || !status?.configured.yixiaoer} onClick={() => void action(loadAccounts)}>刷新发布账号</button>
    {accounts && !accounts.accounts.length && <p className="zf-intro">尚无发布账号，请在设置中检查账号服务。</p>}
  </section>;
  function applyBatch() {
    try {
      if (!batchXhs && !batchDy) throw new Error("请选择发布账号");
      const { windows, intervalMin, startDate } = workspace.state;
      const clock = (value: string) => { if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error("请在设置中填写有效时间窗口"); return Number(value.slice(0, 2)) * 60 + Number(value.slice(3)); };
      if (!Number.isFinite(intervalMin) || intervalMin < 5) throw new Error("请在设置中填写有效发布间隔");
      const minutes = [...new Set(windows.flatMap(window => { const start = clock(window.start), end = clock(window.end); if (start >= end) throw new Error("时间窗口的结束须晚于开始"); return Array.from({ length: Math.ceil((end - start) / intervalMin) }, (_, i) => start + i * intervalMin); }))].sort((a, b) => a - b);
      if (!minutes.length || !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) throw new Error("请先在设置中填写导入排期");
      const start = Date.parse(startDate + "T00:00:00+08:00");
      if (!Number.isFinite(start) || new Date(start + 8 * 3600000).toISOString().slice(0, 10) !== startDate) throw new Error("起始日期无效");
      workspace.update(current => {
        let index = 0;
        const assignments = { ...current.assignments };
        for (const note of notes) {
          if (current.noteDrafts[note.noteKey]?.skipped || assignments[note.noteKey]?.manual) continue;
          const minute = minutes[index % minutes.length]!;
          const day = new Date(start + Math.floor(index / minutes.length) * 86400000 + 8 * 3600000).toISOString().slice(0, 10);
          assignments[note.noteKey] = { xhs: batchXhs, dy: batchDy, time: day + "T" + String(Math.floor(minute / 60)).padStart(2, "0") + ":" + String(minute % 60).padStart(2, "0"), manual: false };
          index++;
        }
        return { ...current, assignments };
      });
      setBatchOpen(false); setPreview(undefined);
    } catch (cause) { setError(message(cause)); }
  }
  const batchControls = <><button type="button" disabled={busy || !notes.length || !workspace.ready} onClick={() => setBatchOpen(true)}>批量排期</button>{batchOpen && <WorkbenchModal label="批量排期" onClose={() => setBatchOpen(false)}>
    
    {(["xiaohongshu", "douyin"] as const).map(platform => <WorkbenchSelect key={platform} label={platform === "xiaohongshu" ? "小红书账号" : "抖音账号"} value={platform === "xiaohongshu" ? batchXhs : batchDy} options={[{ value: "", label: "不安排" }, ...(accounts?.accounts ?? []).filter(account => platformOf(account) === platform).map(account => ({ value: account.platformAccountName, label: account.platformAccountName }))]} onChange={platform === "xiaohongshu" ? setBatchXhs : setBatchDy} />)}
    <p>起始日期：{workspace.state.startDate}；间隔：{workspace.state.intervalMin} 分钟。</p><button type="button" onClick={() => { setBatchOpen(false); onOpenSettings(); }}>修改排期设置</button><button type="button" disabled={!batchXhs && !batchDy} onClick={applyBatch}>应用到未手动修改的素材</button>
  </WorkbenchModal>}</>;
  const scanTable = scan && <section className="zf-scan-table"><h4>目录素材</h4><div className="zf-topic-tabs">{scan.topics.map((topic) => <button type="button" key={`${topic.sourceId}:${topic.topic}`} className={remoteTopic === topic ? "active" : ""} onClick={() => workspace.update({ activeTopic: `${topic.sourceId}:${topic.topic}`, selectedNoteKey: "" })}>{topic.topic}</button>)}</div>{remoteTopic && <><div className="zf-table-scroll"><table className="zf-import-table"><thead><tr><th>素材</th><th>小红书</th><th>抖音</th><th>北京时间</th></tr></thead><tbody>{remoteTopic.notes.map((note) => { const assignment = workspace.state.assignments[note.noteKey]; return <tr key={note.noteKey} className={note.noteKey === selectedNote?.noteKey ? "selected" : ""}><td><button className="zf-thumb-button" type="button" onClick={() => selectNote(note.noteKey)}>{note.images[0] && <img src={note.images[0].url} alt="" />}<span>{note.folderName}</span></button><small>{note.imageCount} 图 {note.videoCount ? ` ${note.videoCount} 视频` : ""}{assignment?.manual ? " · 手动改过" : ""}</small>{note.warnings.map((warning) => <small key={warning}>{warning}</small>)}</td>{(["xiaohongshu", "douyin"] as const).map((platform) => { const field = platform === "xiaohongshu" ? "xhs" : "dy"; return <td key={platform}><WorkbenchSelect label={`${note.folderName}${platform === "xiaohongshu" ? "小红书" : "抖音"}`} value={assignment?.[field] ?? ""} displayLabel={assignment?.[field] || "未分配"} options={[{ value: "", label: "未分配" }, ...(accounts?.accounts ?? []).filter(account => platformOf(account) === platform).map(account => ({ value: account.platformAccountName, label: account.platformAccountName }))]} onChange={(value) => assign(note.noteKey, { [field]: value })} /></td>; })}<td><input type="datetime-local" value={assignment?.time ?? ""} onChange={(event) => assign(note.noteKey, { time: event.target.value })} /></td></tr>; })}</tbody></table></div></>}
    <div className="zf-actions">{batchControls}<button type="button" disabled={busy || !notes.length || !status?.configured.feishu} onClick={() => void action(() => previewImport())}>校验并预览导入</button><button type="button" disabled={busy || !preview?.summary.ready || Boolean(preview.summary.failed)} onClick={() => projectId && preview && setConfirm({ label: "确认导入飞书", actionLabel: "确认导入", description: `将上传素材并创建 ${preview.summary.ready} 条飞书记录；导入完成不代表平台已发布。`, run: async () => { const version = epoch.current; const previewId = preview.previewId; setPreview(undefined); const value = await api.confirmZhifaImport(projectId, previewId); if (version !== epoch.current) return; const task = await api.getZhifaImportJob(projectId, value.jobId); if (version === epoch.current) { setJob(task); setPreview(undefined); } } })}>确认导入飞书</button></div>
  </section>;
  const notePreview = selectedNote && noteDraft ? <section><div className="zf-preview-head"><h3>{selectedNote.folderName}</h3><button type="button" onClick={() => workspace.update({ selectedNoteKey: "" })}>返回预演</button></div>{noteDraft.imageIndexes[image] !== undefined && selectedNote.images.find((media) => media.imageIndex === noteDraft.imageIndexes[image]) && <img className="zf-preview-main-image" src={selectedNote.images.find((media) => media.imageIndex === noteDraft.imageIndexes[image])!.url} alt="目录素材预览" />}<ol className="zf-preview-thumbs">{noteDraft.imageIndexes.map((index, position) => <li key={index} className={image === position ? "active" : ""}><button type="button" onClick={() => setImage(position)}><img src={selectedNote.images.find((media) => media.imageIndex === index)?.url} alt={`图片 ${position + 1}`} /></button><span>{position + 1}{position === 0 ? " · 首图" : ""}</span><div className="zf-actions"><button type="button" disabled={position === 0 || busy} onClick={() => { const indexes = [...noteDraft.imageIndexes]; [indexes[position - 1], indexes[position]] = [indexes[position]!, indexes[position - 1]!]; updateNote({ imageIndexes: indexes }); setImage(position - 1); }}>前移</button><button type="button" disabled={position >= noteDraft.imageIndexes.length - 1 || busy} onClick={() => { const indexes = [...noteDraft.imageIndexes]; [indexes[position], indexes[position + 1]] = [indexes[position + 1]!, indexes[position]!]; updateNote({ imageIndexes: indexes }); setImage(position + 1); }}>后移</button></div></li>)}</ol>{selectedNote.videos.map((media) => <video key={media.imageIndex} controls preload="metadata" src={media.url} className="zf-preview-main-image" />)}<label className="zf-field">标题<input value={noteDraft.title} onChange={(event) => updateNote({ title: event.target.value })} /></label><label className="zf-field">正文<textarea rows={7} value={noteDraft.body} onChange={(event) => updateNote({ body: event.target.value })} /></label><label className="zf-field">标签（每行一个）<textarea rows={3} value={noteDraft.tags.join("\n")} onChange={(event) => updateNote({ tags: event.target.value.split("\n").map((value) => value.trim()).filter(Boolean) })} /></label><label className="zf-check"><input type="checkbox" checked={noteDraft.skipped} onChange={(event) => updateNote({ skipped: event.target.checked })} />本次跳过</label></section> : null;
  const importReport = <>{Boolean(status?.imports.length) && <WorkbenchSelect label="查看导入任务" value={job?.id ?? ""} options={status!.imports.map((task) => ({ value: task.id, label: `${task.id.slice(-8)} · ${task.state} · ${task.progress.done}/${task.progress.total}` }))} onChange={(id) => projectId && void action(async () => { const version = epoch.current; const value = await api.getZhifaImportJob(projectId, id); if (version === epoch.current) setJob(value); })} />}{preview && <section className="zf-preview-block"><h3>导入预览</h3><p>可导入 {preview.summary.ready} · 已存在 {preview.summary.skipped} · 失败 {preview.summary.failed}</p>{preview.records.map((result, index) => <p key={index}><button type="button" onClick={() => selectNote(result.noteKey)}>{notes.find((note) => note.noteKey === result.noteKey)?.folderName || result.noteKey}</button> · {result.status}{result.error ? `：${result.error}` : ""}</p>)}</section>}{job && <section className="zf-preview-block"><h3>导入任务</h3><p>{job.state} · 笔记 {job.progress.done}/{job.progress.total} · 当前图片 {job.progress.imageDone}/{job.progress.imageTotal}</p>{job.results.map((result, index) => <p key={index}>{notes.find((note) => note.noteKey === result.noteKey)?.folderName || result.noteKey} · {result.status === "created" ? "已创建飞书记录" : result.status === "skipped" ? "已存在，跳过" : result.status === "unknown" ? "结果未知，需核验" : result.error || result.status}</p>)}<div className="zf-actions"><button type="button" disabled={busy} onClick={() => projectId && void action(async () => { const version = epoch.current; const value = await api.getZhifaImportJob(projectId, job.id); if (version === epoch.current) setJob(value); })}>刷新任务状态</button><button type="button" disabled={busy || job.state === "running" || !job.results.some((result) => result.status === "failed")} onClick={() => void action(() => previewImport(new Set(job.results.filter((result) => result.status === "failed").map((result) => result.noteKey))))}>仅重新预览失败项</button></div></section>}</>;
  function retryReviewJob(target: ZhifaActiveJob) {
    if (!projectId) return;
    const recordPlatform: ZhifaPlatform | undefined =
      target.platform === "xiaohongshu" || target.platform === "xhs"
        ? "xiaohongshu"
        : target.platform === "douyin"
          ? "douyin"
          : undefined;
    if (!target.recordId || !recordPlatform) {
      setError("该异常缺少原记录编号或平台信息，请刷新后核对。");
      return;
    }
    setConfirm({
      label: "确认未发并补发",
      actionLabel: "确认补发",
      description: `将核对${recordPlatform === "douyin" ? "抖音" : "小红书"}笔记「${target.title || target.recordId}」的原发布任务；确认未发出后按原账号补发，若已发出会自动同步飞书，不会重复发布。`,
      run: () => publishAndRefresh(target.recordId, undefined, recordPlatform),
    });
  }
  function retryAllReviewJobs(targets: ZhifaActiveJob[]) {
    if (!projectId) return;
    const valid = targets
      .map(target => {
        const platform: ZhifaPlatform | undefined =
          target.platform === "xiaohongshu" || target.platform === "xhs"
            ? "xiaohongshu"
            : target.platform === "douyin"
              ? "douyin"
              : undefined;
        return target.recordId && platform ? { target, platform } : null;
      })
      .filter((item): item is { target: ZhifaActiveJob; platform: ZhifaPlatform } => item !== null);
    if (!valid.length) {
      setError("当前待核对异常均缺少原记录编号或平台信息，请刷新后核对。");
      return;
    }
    setConfirm({
      label: "批量确认未发并补发",
      actionLabel: `确认补发 (${valid.length})`,
      description: `将依次核对当前 ${valid.length} 条待核对异常的原发布任务；确认未发出后按原账号依次补发，若平台已发出会自动同步飞书，不会重复发布。`,
      run: async () => {
        const version = epoch.current;
        let okCount = 0;
        let closedCount = 0;
        const failures: string[] = [];
        for (const item of valid) {
          if (version !== epoch.current || activeProject.current !== projectId) return;
          try {
            const res = await api.publishZhifaRecord(projectId, item.target.recordId, undefined, item.platform);
            if (version !== epoch.current || activeProject.current !== projectId) return;
            ++statusRequest.current;
            const stage = res?.currentProgress?.stage;
            const stillInReview = Boolean(
              res?.activeJobs?.some(job => job.recordId === item.target.recordId && job.phase === "review"),
            );
            if (stage === "completed") {
              closedCount += 1;
            } else if (stage === "failed" || stage === "review" || stage === "idle" || stillInReview) {
              const reason = res?.currentProgress?.detail || "原任务仍停留在待核对状态";
              failures.push(`「${item.target.title || item.target.recordId}」${reason}`);
            } else {
              okCount += 1;
            }
          } catch (cause) {
            failures.push(`「${item.target.title || item.target.recordId}」${cause instanceof Error ? cause.message : String(cause)}`);
          }
        }
        if (version !== epoch.current || activeProject.current !== projectId) return;
        let refreshFailed = "";
        try {
          await refreshStatus();
          if (tab === "publish") await loadRecords();
        } catch (cause) {
          refreshFailed = `（状态刷新失败：${message(cause)}）`;
        }
        if (version !== epoch.current || activeProject.current !== projectId) return;
        const closedNote = closedCount ? `，另自动收口 ${closedCount} 条过期记录` : "";
        if (failures.length && !okCount && !closedCount) {
          setError(`批量核对补发失败：${failures.slice(0, 2).join("；")}${refreshFailed}`);
        } else if (failures.length) {
          setError(`已安排 ${okCount} 条核对补发${closedNote}，${failures.length} 条未能安排：${failures.slice(0, 2).join("；")}${refreshFailed}`);
        } else if (okCount === 0 && closedCount > 0) {
          setNotice(`原飞书排期已变更或删除，已自动收口 ${closedCount} 条待核对记录。${refreshFailed}`);
        } else {
          setNotice(`已批量安排 ${okCount} 条待核对异常核对补发${closedNote}；已发布的将自动同步飞书，确认未发布的按原账号依次补发。${refreshFailed}`);
        }
      },
    });
  }
  async function dismissReviewJob(target: ZhifaActiveJob) {
    if (!projectId || !target.id) return;
    await action(async () => {
      await api.cancelZhifaScheduledJob(projectId, target.id!);
      await refreshStatus();
      setNotice(`已收口「${target.title || target.recordId}」的待核对异常，本轮不再重发。`);
    });
  }
  function dismissAllReviewJobs(targets: ZhifaActiveJob[]) {
    if (!projectId) return;
    const valid = targets.filter(target => Boolean(target.id));
    if (!valid.length) {
      setError("当前待核对异常缺少排期编号，请刷新后核对。");
      return;
    }
    setConfirm({
      label: "批量收口待核对异常",
      actionLabel: `确认收口 (${valid.length})`,
      description: `将一次性收口当前 ${valid.length} 条待核对异常，本轮不再重发。请先确认这些笔记已在平台发布，或本轮暂不补发。`,
      run: async () => {
        let okCount = 0;
        const failures: string[] = [];
        for (const item of valid) {
          try {
            await api.cancelZhifaScheduledJob(projectId, item.id!);
            okCount += 1;
          } catch (cause) {
            failures.push(`「${item.title || item.recordId}」${cause instanceof Error ? cause.message : String(cause)}`);
          }
        }
        await refreshStatus();
        if (failures.length && !okCount) {
          setError(`批量收口失败：${failures.slice(0, 2).join("；")}`);
        } else if (failures.length) {
          setError(`已收口 ${okCount} 条待核对异常，${failures.length} 条未能收口：${failures.slice(0, 2).join("；")}`);
        } else {
          setNotice(`已批量收口 ${okCount} 条待核对异常，本轮不再重发。`);
        }
      },
    });
  }
  return { status, stageLabel, busy, configured, notes, controls, renderSingleBar, activeTaskBanner, feedback, overviewPreview, recordsMain, recordsPreview, sourceControls, scanTable, notePreview, importReport, retryReviewJob, retryAllReviewJobs, dismissReviewJob, dismissAllReviewJobs, clearSelected: () => workspace.update({ selectedNoteKey: "" }) };
}
