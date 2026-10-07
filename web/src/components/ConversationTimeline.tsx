import { useState } from "react";
import type { TimelineEntry, TimelineItem } from "../lib/conversation-timeline.js";
import { timelineItemText } from "../lib/conversation-timeline.js";

const TEXT_PREVIEW = 2400;
const OUTPUT_PREVIEW = 800;

function text(value: unknown): string { return typeof value === "string" ? value : ""; }
function status(item: TimelineItem): string {
  if (item.type === "hookPrompt") return "";
  const value = text(item.status);
  if (item.type === "hookRun") {
    const state = ({ running: "进行中", completed: "已完成", blocked: "已阻止", failed: "失败", stopped: "已停止" } as Record<string, string>)[value] ?? value;
    return [state, item.hookAssociation === "unmatchedStart" || item.hookAssociation === "unmatchedCompletion" ? "未关联" : ""].filter(Boolean).join(" · ");
  }
  return ({ inProgress: "进行中", completed: "已结束", failed: "失败", declined: "已拒绝", interrupted: "已中断" } as Record<string, string>)[value] ?? value;
}
function label(item: TimelineItem): string {
  const labels: Record<string, string> = {
    userMessage: "你", agentMessage: "Codex", commandExecution: "命令", fileChange: "文件变更",
    mcpToolCall: "工具调用", dynamicToolCall: "工具调用", collabAgentToolCall: "子任务",
    collabToolCall: "协作", subAgentActivity: "子任务进度", plan: "计划", turnPlan: "计划",
    diff: "变更摘要", turnDiff: "变更摘要", imageGeneration: "生成图片", imageView: "查看图片",
    reasoning: "思考摘要", reasoningSummary: "思考摘要", hookRun: "执行检查", hookPrompt: "执行检查提示"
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
    case "collabAgentToolCall": case "collabToolCall": case "subAgentActivity":
      return text(item.agentName) || text(item.taskName) || text(item.name) ||
        text(item.agentPath).split("/").filter(Boolean).slice(-1)[0] ||
        text(item.agentThreadId).slice(0, 8) ||
        (Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.map((id) => text(id).slice(0, 8)).filter(Boolean).join("、") : "") || "子任务";
    case "imageGeneration": case "imageView": return text(item.path) || text(item.imagePath) || label(item);
    default: return label(item);
  }
}

function TruncatedText({ value, output = false, partial = false }: { value: string; output?: boolean; partial?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const limit = output ? OUTPUT_PREVIEW : TEXT_PREVIEW;
  const long = value.length > limit;
  return <div className="conversation__timeline-text">
    <pre>{long && !expanded ? value.slice(0, limit) : value}</pre>
    {long && <button type="button" onClick={() => setExpanded((current) => !current)}>{expanded ? "收起内容" : `${partial ? "展开本页保留的内容" : "展开完整内容"}（共 ${value.length.toLocaleString()} 字符）`}</button>}
    {long && !expanded && <small>仅显示前 {limit.toLocaleString()} 字符；点击展开查看本页已加载的完整内容。</small>}
  </div>;
}

function TimelineRow({ entry, onArtifact, onSaveAgent, onLoadDetail }: {
  entry: TimelineEntry;
  onArtifact: (path: string) => void;
  onSaveAgent?: (entry: TimelineEntry) => void;
  onLoadDetail?: (entry: TimelineEntry, offset: number) => Promise<{ text: string; nextOffset: number | null }>;
}) {
  const item = entry.item;
  const isMessage = item.type === "userMessage" || item.type === "agentMessage";
  const [open, setOpen] = useState(false);
  const [detailText, setDetailText] = useState("");
  const [detailLoaded, setDetailLoaded] = useState(false);
  const [fullItem, setFullItem] = useState<TimelineItem | null>(null);
  const [detailOffset, setDetailOffset] = useState<number | null>(0);
  const [detailBusy, setDetailBusy] = useState(false);
  const [detailError, setDetailError] = useState("");
  const body = timelineItemText(item);
  const output = item.type === "commandExecution" || item.type === "fileChange" || item.type.includes("ToolCall");
  const paths = [item.path, item.outputPath, item.filePath].filter((value): value is string => typeof value === "string" && value.startsWith("/"));
  const contentItems = Array.isArray(item.contentItems) ? item.contentItems : [];
  const mediaUrl = text(item.mediaUrl);
  const safeMediaUrl = /^\/api\/conversations\/[^/]+\/media\/[^/?#]+(?:\?[^#]*)?$/.test(mediaUrl) ? mediaUrl : "";
  const result = contentItems.map((part) => part && typeof part === "object" ? text((part as Record<string, unknown>).text) : "").filter(Boolean).join("\n");
  const detail = output && item.type === "commandExecution" ? text(item.aggregatedOutput) || text(item.output)
    : output && item.type === "fileChange" ? (Array.isArray(item.changes) ? item.changes.map((change) => {
      const part = change && typeof change === "object" ? change as Record<string, unknown> : {};
      const kind = part.kind && typeof part.kind === "object" ? text((part.kind as Record<string, unknown>).type) : text(part.kind);
      return [text(part.path), kind, text(part.diff)].filter(Boolean).join("\n");
    }).join("\n\n") : text(item.diff))
    : result || body;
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
  return <article className={`conversation__timeline-row conversation__timeline-row--${isMessage ? item.type === "userMessage" ? "user" : "agent" : "event"}`}>
    {isMessage ? <>
      <div className="conversation__item-label">{label(item)}{entry.live ? " · 正在回复" : ""}</div>
      {body || fullItem ? <TruncatedText value={fullItem ? timelineItemText(fullItem) : body} /> : <p className="conversation__timeline-muted">处理中…</p>}
      {detailControl}
      {item.type === "agentMessage" && (fullItem ? timelineItemText(fullItem).trim() : body.trim()) && !entry.live && onSaveAgent &&
        (serverTruncated && !fullItem ? <small>读取完整正文后才能保存。</small>
          : <button className="conversation__artifact" onClick={() => onSaveAgent(fullItem ? { ...entry, item: fullItem } : entry)}>保存这段文字</button>)}
    </> : <>
      <button className="conversation__timeline-toggle" type="button" aria-expanded={open} onClick={() => setOpen((current) => !current)}>
        <span className="conversation__timeline-mark" aria-hidden="true">{open ? "⌄" : "›"}</span>
        <span className="conversation__timeline-name"><strong>{label(item)}</strong><span>{title(item)}</span></span>
        {status(item) && <small>{status(item)}</small>}
      </button>
      {open && <div className="conversation__timeline-detail">
        {item.type === "commandExecution" && (text(item.command) || text(item.cmd)) && <TruncatedText value={text(item.command) || text(item.cmd)} output />}
        {detail || fullItem ? <TruncatedText value={fullItem ? timelineItemText(fullItem) : detail} output partial={Number(item.outputOmittedChars) > 0 && !fullItem} /> : <p className="conversation__timeline-muted">暂无公开结果。</p>}
        {Number(item.outputOmittedChars) > 0 && <small>实时输出较早的 {Number(item.outputOmittedChars).toLocaleString()} 字符已从页面内存省略；回合结束后可读取完整详情。</small>}
        {(item.type === "mcpToolCall" || item.type === "dynamicToolCall") && item.arguments !== undefined && <><small>调用参数</small><TruncatedText value={typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments, null, 2)} output /></>}
        {detailControl}
        {(item.type === "collabAgentToolCall" || item.type === "collabToolCall" || item.type === "subAgentActivity") && <small>这里显示运行状态；业务结果请以最终回复和产物为准。</small>}
        {(item.type === "imageGeneration" || item.type === "imageView") && (safeMediaUrl
          ? <img className="conversation__timeline-image" src={safeMediaUrl} alt={title(item)} loading="lazy" />
          : <small>图片预览暂不可用；当前显示公开状态与路径。</small>)}
      </div>}
    </>}
    {paths.map((path) => <button key={path} className="conversation__artifact" onClick={() => onArtifact(path)}>{path.split("/").slice(-1)[0]}</button>)}
  </article>;
}

export function ConversationTimeline({ entries, onArtifact, onSaveAgent, onLoadDetail, initialCount = 80 }: {
  entries: TimelineEntry[];
  onArtifact: (path: string) => void;
  onSaveAgent?: (entry: TimelineEntry) => void;
  onLoadDetail?: (entry: TimelineEntry, offset: number) => Promise<{ text: string; nextOffset: number | null }>;
  initialCount?: number;
}) {
  const [visibleCount, setVisibleCount] = useState(initialCount);
  const hidden = Math.max(0, entries.length - visibleCount);
  return <>
    {entries.some((entry) => entry.item.type === "hookRun") && <p className="conversation__load-state">检查详情为本次连接记录，保留最近 100 次检查；重新打开后，以原生日志可回读的内容为准。</p>}
    {hidden > 0 && <button className="conversation__timeline-more" onClick={() => setVisibleCount((count) => count + initialCount)}>显示更早的 {Math.min(hidden, initialCount)} 条记录（还有 {hidden} 条已加载）</button>}
    {entries.slice(-visibleCount).map((entry) => <TimelineRow key={entry.key} entry={entry} onArtifact={onArtifact} onSaveAgent={onSaveAgent} onLoadDetail={onLoadDetail} />)}
  </>;
}
