import { useMemo, useState } from "react";
import type { ZhifaActiveJob, ZhifaScheduledTask, ZhifaSchedulerStatus } from "@core/zhifa-integration-types.js";

const DAY_MS = 86_400_000;
const BJ_OFFSET_MS = 8 * 3_600_000;

type RawLog = ZhifaSchedulerStatus["recentLogs"][number];
type BadgeTone = "ok" | "error" | "info" | "muted";
type LogDetailItem = {
  time?: string;
  message: string;
  badge: { label: string; tone: BadgeTone };
};
type LogRowItem = {
  key: string;
  time?: string;
  message: string;
  badge: { label: string; tone: BadgeTone };
  mergedCount: number;
  details?: LogDetailItem[];
};

function beijingDayKey(ms: number): string {
  const d = new Date(ms + BJ_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function beijingClock(ms: number): string {
  const d = new Date(ms + BJ_OFFSET_MS);
  const h = String(d.getUTCHours()).padStart(2, "0");
  const m = String(d.getUTCMinutes()).padStart(2, "0");
  return `${h}:${m}`;
}

function beijingDayLabel(dayKey: string, todayKey: string, tomorrowKey: string): string {
  const [, m, d] = dayKey.split("-");
  const md = `${Number(m)}月${Number(d)}日`;
  if (dayKey === todayKey) return `今天 · ${md}`;
  if (dayKey === tomorrowKey) return `明天 · ${md}`;
  return md;
}

function shortDayTick(dayKey: string): string {
  return dayKey.slice(5);
}

function platformText(platform?: string): string {
  if (!platform) return "";
  if (platform === "xiaohongshu" || platform === "xhs") return "小红书";
  if (platform === "douyin") return "抖音";
  return platform;
}

function phaseInfo(phase: string): { label: string; tone: "running" | "following" | "review" } {
  if (phase === "running" || phase === "publishing") return { label: "正在提交", tone: "running" };
  if (phase === "review" || phase === "failed") return { label: "待核对", tone: "review" };
  return { label: "等平台回执", tone: "following" };
}

function soonBadge(remainingMs: number): string | null {
  if (remainingMs <= 0) return "即将发出";
  const mins = Math.ceil(remainingMs / 60_000);
  if (mins <= 60) return `${mins} 分钟后`;
  return null;
}

function isHeartbeatLog(message: string): boolean {
  return /定时检查完成|飞书排期扫描完成|排期扫描完成|尚未到点|暂无到期|无待发任务|心跳|轮询完成/.test(message);
}

function isClosedLog(message: string): boolean {
  return /已取消排期|已自动收口|已人工核对收口|已自动结束排期/.test(message);
}

function isObsoleteFeishuSnapshot(message?: string): boolean {
  if (!message) return false;
  return (
    message.includes("飞书原记录已删除或移出当前数据表") ||
    message.includes("飞书原记录已不存在") ||
    message.includes("飞书排期时间已调整，请重新扫描排期") ||
    message.includes("飞书该条已标记发布") ||
    message.includes("飞书发布账号已变更，请重新扫描排期") ||
    message.includes("飞书标题已修改，请重新扫描排期") ||
    message.includes("飞书原图文内容或附件已更新，请重新扫描排期") ||
    message.includes("飞书原图文渠道或类型已变更，请重新扫描排期")
  );
}

function logBadge(level: string, message: string): { label: string; tone: BadgeTone } {
  if (isClosedLog(message)) return { label: "已收口", tone: "muted" };
  if (level === "error" || /失败|异常|拦截|过期|未通过|待核对|暂无法|出错/.test(message)) {
    return { label: "失败", tone: "error" };
  }
  if (/发布成功|已完成|已发布/.test(message)) return { label: "成功", tone: "ok" };
  if (/已提交|发布中|补发|回执|正在|已受理|仍在处理|已进入排期|已更新原队列/.test(message)) {
    return { label: "进行中", tone: "info" };
  }
  return { label: "系统", tone: "muted" };
}

function extractLogNoteKey(message: string): string | null {
  const quoted = message.match(/《([^》]+)》/);
  if (quoted?.[1]?.trim()) return quoted[1].trim();
  const queued = message.match(/^(.+?)\s*·\s*(?:已进入排期|飞书改期)/);
  if (queued?.[1]?.trim()) return queued[1].trim();
  return null;
}

function isTerminalBadge(badge: { label: string; tone: BadgeTone }, message: string): boolean {
  return badge.tone === "ok" || badge.tone === "error" || isClosedLog(message);
}

function buildDisplayLogs(logs: RawLog[], activeTitleSet: Set<string>, includeSystemScan: boolean): { items: LogRowItem[]; hiddenScanCount: number } {
  let hiddenScanCount = 0;
  const visibleLogs: RawLog[] = [];
  for (const log of logs) {
    if (isHeartbeatLog(log.message)) {
      hiddenScanCount += 1;
      if (!includeSystemScan) continue;
    }
    visibleLogs.push(log);
  }

  type Group = {
    key: string;
    noteKey: string | null;
    entries: Array<{ log: RawLog; badge: { label: string; tone: BadgeTone } }>;
  };
  const groups: Group[] = [];
  const noteGroupMap = new Map<string, Group>();

  visibleLogs.forEach((log, idx) => {
    const badge = logBadge(log.level, log.message);
    const noteKey = extractLogNoteKey(log.message);
    if (!noteKey) {
      groups.push({ key: `sys:${idx}`, noteKey: null, entries: [{ log, badge }] });
      return;
    }
    const existing = noteGroupMap.get(noteKey);
    if (existing) {
      existing.entries.push({ log, badge });
    } else {
      const group: Group = { key: `note:${noteKey}`, noteKey, entries: [{ log, badge }] };
      noteGroupMap.set(noteKey, group);
      groups.push(group);
    }
  });

  const items = groups.map(group => {
    // 日志默认倒序（最新在前），优先取最新一条终态；无终态时取最新一条过程日志
    const terminal = group.entries.find(item => isTerminalBadge(item.badge, item.log.message));
    const latest = group.entries[0]!;
    const chosen = terminal ?? latest;
    let badge = chosen.badge;
    if (!terminal && badge.tone === "info" && group.noteKey && !activeTitleSet.has(group.noteKey)) {
      badge = { label: "历史", tone: "muted" };
    }
    return {
      key: group.key,
      time: chosen.log.time || chosen.log.timestamp,
      message: chosen.log.message,
      badge,
      mergedCount: group.entries.length,
      details: group.entries.length > 1
        ? group.entries.map(entry => ({
            time: entry.log.time || entry.log.timestamp,
            message: entry.log.message,
            badge: entry.badge,
          }))
        : undefined,
    };
  });

  return { items, hiddenScanCount };
}

function logTime(raw?: string): string {
  if (!raw) return "";
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return raw;
  const today = beijingDayKey(Date.now());
  const key = beijingDayKey(ms);
  return key === today ? beijingClock(ms) : `${shortDayTick(key)} ${beijingClock(ms)}`;
}

export function ZhifaScheduleDashboard({
  scheduler,
  onRetryReview,
  onRetryAllReview,
  retryDisabled,
  onDismissReview,
  onDismissAllReview,
}: {
  scheduler?: ZhifaSchedulerStatus;
  onRetryReview?: (job: ZhifaActiveJob) => void;
  onRetryAllReview?: (jobs: ZhifaActiveJob[]) => void;
  retryDisabled?: boolean;
  onDismissReview?: (job: ZhifaActiveJob) => Promise<void> | void;
  onDismissAllReview?: (jobs: ZhifaActiveJob[]) => void;
}) {
  const [selectedAccount, setSelectedAccount] = useState("all");
  const [dayBucket, setDayBucket] = useState<"all" | "today" | "tomorrow" | "later">("all");
  const [logGroup, setLogGroup] = useState<"all" | "ok" | "info" | "error">("all");
  const [showSystemScan, setShowSystemScan] = useState(false);
  const [expandedLogKeys, setExpandedLogKeys] = useState<Record<string, boolean>>({});
  const [dismissingKey, setDismissingKey] = useState<string | null>(null);

  const now = Date.now();
  const todayKey = beijingDayKey(now);
  const tomorrowKey = beijingDayKey(now + DAY_MS);

  const tasks: ZhifaScheduledTask[] = scheduler?.scheduledTasks ?? [];
  const totalCount = scheduler?.scheduledCount ?? tasks.length;

  const activeJobs: ZhifaActiveJob[] = useMemo(() => {
    const raw: ZhifaActiveJob[] = scheduler?.activeJobs?.length
      ? scheduler.activeJobs
      : (() => {
          const cp = scheduler?.currentProgress;
          if (cp && cp.stage && cp.stage !== "idle") {
            return [
              {
                recordId: cp.recordId || "active",
                title: cp.title || "当前任务",
                account: cp.account,
                platform: cp.platform,
                phase:
                  cp.stage === "failed" || cp.stage === "review"
                    ? "review"
                    : cp.stage === "publishing"
                      ? "running"
                      : "following",
                message: cp.detail,
              },
            ];
          }
          return [];
        })();
    return raw.filter(job => !(job.phase === "review" && isObsoleteFeishuSnapshot(job.message)));
  }, [scheduler?.activeJobs, scheduler?.currentProgress]);

  const processingJobs = useMemo(
    () => activeJobs.filter(job => job.phase !== "review" && job.phase !== "failed"),
    [activeJobs],
  );
  const reviewJobs = useMemo(
    () => activeJobs.filter(job => job.phase === "review" || job.phase === "failed"),
    [activeJobs],
  );
  const runningCount = processingJobs.filter(job => job.phase === "running" || job.phase === "publishing").length;
  const followingCount = processingJobs.length - runningCount;
  const reviewCount = reviewJobs.length;

  const activeTitleSet = useMemo(() => {
    const set = new Set<string>();
    for (const job of processingJobs) {
      if (job.title?.trim()) set.add(job.title.trim());
    }
    for (const task of tasks) {
      if (task.title?.trim()) set.add(task.title.trim());
    }
    return set;
  }, [processingJobs, tasks]);

  // 按账号统计待发布分布
  const accountStats = useMemo(() => {
    const map = new Map<string, { name: string; count: number; platform: string }>();
    for (const task of tasks) {
      const name = task.account?.trim() || "未标记账号";
      const prev = map.get(name);
      if (prev) {
        prev.count += 1;
      } else {
        map.set(name, { name, count: 1, platform: platformText(task.platform) });
      }
    }
    return [...map.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "zh-CN"));
  }, [tasks]);

  const effectiveAccount =
    selectedAccount === "all" || accountStats.some(a => a.name === selectedAccount) ? selectedAccount : "all";

  const accountTasks = useMemo(
    () =>
      effectiveAccount === "all"
        ? tasks
        : tasks.filter(task => (task.account?.trim() || "未标记账号") === effectiveAccount),
    [tasks, effectiveAccount],
  );

  const accountTodayCount = accountTasks.filter(t => beijingDayKey(t.publishTime) === todayKey).length;
  const accountTomorrowCount = accountTasks.filter(t => beijingDayKey(t.publishTime) === tomorrowKey).length;
  const accountLaterCount = accountTasks.length - accountTodayCount - accountTomorrowCount;

  const visibleTasks = useMemo(() => {
    if (dayBucket === "all") return accountTasks;
    return accountTasks.filter(task => {
      const key = beijingDayKey(task.publishTime);
      if (dayBucket === "today") return key === todayKey;
      if (dayBucket === "tomorrow") return key === tomorrowKey;
      return key !== todayKey && key !== tomorrowKey;
    });
  }, [accountTasks, dayBucket, todayKey, tomorrowKey]);

  const todayCount = tasks.filter(t => beijingDayKey(t.publishTime) === todayKey).length;
  const tomorrowCount = tasks.filter(t => beijingDayKey(t.publishTime) === tomorrowKey).length;
  const namedAccountCount = accountStats.filter(a => a.name !== "未标记账号").length;
  const accountSummaryLoading = !scheduler || (scheduler.scheduledTasks === undefined && totalCount > 0);
  const accountSummaryValue = accountSummaryLoading ? "—" : namedAccountCount.toLocaleString("zh-CN");
  const accountSummaryUnit = accountSummaryLoading
    ? "加载中"
    : namedAccountCount > 0
      ? "个"
      : tasks.length === 0
        ? "暂无排期"
        : "未识别账号";

  function nextCheckLabel(nextCheckAt?: number | null, publishTime?: number, phase?: string): string | null {
    if (!nextCheckAt || !Number.isFinite(nextCheckAt)) return null;
    if (phase === "review" || phase === "failed" || phase === "running" || phase === "publishing") return null;
    const baseline = Math.max(now, publishTime ?? 0);
    if (nextCheckAt <= baseline) return null;
    const key = beijingDayKey(nextCheckAt);
    const timeText = key === todayKey ? beijingClock(nextCheckAt) : `${shortDayTick(key)} ${beijingClock(nextCheckAt)}`;
    return `下次检查 ${timeText}`;
  }

  // 右上按日期分组时间轴
  const dayGroups = useMemo(() => {
    const map = new Map<string, ZhifaScheduledTask[]>();
    for (const task of visibleTasks) {
      const key = beijingDayKey(task.publishTime);
      const list = map.get(key);
      if (list) list.push(task);
      else map.set(key, [task]);
    }
    return [...map.entries()];
  }, [visibleTasks]);

  const allLogs = scheduler?.recentLogs ?? [];
  const { items: displayLogs, hiddenScanCount } = useMemo(
    () => buildDisplayLogs(allLogs, activeTitleSet, showSystemScan),
    [allLogs, activeTitleSet, showSystemScan],
  );

  const logCounts = useMemo(() => {
    let ok = 0;
    let info = 0;
    let error = 0;
    for (const log of displayLogs) {
      if (log.badge.tone === "ok") ok += 1;
      else if (log.badge.tone === "info") info += 1;
      else if (log.badge.tone === "error") error += 1;
    }
    return { all: displayLogs.length, ok, info, error };
  }, [displayLogs]);

  const filteredLogs = useMemo(
    () => (logGroup === "all" ? displayLogs : displayLogs.filter(log => log.badge.tone === logGroup)),
    [displayLogs, logGroup],
  );

  const maxAccountCount = Math.max(1, ...accountStats.map(a => a.count));

  async function handleDismissReview(job: ZhifaActiveJob) {
    if (!onDismissReview) return;
    const key = job.id || job.recordId;
    setDismissingKey(key);
    try {
      await onDismissReview(job);
    } finally {
      setDismissingKey(current => (current === key ? null : current));
    }
  }

  return (
    <div className="feedback-dashboard zf-dashboard" aria-label="发布排期看板">
      {/* 顶部 4 张概况大数字卡片（重要数字置顶，无框柔影） */}
      <div className="feedback-dashboard__cards zf-dashboard__cards">
        <div className="feedback-dashboard__stat">
          <strong className="feedback-dashboard__value">{totalCount.toLocaleString("zh-CN")}</strong>
          <div className="feedback-dashboard__stat-meta">
            <span>待发布笔记</span>
            <small>今 {todayCount} · 明 {tomorrowCount}</small>
          </div>
        </div>
        <div className="feedback-dashboard__stat">
          <strong className="feedback-dashboard__value">{processingJobs.length.toLocaleString("zh-CN")}</strong>
          <div className="feedback-dashboard__stat-meta">
            <span>处理中</span>
            <small>{processingJobs.length ? `发 ${runningCount} · 等 ${followingCount}` : "空闲"}</small>
          </div>
        </div>
        <div className="feedback-dashboard__stat">
          <strong className="feedback-dashboard__value">{accountSummaryValue}</strong>
          <div className="feedback-dashboard__stat-meta">
            <span>排期账号</span>
            <small>{accountSummaryUnit}</small>
          </div>
        </div>
        <div className={`feedback-dashboard__stat${reviewCount > 0 ? " zf-stat--warn" : ""}`}>
          <strong className="feedback-dashboard__value">{reviewCount.toLocaleString("zh-CN")}</strong>
          <div className="feedback-dashboard__stat-meta">
            <span>待核对异常</span>
            <small>{reviewCount > 0 ? "需核对" : "正常"}</small>
          </div>
        </div>
      </div>

      {/* 下方 2×2 四宫格主区（左右 4:6，固定在一屏内，每格内部独立滚动） */}
      <div className="zf-dashboard__grid">
        {/* 左上（40%）：账号分布 */}
        <section className="feedback-dashboard__chart zf-panel zf-panel--accounts" aria-label="账号分布">
          <div className="feedback-dashboard__heading zf-panel__head">
            <div className="zf-panel__title-group">
              <h4>账号分布</h4>
              <span className="zf-panel__meta">
                {accountStats.length} 个账号 · {tasks.length} 条
              </span>
            </div>
            {effectiveAccount !== "all" && (
              <button type="button" className="zf-inline-reset" onClick={() => setSelectedAccount("all")}>
                查看全部
              </button>
            )}
          </div>
          {tasks.length ? (
            <div className="zf-panel__body feedback-topics__list">
              <ul className="feedback-dashboard__bars">
                <li>
                  <button
                    type="button"
                    aria-pressed={effectiveAccount === "all"}
                    onClick={() => setSelectedAccount("all")}
                  >
                    全部账号
                    <small>{accountStats.length} 个账号</small>
                  </button>
                  <strong>{tasks.length} 条</strong>
                  <span className="feedback-dashboard__track" aria-hidden="true">
                    <span style={{ width: "100%" }} />
                  </span>
                </li>
                {accountStats.map(acc => (
                  <li key={acc.name}>
                    <button
                      type="button"
                      aria-pressed={effectiveAccount === acc.name}
                      onClick={() => setSelectedAccount(current => (current === acc.name ? "all" : acc.name))}
                    >
                      {acc.name}
                      {acc.platform && <small>{acc.platform}</small>}
                    </button>
                    <strong>{acc.count} 条</strong>
                    <span className="feedback-dashboard__track" aria-hidden="true">
                      <span style={{ width: `${(acc.count / maxAccountCount) * 100}%` }} />
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <div className="zf-panel__body zf-empty-placeholder">
              <p className="zf-empty-placeholder__title">
                {scheduler ? "当前没有排队中的账号" : "正在读取排期分布…"}
              </p>
              <span className="zf-empty-placeholder__hint">导入并排期笔记后，将按账号统计待发布分布</span>
            </div>
          )}
        </section>

        {/* 右上（60%）：排期明细时间轴 */}
        <section className="feedback-dashboard__chart zf-panel zf-panel--timeline" aria-label="排期明细">
          <div className="feedback-dashboard__heading zf-panel__head">
            <div className="zf-panel__title-group">
              <h4>排期明细</h4>
              <span className="zf-panel__meta">
                {effectiveAccount === "all" ? "全部账号" : effectiveAccount} · 共 {visibleTasks.length} 条
              </span>
            </div>
            <div className="zf-filter-pills" role="group" aria-label="按日期分组筛选">
              <button
                type="button"
                className={`zf-pill-btn${dayBucket === "all" ? " is-active" : ""}`}
                onClick={() => setDayBucket("all")}
              >
                全部 ({accountTasks.length})
              </button>
              <button
                type="button"
                className={`zf-pill-btn${dayBucket === "today" ? " is-active" : ""}`}
                onClick={() => setDayBucket("today")}
              >
                今天 ({accountTodayCount})
              </button>
              <button
                type="button"
                className={`zf-pill-btn${dayBucket === "tomorrow" ? " is-active" : ""}`}
                onClick={() => setDayBucket("tomorrow")}
              >
                明天 ({accountTomorrowCount})
              </button>
              {accountLaterCount > 0 && (
                <button
                  type="button"
                  className={`zf-pill-btn${dayBucket === "later" ? " is-active" : ""}`}
                  onClick={() => setDayBucket("later")}
                >
                  更晚 ({accountLaterCount})
                </button>
              )}
            </div>
          </div>
          {tasks.length ? (
            <div className="zf-panel__body zf-timeline-pane">
              {dayGroups.length ? (
                dayGroups.map(([dayKey, items]) => (
                  <div key={dayKey} className="zf-day-group">
                    <div className="zf-day-group__head">
                      <strong>{beijingDayLabel(dayKey, todayKey, tomorrowKey)}</strong>
                      <span>{items.length} 条</span>
                    </div>
                    <ol className="zf-timeline-list">
                      {items.map(task => {
                        const soon = soonBadge(task.remainingMs);
                        const nextCheck = nextCheckLabel(task.nextCheckAt, task.publishTime);
                        return (
                          <li key={`${task.recordId}:${task.publishTime}`} className="zf-timeline-row">
                            <span className="zf-timeline-time">{beijingClock(task.publishTime)}</span>
                            {task.account && <span className="zf-account-tag">{task.account}</span>}
                            {task.triggerMode === "manual" && <span className="zf-mode-tag">手动补发</span>}
                            <span className="zf-timeline-title">{task.title || task.recordId}</span>
                            {nextCheck && <span className="zf-next-tag">{nextCheck}</span>}
                            {soon && <span className="zf-soon-tag">{soon}</span>}
                          </li>
                        );
                      })}
                    </ol>
                  </div>
                ))
              ) : (
                <div className="zf-empty-placeholder">
                  <p className="zf-empty-placeholder__title">当前筛选条件下没有待发布笔记</p>
                  <span className="zf-empty-placeholder__hint">可切换上方日期或左侧账号查看其他排期</span>
                </div>
              )}
            </div>
          ) : (
            <div className="zf-panel__body zf-empty-placeholder">
              <p className="zf-empty-placeholder__title">
                {scheduler ? "当前没有排队中的笔记" : "正在读取排队列表…"}
              </p>
            </div>
          )}
        </section>

        {/* 左下（40%）：实时处理进度 + 待核对异常（固定占位，不引发页面跳动） */}
        <section className="feedback-dashboard__chart zf-panel zf-panel--status" aria-label="实时进度与待核对异常">
          <div className="feedback-dashboard__heading zf-panel__head">
            <div className="zf-panel__title-group">
              <h4>实时进度与待核对</h4>
              <span className="zf-panel__meta">
                {processingJobs.length || reviewJobs.length
                  ? `处理中 ${processingJobs.length} · 待核对 ${reviewJobs.length}`
                  : "当前空闲"}
              </span>
            </div>
          </div>
          <div className="zf-panel__body zf-status-pane">
            {processingJobs.length > 0 && (
              <div className="zf-status-group" aria-label="当前处理进度">
                <div className="zf-status-group__head">
                  <span>当前处理进度（{processingJobs.length}）</span>
                </div>
                <ul className="zf-active-list">
                  {processingJobs.map(job => {
                    const info = phaseInfo(job.phase);
                    const nextCheck = nextCheckLabel(job.nextCheckAt, job.publishTime, job.phase);
                    return (
                      <li key={`${job.id || job.recordId}:${job.phase}`} className={`zf-active-row zf-active-row--${info.tone}`}>
                        <span className={`zf-badge zf-badge--${info.tone}`}>{info.label}</span>
                        {job.account && <span className="zf-account-tag">{job.account}</span>}
                        {job.triggerMode && (
                          <span className="zf-mode-tag">{job.triggerMode === "manual" ? "手动补发" : "自动排期"}</span>
                        )}
                        <span className="zf-active-row__title">{job.title || job.recordId}</span>
                        {nextCheck && <span className="zf-next-tag">{nextCheck}</span>}
                        {job.message && <small className="zf-active-row__msg">{job.message}</small>}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            {reviewJobs.length > 0 && (
              <div className="zf-status-group zf-status-group--review" aria-label="待核对异常">
                <div className="zf-status-group__head">
                  <span>待核对异常（{reviewJobs.length}）</span>
                  {reviewJobs.length >= 2 && (onRetryAllReview || onDismissAllReview) && (
                    <span className="zf-review-actions">
                      {onRetryAllReview && reviewJobs.some(job => job.recordId && (job.platform === "xiaohongshu" || job.platform === "xhs" || job.platform === "douyin")) && (
                        <button
                          type="button"
                          className="zf-retry-btn"
                          disabled={Boolean(dismissingKey) || retryDisabled}
                          title="批量核对当前全部待核对异常，确认未发出后按原账号依次补发"
                          onClick={() => onRetryAllReview(reviewJobs)}
                        >
                          全部确认未发 · 补发
                        </button>
                      )}
                      {onDismissAllReview && reviewJobs.some(job => Boolean(job.id)) && (
                        <button
                          type="button"
                          className="zf-dismiss-btn"
                          disabled={Boolean(dismissingKey)}
                          title="一次性收口当前全部待核对异常，本轮不再重发"
                          onClick={() => onDismissAllReview(reviewJobs)}
                        >
                          全部已发布 · 收口
                        </button>
                      )}
                    </span>
                  )}
                </div>
                <ul className="zf-active-list">
                  {reviewJobs.map(job => {
                    const jobKey = job.id || job.recordId;
                    const busy = dismissingKey === jobKey;
                    const canRetry = Boolean(
                      onRetryReview &&
                        job.recordId &&
                        (job.platform === "xiaohongshu" || job.platform === "xhs" || job.platform === "douyin"),
                    );
                    const canDismiss = Boolean(onDismissReview && job.id);
                    return (
                      <li key={`${jobKey}:review`} className="zf-active-row zf-active-row--review">
                        <span className="zf-badge zf-badge--review">待核对</span>
                        {job.account && <span className="zf-account-tag">{job.account}</span>}
                        <span className="zf-active-row__title">{job.title || job.recordId}</span>
                        {(canRetry || canDismiss) && (
                          <span className="zf-review-actions">
                            {canRetry && (
                              <button
                                type="button"
                                className="zf-retry-btn"
                                disabled={busy || retryDisabled}
                                title="确认平台未发出，核对原任务后按原账号补发"
                                onClick={() => onRetryReview!(job)}
                              >
                                确认未发 · 补发
                              </button>
                            )}
                            {canDismiss && (
                              <button
                                type="button"
                                className="zf-dismiss-btn"
                                disabled={busy}
                                title="确认平台已发布或本轮不再发送，收口此异常并防重发"
                                onClick={() => void handleDismissReview(job)}
                              >
                                {busy ? "收口中…" : "已发布 · 收口"}
                              </button>
                            )}
                          </span>
                        )}
                        {job.message && <small className="zf-active-row__msg zf-active-row__msg--full">{job.message}</small>}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            {processingJobs.length === 0 && reviewJobs.length === 0 && (
              <div className="zf-empty-placeholder" role="status">
                <p className="zf-empty-placeholder__title">当前无执行中任务，暂无待核对异常</p>
                <span className="zf-empty-placeholder__hint">到达排期时间后，实时提交与平台回执进度会在此展示</span>
              </div>
            )}
          </div>
        </section>

        {/* 右下（60%）：最近发布记录 */}
        <section className="feedback-dashboard__chart zf-panel zf-panel--logs" aria-label="最近发布记录">
          <div className="feedback-dashboard__heading zf-panel__head">
            <div className="zf-panel__title-group">
              <h4>最近发布记录</h4>
              {hiddenScanCount > 0 && (
                <button
                  type="button"
                  className={`zf-inline-toggle${showSystemScan ? " is-active" : ""}`}
                  aria-pressed={showSystemScan}
                  onClick={() => setShowSystemScan(prev => !prev)}
                >
                  {showSystemScan ? "隐藏系统扫描" : `含系统扫描 (${hiddenScanCount})`}
                </button>
              )}
            </div>
            <div className="zf-filter-pills" role="group" aria-label="按状态分组筛选日志">
              <button
                type="button"
                className={`zf-pill-btn${logGroup === "all" ? " is-active" : ""}`}
                onClick={() => setLogGroup("all")}
              >
                全部 ({logCounts.all})
              </button>
              <button
                type="button"
                className={`zf-pill-btn${logGroup === "ok" ? " is-active" : ""}`}
                onClick={() => setLogGroup("ok")}
              >
                成功 ({logCounts.ok})
              </button>
              <button
                type="button"
                className={`zf-pill-btn${logGroup === "info" ? " is-active" : ""}`}
                onClick={() => setLogGroup("info")}
              >
                进行中 ({logCounts.info})
              </button>
              <button
                type="button"
                className={`zf-pill-btn${logGroup === "error" ? " is-active" : ""}`}
                onClick={() => setLogGroup("error")}
              >
                失败 ({logCounts.error})
              </button>
            </div>
          </div>
          {filteredLogs.length ? (
            <ul className="zf-panel__body zf-log-list">
              {filteredLogs.map(log => {
                const expanded = Boolean(expandedLogKeys[log.key]);
                return (
                  <li key={log.key} className={`zf-log-row${expanded ? " is-expanded" : ""}`}>
                    <div className="zf-log-row__main">
                      <span className="zf-activity-time">{logTime(log.time)}</span>
                      <span className={`zf-badge zf-badge--${log.badge.tone}`}>{log.badge.label}</span>
                      <span className="zf-log-msg">{log.message}</span>
                      {log.details && log.mergedCount > 1 && (
                        <button
                          type="button"
                          className="zf-log-merged"
                          aria-expanded={expanded}
                          title={`点击${expanded ? "收起" : "展开"}该任务 ${log.mergedCount} 条过程日志`}
                          onClick={() =>
                            setExpandedLogKeys(prev => ({ ...prev, [log.key]: !prev[log.key] }))
                          }
                        >
                          {log.mergedCount} 条{expanded ? " ▴" : " ▾"}
                        </button>
                      )}
                    </div>
                    {expanded && log.details && (
                      <ol className="zf-log-details" aria-label="任务过程明细">
                        {log.details.map((entry, idx) => (
                          <li key={`${log.key}:d:${idx}`} className="zf-log-detail-item">
                            <span className="zf-activity-time">{logTime(entry.time)}</span>
                            <span className={`zf-badge zf-badge--${entry.badge.tone}`}>{entry.badge.label}</span>
                            <span className="zf-log-msg">{entry.message}</span>
                          </li>
                        ))}
                      </ol>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="zf-panel__body zf-empty-placeholder">
              <p className="zf-empty-placeholder__title">
                {hiddenScanCount > 0 && !showSystemScan ? "暂无笔记发布动态" : "当前分组下暂无发布记录"}
              </p>
              {hiddenScanCount > 0 && !showSystemScan && (
                <span className="zf-empty-placeholder__hint">
                  已折叠 {hiddenScanCount} 条系统定时扫描记录，需要排障时可点击上方展开
                </span>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
