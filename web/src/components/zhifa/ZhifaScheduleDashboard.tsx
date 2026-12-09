import { useMemo, useState } from "react";
import type { ZhifaActiveJob, ZhifaScheduledTask, ZhifaSchedulerStatus } from "@core/zhifa-integration-types.js";

const DAY_MS = 86_400_000;
const BJ_OFFSET_MS = 8 * 3_600_000;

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
  return /定时检查完成|尚未到点|暂无到期|无待发任务|心跳|轮询完成/.test(message);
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

function logBadge(level: string, message: string): { label: string; tone: "ok" | "error" | "info" | "muted" } {
  if (level === "error" || /失败|异常|拦截|过期|未通过/.test(message)) return { label: "失败", tone: "error" };
  if (/发布成功|已完成|已发布/.test(message)) return { label: "成功", tone: "ok" };
  if (/已提交|发布中|补发|回执|正在/.test(message)) return { label: "进行中", tone: "info" };
  return { label: "系统", tone: "muted" };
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
}: {
  scheduler?: ZhifaSchedulerStatus;
}) {
  const [selectedAccount, setSelectedAccount] = useState("all");
  const [dayBucket, setDayBucket] = useState<"all" | "today" | "tomorrow" | "later">("all");
  const [logGroup, setLogGroup] = useState<"all" | "ok" | "info" | "error">("all");
  const [showAllLogs, setShowAllLogs] = useState(false);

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

  // 右侧按日期分组时间轴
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
  const baseLogs = useMemo(
    () => (showAllLogs ? allLogs : allLogs.filter(log => !isHeartbeatLog(log.message))),
    [allLogs, showAllLogs],
  );
  const logCounts = useMemo(() => {
    let ok = 0;
    let info = 0;
    let error = 0;
    for (const log of baseLogs) {
      const tone = logBadge(log.level, log.message).tone;
      if (tone === "ok") ok += 1;
      else if (tone === "info") info += 1;
      else if (tone === "error") error += 1;
    }
    return { all: baseLogs.length, ok, info, error };
  }, [baseLogs]);
  const filteredLogs = useMemo(
    () =>
      logGroup === "all"
        ? baseLogs
        : baseLogs.filter(log => logBadge(log.level, log.message).tone === logGroup),
    [baseLogs, logGroup],
  );
  const hiddenHeartbeatCount = allLogs.length - allLogs.filter(log => !isHeartbeatLog(log.message)).length;
  const maxAccountCount = Math.max(1, ...accountStats.map(a => a.count));

  return (
    <div className="feedback-dashboard zf-dashboard" aria-label="发布排期看板">
      {/* 1. 顶部 4 张概况大数字卡片（固定置顶） */}
      <div className="feedback-dashboard__cards zf-dashboard__cards">
        <div className="feedback-dashboard__stat">
          <span>待发布笔记</span>
          <strong>{totalCount.toLocaleString("zh-CN")}</strong>
          <small>
            今天 {todayCount} 条 · 明天 {tomorrowCount} 条
          </small>
        </div>
        <div className="feedback-dashboard__stat">
          <span>处理中 / 等回执</span>
          <strong>{processingJobs.length.toLocaleString("zh-CN")}</strong>
          <small>
            {processingJobs.length ? `正在发 ${runningCount} · 等回执 ${followingCount}` : "当前空闲"}
          </small>
        </div>
        <div className="feedback-dashboard__stat">
          <span>排期账号</span>
          <strong>{(namedAccountCount || accountStats.length).toLocaleString("zh-CN")}</strong>
          <small>{namedAccountCount ? "个待发布账号" : "加载账号明细中"}</small>
        </div>
        <div className={`feedback-dashboard__stat${reviewCount > 0 ? " zf-stat--warn" : ""}`}>
          <span>待核对异常</span>
          <strong>{reviewCount.toLocaleString("zh-CN")}</strong>
          <small>{reviewCount > 0 ? "需核对原发布回执" : "当前运行正常"}</small>
        </div>
      </div>

      {/* 2. 多条处理中 / 等回执进度横幅（固定高度组内滚动，空闲自动隐藏） */}
      {processingJobs.length > 0 && (
        <section className="feedback-dashboard__chart zf-active-section zf-fixed-band" aria-label="当前处理进度">
          <div className="feedback-dashboard__heading">
            <h4>当前处理进度（{processingJobs.length} 条）</h4>
            <span>发笔记串行执行，等回执可多条并行 · 组内滚动查看</span>
          </div>
          <ul className="zf-active-list">
            {processingJobs.map(job => {
              const info = phaseInfo(job.phase);
              return (
                <li key={`${job.recordId}:${job.phase}`} className={`zf-active-row zf-active-row--${info.tone}`}>
                  <span className={`zf-badge zf-badge--${info.tone}`}>{info.label}</span>
                  {job.account && <span className="zf-account-tag">{job.account}</span>}
                  <span className="zf-active-row__title">{job.title || job.recordId}</span>
                  {job.message && <small className="zf-active-row__msg">{job.message}</small>}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* 2b. 待核对异常区（固定高度组内滚动，仅展示真实需核对异常） */}
      {reviewJobs.length > 0 && (
        <section className="feedback-dashboard__chart zf-review-section zf-fixed-band" aria-label="待核对异常">
          <div className="feedback-dashboard__heading">
            <h4>待核对异常（{reviewJobs.length} 条）</h4>
            <span>请核对原平台状态 · 组内滚动查看</span>
          </div>
          <ul className="zf-active-list">
            {reviewJobs.map(job => (
              <li key={`${job.recordId}:review`} className="zf-active-row zf-active-row--review">
                <span className="zf-badge zf-badge--review">待核对</span>
                {job.account && <span className="zf-account-tag">{job.account}</span>}
                <span className="zf-active-row__title">{job.title || job.recordId}</span>
                {job.message && <small className="zf-active-row__msg">{job.message}</small>}
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="zf-dashboard__panels">
        {/* 3. 左账号分布 + 右按日期分组时间轴（固定区域，左右各自组内独立滚动） */}
        <section className="feedback-dashboard__chart zf-panel zf-panel--schedule" aria-label="账号排期分布与时间轴">
          <div className="feedback-dashboard__heading zf-panel__head">
            <div className="zf-panel__title-group">
              <h4>排期明细与账号分布</h4>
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
            <div className="feedback-topics__layout">
              <div className="feedback-topics__list">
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
              <div key={`${effectiveAccount}:${dayBucket}`} className="zf-timeline-pane">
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
                          return (
                            <li key={`${task.recordId}:${task.publishTime}`} className="zf-timeline-row">
                              <span className="zf-timeline-time">{beijingClock(task.publishTime)}</span>
                              {task.account && <span className="zf-account-tag">{task.account}</span>}
                              <span className="zf-timeline-title">{task.title || task.recordId}</span>
                              {soon && <span className="zf-soon-tag">{soon}</span>}
                            </li>
                          );
                        })}
                      </ol>
                    </div>
                  ))
                ) : (
                  <p className="zf-intro">当前筛选条件下没有待发布笔记。</p>
                )}
              </div>
            </div>
          ) : (
            <p className="zf-intro">{scheduler ? "当前没有排队中的笔记。" : "正在读取排队列表…"}</p>
          )}
        </section>

        {/* 4. 最近发布记录（固定卡片组内滚动，按状态分组筛选） */}
        <section className="feedback-dashboard__chart zf-panel zf-panel--logs" aria-label="最近发布记录">
          <div className="feedback-dashboard__heading zf-panel__head">
            <div className="zf-panel__title-group">
              <h4>最近发布记录</h4>
              {hiddenHeartbeatCount > 0 && (
                <button type="button" className="zf-inline-reset" onClick={() => setShowAllLogs(v => !v)}>
                  {showAllLogs ? "隐藏心跳" : `含 ${hiddenHeartbeatCount} 条已折叠心跳`}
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
            <ul key={`${logGroup}:${showAllLogs}`} className="zf-log-list">
              {filteredLogs.map((log, idx) => {
                const badge = logBadge(log.level, log.message);
                return (
                  <li key={idx} className="zf-log-row">
                    <span className="zf-activity-time">{logTime(log.time || log.timestamp)}</span>
                    <span className={`zf-badge zf-badge--${badge.tone}`}>{badge.label}</span>
                    <span className="zf-log-msg">{log.message}</span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="zf-intro">当前分组下暂无发布记录。</p>
          )}
        </section>
      </div>
    </div>
  );
}
