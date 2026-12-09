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
  const [selectedDay, setSelectedDay] = useState<string>("all");
  const [showAllLogs, setShowAllLogs] = useState(false);

  const now = Date.now();
  const todayKey = beijingDayKey(now);
  const tomorrowKey = beijingDayKey(now + DAY_MS);

  const tasks: ZhifaScheduledTask[] = scheduler?.scheduledTasks ?? [];
  const totalCount = scheduler?.scheduledCount ?? tasks.length;

  const activeJobs: ZhifaActiveJob[] = useMemo(() => {
    if (scheduler?.activeJobs?.length) return scheduler.activeJobs;
    const cp = scheduler?.currentProgress;
    if (cp && cp.stage && cp.stage !== "idle") {
      return [
        {
          recordId: cp.recordId || "active",
          title: cp.title || "当前任务",
          account: cp.account,
          platform: cp.platform,
          phase: cp.stage === "failed" || cp.stage === "review" ? "review" : cp.stage === "publishing" ? "running" : "following",
          message: cp.detail,
        },
      ];
    }
    return [];
  }, [scheduler?.activeJobs, scheduler?.currentProgress]);

  const runningCount = activeJobs.filter(job => job.phase === "running" || job.phase === "publishing").length;
  const followingCount = activeJobs.filter(job => job.phase === "following" || job.phase === "checking").length;
  const reviewCount = scheduler?.reviewCount ?? activeJobs.filter(job => job.phase === "review").length;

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

  const accountFilteredTasks = useMemo(
    () =>
      effectiveAccount === "all"
        ? tasks
        : tasks.filter(task => (task.account?.trim() || "未标记账号") === effectiveAccount),
    [tasks, effectiveAccount],
  );

  // 按北京自然日汇总柱状图（含中间空白日期以便一眼看出断档）
  const dailyChart = useMemo(() => {
    const counts = new Map<string, number>();
    let minDay = todayKey;
    let maxDay = todayKey;
    for (const task of accountFilteredTasks) {
      const key = beijingDayKey(task.publishTime);
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (key < minDay) minDay = key;
      if (key > maxDay) maxDay = key;
    }
    if (!accountFilteredTasks.length) return [];
    const startMs = Date.parse(`${minDay}T00:00:00+08:00`);
    const endMs = Date.parse(`${maxDay}T00:00:00+08:00`);
    const spanDays = Math.min(21, Math.max(1, Math.round((endMs - startMs) / DAY_MS) + 1));
    const points: { dayKey: string; count: number }[] = [];
    for (let i = 0; i < spanDays; i++) {
      const key = beijingDayKey(startMs + i * DAY_MS);
      points.push({ dayKey: key, count: counts.get(key) ?? 0 });
    }
    return points;
  }, [accountFilteredTasks, todayKey]);

  const maxDailyCount = Math.max(1, ...dailyChart.map(p => p.count));
  const todayCount = tasks.filter(t => beijingDayKey(t.publishTime) === todayKey).length;
  const tomorrowCount = tasks.filter(t => beijingDayKey(t.publishTime) === tomorrowKey).length;
  const namedAccountCount = accountStats.filter(a => a.name !== "未标记账号").length;

  const visibleTasks = useMemo(
    () =>
      selectedDay === "all"
        ? accountFilteredTasks
        : accountFilteredTasks.filter(task => beijingDayKey(task.publishTime) === selectedDay),
    [accountFilteredTasks, selectedDay],
  );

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
  const filteredLogs = useMemo(
    () => (showAllLogs ? allLogs : allLogs.filter(log => !isHeartbeatLog(log.message))),
    [allLogs, showAllLogs],
  );
  const hiddenHeartbeatCount = allLogs.length - allLogs.filter(log => !isHeartbeatLog(log.message)).length;
  const maxAccountCount = Math.max(1, ...accountStats.map(a => a.count));

  return (
    <div className="feedback-dashboard zf-dashboard" aria-label="发布排期看板">
      {/* 1. 顶部 4 张概况大数字卡片 */}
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
          <strong>{activeJobs.length.toLocaleString("zh-CN")}</strong>
          <small>
            {activeJobs.length ? `正在发 ${runningCount} · 等回执 ${followingCount}` : "当前空闲"}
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

      {/* 2. 多条处理中 / 等回执 / 待核对智能横幅（空闲自动隐藏） */}
      {activeJobs.length > 0 && (
        <section className="feedback-dashboard__chart zf-active-section" aria-label="当前处理进度">
          <div className="feedback-dashboard__heading">
            <h4>当前处理进度</h4>
            <span>发笔记串行执行，等待平台回执可同时有多条</span>
          </div>
          <ul className="zf-active-list">
            {activeJobs.map(job => {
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

      <div className="feedback-dashboard__charts">
        {/* 3. 未来排期节奏按日柱状图（对齐「账号数据 → 发布数量」） */}
        <section className="feedback-dashboard__chart feedback-dashboard__wide" aria-label="排期节奏">
          <div className="feedback-dashboard__heading">
            <h4>未来排期节奏</h4>
            <span>
              按日 · 北京时间（点击柱子可筛选当天）
              {selectedDay !== "all" && (
                <>
                  {" · "}
                  <button type="button" className="zf-inline-reset" onClick={() => setSelectedDay("all")}>
                    查看全部日期
                  </button>
                </>
              )}
            </span>
          </div>
          {dailyChart.length ? (
            <>
              <div className="feedback-dashboard__columns zf-daily-columns" role="list" aria-label="每日待发布数量">
                {dailyChart.map(point => {
                  const active = selectedDay === point.dayKey;
                  const pctHeight = point.count > 0 ? Math.max(8, (point.count / maxDailyCount) * 100) : 0;
                  return (
                    <button
                      type="button"
                      key={point.dayKey}
                      role="listitem"
                      aria-pressed={active}
                      className={`feedback-dashboard__column zf-daily-col${active ? " is-selected" : ""}${point.count === 0 ? " is-zero" : ""}`}
                      onClick={() => setSelectedDay(current => (current === point.dayKey ? "all" : point.dayKey))}
                      title={`${point.dayKey}：${point.count} 条待发布`}
                    >
                      <span className="feedback-dashboard__column-value">{point.count || ""}</span>
                      <span className="feedback-dashboard__column-track">
                        <i style={{ height: `${pctHeight}%` }} />
                      </span>
                      <span className="zf-daily-tick">{shortDayTick(point.dayKey)}</span>
                    </button>
                  );
                })}
              </div>
            </>
          ) : (
            <p className="feedback-dashboard__empty">当前没有排队中的笔记。</p>
          )}
        </section>

        {/* 4. 左账号分布 + 右按日期分组时间轴（对齐「账号数据 → 选题表现与变化」） */}
        <section className="feedback-dashboard__chart feedback-dashboard__wide" aria-label="账号排期分布与时间轴">
          <div className="feedback-dashboard__heading">
            <h4>排期明细与账号分布</h4>
            <span>
              {effectiveAccount === "all" ? "全部账号" : effectiveAccount}
              {selectedDay !== "all" ? ` · ${beijingDayLabel(selectedDay, todayKey, tomorrowKey)}` : ""}
              {` · 共 ${visibleTasks.length} 条`}
            </span>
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
              <div className="zf-timeline-pane">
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

        {/* 5. 最近发布记录（默认过滤心跳噪声，结构化标签展示） */}
        <section className="feedback-dashboard__chart feedback-dashboard__wide" aria-label="最近发布记录">
          <div className="feedback-dashboard__heading">
            <h4>最近发布记录</h4>
            <span>
              {hiddenHeartbeatCount > 0 && (
                <button type="button" className="zf-inline-reset" onClick={() => setShowAllLogs(v => !v)}>
                  {showAllLogs ? "隐藏定时检查心跳" : `显示全部日志（已折叠 ${hiddenHeartbeatCount} 条心跳）`}
                </button>
              )}
            </span>
          </div>
          {filteredLogs.length ? (
            <ul className="zf-log-list">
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
            <p className="zf-intro">最近还没有发布记录。</p>
          )}
        </section>
      </div>
    </div>
  );
}
