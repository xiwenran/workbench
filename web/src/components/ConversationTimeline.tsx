import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import MarkdownIt from "markdown-it";
import type { TimelineEntry, TimelineItem } from "../lib/conversation-timeline.js";
import { timelineItemText } from "../lib/conversation-timeline.js";
import { conversationSubtasks, subtaskIds, subtaskStatus, type ConversationSubtask } from "../lib/conversation-subtasks.js";

const TEXT_PREVIEW = 2400;
const OUTPUT_PREVIEW = 800;
// Raw HTML stays text. Images keep using the authenticated media/preview path.
const markdown = new MarkdownIt({ html: false, linkify: false, breaks: true }).disable("image");
const validateMarkdownLink = markdown.validateLink.bind(markdown);
// External links reuse the desktop document handler; local paths stay text.
markdown.validateLink = (url) => /^https?:\/\//i.test(url) && validateMarkdownLink(url);
markdown.renderer.rules.link_open = (tokens, index, options, _env, self) => {
  tokens[index].attrSet("target", "_blank");
  tokens[index].attrSet("rel", "noopener noreferrer");
  return self.renderToken(tokens, index, options);
};

function text(value: unknown): string { return typeof value === "string" ? value : ""; }
function activitySummary(value: string): string {
  let summary = value;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const actual = text((parsed as Record<string, unknown>).summary);
      if (actual.trim()) summary = actual;
    }
  } catch { /* 非 JSON 的工具正文继续按原文本展示。 */ }
  return summary.trim().split(/\r?\n/, 1)[0].slice(0, 120);
}
function reportedFailure(item: TimelineItem): boolean {
  const result = item.result && typeof item.result === "object" ? item.result as Record<string, unknown> : {};
  return item.success === false || item.isError === true || result.isError === true || result.success === false;
}
function routineCheck(entry: TimelineEntry): boolean {
  return entry.item.type === "hookRun" && ["completed", "running", "inProgress"].includes(text(entry.item.status)) && !needsAttention(entry.item);
}
function needsAttention(item: TimelineItem): boolean {
  return ["failed", "blocked", "declined", "error", "waitingForApproval", "waitingForUserInput"].includes(text(item.status)) || Boolean(item.failure || item.error) || reportedFailure(item) || typeof item.exitCode === "number" && item.exitCode !== 0;
}
const activity = (entry: TimelineEntry) => ["commandExecution", "mcpToolCall", "dynamicToolCall", "fileChange"].includes(entry.item.type);
function status(item: TimelineItem): string {
  if (item.type === "hookPrompt") return "";
  const value = text(item.status) || (item.failure || item.error ? "failed" : "");
  if (item.type === "hookRun") {
    const state = ({ running: "进行中", completed: "已完成", blocked: "已阻止", failed: "失败", error: "失败", stopped: "已停止" } as Record<string, string>)[value] ?? value;
    return [state, item.hookAssociation === "unmatchedStart" || item.hookAssociation === "unmatchedCompletion" ? "未关联" : ""].filter(Boolean).join(" · ");
  }
  const state = ({ inProgress: "进行中", running: "进行中", completed: "已结束", failed: "失败", error: "失败", declined: "已拒绝", interrupted: "已中断" } as Record<string, string>)[value] ?? value;
  return [state, reportedFailure(item) ? "工具报告失败" : "", typeof item.exitCode === "number" && item.exitCode !== 0 ? `退出码 ${item.exitCode}` : ""].filter(Boolean).join(" · ");
}
function label(item: TimelineItem): string {
  const labels: Record<string, string> = {
    userMessage: "你", agentMessage: "Codex", commandExecution: "命令", fileChange: "文件变更",
    mcpToolCall: "工具调用", dynamicToolCall: "工具调用", collabAgentToolCall: "协作动作",
    collabToolCall: "协作", subAgentActivity: "子任务进度", hostTask: "图言子任务", plan: "计划", turnPlan: "计划",
    diff: "变更摘要", turnDiff: "变更摘要", imageGeneration: "生成图片", imageView: "查看图片",
    reasoning: "思考摘要", reasoningSummary: "思考摘要", hookRun: "执行检查", hookPrompt: "执行检查提示", contextCompaction: "压缩上下文"
  };
  return labels[item.type] ?? item.type;
}
function title(item: TimelineItem): string {
  switch (item.type) {
    case "hookRun": {
      const eventName = text(item.eventName);
      const name = ({ preToolUse: "操作前检查", postToolUse: "操作后检查", userPromptSubmit: "输入检查", stop: "结束检查", sessionStart: "会话开始检查", sessionEnd: "会话结束检查" } as Record<string, string>)[eventName] ?? eventName;
      return [name, item.turnId === null ? "会话级检查" : ""].filter(Boolean).join(" · ") || "执行检查";
    }
    case "commandExecution": {
      const parsed = Array.isArray(item.parsedCmd) && item.parsedCmd.length === 1 ? item.parsedCmd[0] as Record<string, unknown> | undefined : undefined;
      if (parsed && ["read", "search", "listFiles"].includes(text(parsed.type))) {
        const action = ({ read: "读取", search: "搜索", listFiles: "查看目录" } as Record<string, string>)[text(parsed.type)];
        return [action, text(parsed.name) || text(parsed.path) || text(parsed.query)].filter(Boolean).join(" · ");
      }
      const firstPart = (text(item.command) || text(item.cmd)).trim().split(/[\r\n]/, 1)[0];
      const characters = Array.from(firstPart);
      return characters.length > 64 ? `${characters.slice(0, 64).join("")}…` : firstPart || "执行命令";
    }
    case "fileChange": {
      const paths = Array.isArray(item.changes) ? item.changes.map((change) => {
        const value = change && typeof change === "object" ? change as Record<string, unknown> : {};
        return text(value.path) || text(value.filePath);
      }).filter(Boolean) : [];
      return paths.join("、") || text(item.path) || "修改文件";
    }
    case "mcpToolCall": return [text(item.server), text(item.tool) || text(item.name)].filter(Boolean).join(" / ") || "调用工具";
    case "dynamicToolCall": return text(item.tool) || text(item.name) || "调用工具";
    case "hostTask":
    case "collabAgentToolCall": case "collabToolCall": case "subAgentActivity":
      return text(item.agentNickname) || text(item.name) ||
        text(item.agentPath).split("/").filter(Boolean).slice(-1)[0] ||
        text(item.agentThreadId).slice(0, 8) ||
        (Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.map((id) => text(id).slice(0, 8)).filter(Boolean).join("、") : "") || "子任务";
    case "imageGeneration": case "imageView": return text(item.path) || text(item.imagePath) || label(item);
    default: return label(item);
  }
}

function TruncatedText({ value, output = false, partial = false, prose = false }: { value: string; output?: boolean; partial?: boolean; prose?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const limit = output ? OUTPUT_PREVIEW : TEXT_PREVIEW;
  const long = value.length > limit;
  const shown = long && !expanded ? value.slice(0, limit) : value;
  const html = useMemo(() => prose ? markdown.render(shown) : "", [prose, shown]);
  return <div className="conversation__timeline-text">
    {prose ? <div className="conversation__prose" dangerouslySetInnerHTML={{ __html: html }} />
      : <pre>{shown}</pre>}
    {long && <button type="button" onClick={() => setExpanded((current) => !current)}>{expanded ? "收起内容" : `${partial ? "展开本页保留的内容" : "展开完整内容"}（共 ${value.length.toLocaleString()} 字符）`}</button>}
    {long && !expanded && <small>仅显示前 {limit.toLocaleString()} 字符；点击展开查看本页已加载的完整内容。</small>}
  </div>;
}

function TimelineRow({ entry, onArtifact, onSaveAgent, onLoadDetail, focused = false, focusRequest = 0, readOnly = false, mediaThreadId = "", subtasks, onSubtask }: {
  entry: TimelineEntry;
  onArtifact: (path: string) => void;
  onSaveAgent?: (entry: TimelineEntry) => void;
  onLoadDetail?: (entry: TimelineEntry, offset: number) => Promise<{ text: string; nextOffset: number | null }>;
  focused?: boolean;
  focusRequest?: number;
  readOnly?: boolean;
  mediaThreadId?: string;
  subtasks?: Map<string, ConversationSubtask>;
  onSubtask?: (id: string) => void;
}) {
  const item = entry.item;
  const isMessage = item.type === "userMessage" || item.type === "agentMessage";
  const attention = needsAttention(item);
  const rowRef = useRef<HTMLElement>(null);
  const scrolledRequest = useRef(0);
  const [open, setOpen] = useState(attention && item.type !== "hookRun" || focused);
  useEffect(() => { if (attention && item.type !== "hookRun" || focused) setOpen(true); }, [attention, focused, focusRequest, item.type]);
  useEffect(() => {
    if (focused && open && focusRequest > 0 && scrolledRequest.current !== focusRequest && rowRef.current) {
      rowRef.current.scrollIntoView({ block: "nearest" });
      scrolledRequest.current = focusRequest;
    }
  }, [focused, open, focusRequest]);
  const [detailText, setDetailText] = useState("");
  const [detailLoaded, setDetailLoaded] = useState(false);
  const [fullItem, setFullItem] = useState<TimelineItem | null>(null);
  const [detailOffset, setDetailOffset] = useState<number | null>(0);
  const [detailBusy, setDetailBusy] = useState(false);
  const [detailError, setDetailError] = useState("");
  const displayItem = fullItem ?? item;
  const body = timelineItemText(item);
  const messageBody = fullItem ? timelineItemText(fullItem) : body;
  const configSeparator = "\n\n本轮内容要求与参考：\n";
  const configIndex = item.type === "userMessage" ? messageBody.lastIndexOf(configSeparator) : -1;
  const hasWorkflowConfig = configIndex >= 0 && /^(初始内容处理入口：|本轮显式调整的样式参考；)/.test(messageBody.slice(configIndex + configSeparator.length));
  const output = item.type === "commandExecution" || item.type === "fileChange" || item.type.includes("ToolCall");
  const paths = [item.path, item.outputPath, item.filePath].filter((value): value is string => typeof value === "string" && value.startsWith("/"));
  const contentItems = Array.isArray(displayItem.contentItems) ? displayItem.contentItems : [];
  const mediaUrl = text(item.mediaUrl);
  const safeMediaUrl = /^\/api\/conversations\/[^/]+\/media\/[^/?#]+(?:\?[^#]*)?$/.test(mediaUrl) &&
    (!readOnly || mediaUrl.startsWith(`/api/conversations/${encodeURIComponent(mediaThreadId)}/media/`)) ? mediaUrl : "";
  const result = contentItems.map((part) => part && typeof part === "object" ? text((part as Record<string, unknown>).text) : "").filter(Boolean).join("\n");
  const detail = item.type === "collabAgentToolCall" ? [text(displayItem.prompt), timelineItemText(displayItem)].filter(Boolean).join("\n\n")
    : output && item.type === "commandExecution" ? text(displayItem.aggregatedOutput) || text(displayItem.output)
    : output && item.type === "fileChange" ? (Array.isArray(displayItem.changes) ? displayItem.changes.map((change) => {
      const part = change && typeof change === "object" ? change as Record<string, unknown> : {};
      const kind = part.kind && typeof part.kind === "object" ? text((part.kind as Record<string, unknown>).type) : text(part.kind);
      return [text(part.path), kind, text(part.diff)].filter(Boolean).join("\n");
    }).join("\n\n") : text(displayItem.diff))
    : result || (fullItem ? timelineItemText(fullItem) : body);
  const serverTruncated = item.truncated === true;
  const terminal = new Set(["completed", "failed", "interrupted", "cancelled"]).has(entry.turnStatus ?? text(item.status));
  const canLoadDetail = serverTruncated && !entry.live && terminal;
  async function loadDetail() {
    if (!canLoadDetail || !onLoadDetail || detailBusy || detailOffset === null) return;
    setDetailBusy(true);
    setDetailError("");
    try {
      const result = await onLoadDetail(entry, detailOffset);
      const combined = detailText + result.text;
      setDetailText(combined);
      setDetailOffset(result.nextOffset);
      setDetailLoaded(true);
      if (result.nextOffset === null) {
        const parsed: unknown = JSON.parse(combined);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
            (parsed as TimelineItem).id !== item.id || (parsed as TimelineItem).type !== item.type) {
          throw new Error("详情与当前记录不一致，不能作为完整正文使用。");
        }
        setFullItem(parsed as TimelineItem);
      }
    } catch (cause) { setDetailText(""); setDetailLoaded(false); setDetailOffset(0); setFullItem(null);
      setDetailError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setDetailBusy(false); }
  }
  const detailControl = serverTruncated && <div className="conversation__timeline-detail-control">
    <small>{!canLoadDetail ? "当前记录仍在变化，结束后可读取完整详情。" : fullItem ? "完整详情已读取。" : detailLoaded ? "详情尚有未读取部分。" : "当前仅显示服务端摘要，完整详情需按需读取，可能较慢。"}</small>
    {canLoadDetail && onLoadDetail && detailOffset !== null && <button type="button" disabled={detailBusy} onClick={() => void loadDetail()}>{detailBusy ? "正在读取详情…" : detailLoaded ? "继续读取详情" : "读取完整详情"}</button>}
    {detailError && <small role="alert">详情读取失败：{detailError}</small>}
  </div>;
  return <article ref={rowRef} className={`conversation__timeline-row conversation__timeline-row--${isMessage ? item.type === "userMessage" ? "user" : "agent" : "event"}${attention ? " conversation__timeline-row--attention" : ""}`} data-entry-key={entry.key}>
    {isMessage ? <>
      {item.type === "userMessage" && <div className="conversation__item-label">{label(item)}</div>}
      {item.type === "agentMessage" && item.phase === "final_answer" && <div className="conversation__result-label">结果</div>}
      {body || fullItem ? <TruncatedText value={hasWorkflowConfig ? messageBody.slice(0, configIndex) : messageBody} prose={!readOnly && item.type === "agentMessage"} /> : <p className="conversation__timeline-muted">处理中…</p>}
      {hasWorkflowConfig && <details className="conversation__message-config"><summary>本轮设置与参考</summary><TruncatedText value={messageBody.slice(configIndex + configSeparator.length)} /></details>}
      {detailControl}
      {!readOnly && item.type === "agentMessage" && (fullItem ? timelineItemText(fullItem).trim() : body.trim()) && !entry.live && onSaveAgent &&
        (serverTruncated && !fullItem ? <small>读取完整正文后才能保存。</small>
          : <button className="conversation__artifact" onClick={() => onSaveAgent(fullItem ? { ...entry, item: fullItem } : entry)}>保存这段文字</button>)}
    </> : <>
      <button className="conversation__timeline-toggle" type="button" aria-expanded={open} onClick={() => setOpen((current) => !current)}>
        <span className="conversation__timeline-icon" aria-hidden="true"><svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          {item.type === "commandExecution" ? <><path d="m4 6 4 4-4 4M11 14h5" /></>
            : item.type.includes("collab") || item.type === "subAgentActivity" ? <><circle cx="6" cy="5" r="2"/><circle cx="14" cy="15" r="2"/><path d="M6 7v6a2 2 0 0 0 2 2h4M8 5h6v8"/></>
            : item.type === "fileChange" ? <><path d="M5 2h7l3 3v13H5zM12 2v4h3M8 10h4M8 13h4"/></>
            : <><rect x="4" y="4" width="12" height="12" rx="3"/><path d="m7 10 2 2 4-4"/></>}
        </svg></span>
        <span className="conversation__timeline-name"><strong>{label(item)}</strong><span>{title(item) === label(item) ? "" : title(item)}</span></span>
        {status(item) && <small>{status(item)}</small>}
        <span className="conversation__timeline-mark" aria-hidden="true">{open ? "⌄" : "›"}</span>
      </button>
      {!open && (activity(entry) || item.type === "reasoning" || item.type === "reasoningSummary") && (result || text(item.aggregatedOutput) || text(item.output) || body) && <p className="conversation__activity-result">{activitySummary(result || text(item.aggregatedOutput) || text(item.output) || body)}</p>}
      {!open && attention && item.type === "hookRun" && <div role="alert"><TruncatedText value={detail} output /></div>}
      {open && <div className="conversation__timeline-detail">
        {item.type === "commandExecution" && (text(item.command) || text(item.cmd)) && <TruncatedText value={text(item.command) || text(item.cmd)} output />}
        {detail || fullItem ? <TruncatedText value={detail} output partial={Number(item.outputOmittedChars) > 0 && !fullItem} /> : <p className="conversation__timeline-muted">暂无公开结果。</p>}
        {Number(item.outputOmittedChars) > 0 && <small>实时输出较早的 {Number(item.outputOmittedChars).toLocaleString()} 字符已从页面内存省略；回合结束后可读取完整详情。</small>}
        {(item.type === "mcpToolCall" || item.type === "dynamicToolCall") && item.arguments !== undefined && <><small>调用参数</small><TruncatedText value={typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments, null, 2)} output /></>}
        {detailControl}
        {(item.type === "collabAgentToolCall" || item.type === "collabToolCall" || item.type === "subAgentActivity") && <small>这里显示运行状态；业务结果请以最终回复和产物为准。</small>}
        {item.type === "hostTask" && <small>由图言管理 · {text(item.model)}／{text(item.effort)}{item.execution ? " · 已回读实际执行身份" : " · 执行身份待回读"}</small>}
        {(item.type === "imageGeneration" || item.type === "imageView") && (safeMediaUrl
          ? <img className="conversation__timeline-image" src={safeMediaUrl} alt={title(item)} loading="lazy" />
          : <small>图片预览暂不可用；当前显示公开状态与路径。</small>)}
      </div>}
    </>}
    {subtasks && subtaskIds(item).map((id) => {
      const task = subtasks.get(id);
      return task?.entryKey === entry.key ? <div className="conversation__subtask-card" key={id} data-child-id={id}>
        <div><strong>{task.name || `子任务 ${id.slice(0, 8)}`}</strong><small>最后已知状态：{subtaskStatus(task.status)}</small></div>
        <small>线程：{id}</small>
        {onSubtask && !readOnly && <button className="conversation__artifact" type="button" onClick={() => onSubtask(id)}>查看子任务</button>}
      </div> : null;
    })}
    {!readOnly && paths.map((path) => <button key={path} className="conversation__artifact" onClick={() => onArtifact(path)}>{path.split("/").slice(-1)[0]}</button>)}
  </article>;
}

function ActivityGroup({ entries, focusedEntryKey, focusRequest, children }: { entries: TimelineEntry[]; focusedEntryKey: string; focusRequest: number; children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const attention = entries.some((entry) => needsAttention(entry.item));
  const running = entries.some((entry) => ["running", "inProgress"].includes(text(entry.item.status)));
  const focused = entries.some((entry) => entry.key === focusedEntryKey);
  useLayoutEffect(() => { if (ref.current && (attention || running || focused)) ref.current.open = true; }, [attention, running, focused, focusRequest]);
  return <details ref={ref} className="conversation__activities" open={attention || running}>
    <summary>{running ? "正在做" : "工具活动"} · {entries.length} 项{attention ? " · 需要留意" : ""}</summary>{children}
  </details>;
}

export function ConversationTimeline({ entries, onArtifact, onSaveAgent, onLoadDetail, initialCount = 80, taskTurnId = "", taskSummary, focusedEntryKey = "", focusRequest = 0, onSubtask, readOnly = false, mediaThreadId = "", afterTurn }: {
  entries: TimelineEntry[];
  onArtifact: (path: string) => void;
  onSaveAgent?: (entry: TimelineEntry) => void;
  onLoadDetail?: (entry: TimelineEntry, offset: number) => Promise<{ text: string; nextOffset: number | null }>;
  initialCount?: number;
  taskTurnId?: string;
  taskSummary?: ReactNode;
  focusedEntryKey?: string;
  focusRequest?: number;
  onSubtask?: (id: string) => void;
  readOnly?: boolean;
  mediaThreadId?: string;
  afterTurn?: (turnId: string) => ReactNode;
}) {
  const subtasks = useMemo(() => conversationSubtasks(entries), [entries]);
  const [visibleCount, setVisibleCount] = useState(initialCount);
  useEffect(() => {
    if (!focusedEntryKey) return;
    const index = entries.findIndex((entry) => entry.key === focusedEntryKey);
    if (index >= 0) setVisibleCount((count) => Math.max(count, entries.length - index));
  }, [focusedEntryKey, entries]);
  const mainEntries = entries.filter((entry) => !routineCheck(entry));
  const hidden = Math.max(0, mainEntries.length - visibleCount);
  const checks = entries.filter(routineCheck);
  const groups: TimelineEntry[][] = [];
  for (const entry of mainEntries.slice(-visibleCount)) {
    const previous = groups[groups.length - 1];
    if (routineCheck(entry) && previous?.every(routineCheck) && previous[0]?.turnId === entry.turnId) previous.push(entry);
    else if (activity(entry) && previous?.every(activity) && previous[0]?.turnId === entry.turnId) previous.push(entry);
    else groups.push([entry]);
  }
  const row = (entry: TimelineEntry) => <TimelineRow key={entry.key} entry={entry} focused={entry.key === focusedEntryKey} focusRequest={entry.key === focusedEntryKey ? focusRequest : 0} onArtifact={onArtifact} onSaveAgent={onSaveAgent} onLoadDetail={onLoadDetail} subtasks={subtasks} onSubtask={onSubtask} readOnly={readOnly} mediaThreadId={mediaThreadId} />;
  const summaryIndex = groups.findIndex((group) => taskTurnId && group.some((entry) => entry.turnId === taskTurnId));
  return <>
    {hidden > 0 && <button className="conversation__timeline-more" onClick={() => setVisibleCount((count) => count + initialCount)}>显示更早的 {Math.min(hidden, initialCount)} 条记录（还有 {hidden} 条已加载）</button>}
    {groups.map((group, index) => <div className="conversation__timeline-segment" key={group[0].key}>
      {index === summaryIndex && taskSummary}
      {activity(group[0]) ? <ActivityGroup entries={group} focusedEntryKey={focusedEntryKey} focusRequest={focusRequest}>{group.map(row)}</ActivityGroup>
        : taskTurnId && group[0].turnId === taskTurnId && ["plan", "turnPlan"].includes(group[0].item.type)
        ? <details className="conversation__plan-history"><summary>查看完整计划记录</summary>{row(group[0])}</details> : row(group[0])}
      {!groups.slice(index + 1).some((later) => later[0].turnId === group[0].turnId) && afterTurn?.(group[0].turnId)}
    </div>)}
    {summaryIndex < 0 && taskSummary}
    {checks.length > 0 && <details className="conversation__checks conversation__checks--quiet"><summary>检查记录</summary>
      <p className="conversation__load-state">显示本次连接可读取的检查记录，异常会单独提示。</p>{checks.map(row)}</details>}
  </>;
}
