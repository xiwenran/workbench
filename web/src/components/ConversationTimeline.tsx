import { getNativeBridge } from "../lib/native-bridge.js";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import MarkdownIt from "markdown-it";
import { ImageThumbnails } from "./ImagePreview.js";
import { toFileUrl } from "../lib/helpers.js";
import type { TimelineEntry, TimelineItem } from "../lib/conversation-timeline.js";
import { timelineItemText } from "../lib/conversation-timeline.js";
import { conversationSubtasks, subtaskIds, subtaskStatus, type ConversationSubtask } from "../lib/conversation-subtasks.js";
import { foldKind, formatElapsed, needsAttention, nextProcessOpenOnCompleteChange, processSegments, processSummary, rememberProcessOpen,
  reportedFailure, resolveInitialProcessOpen, splitTurn, toolBatchTitle } from "../lib/conversation-turn-fold.js";
import { WorkbenchMark } from "./WorkbenchMark.js";

const TEXT_PREVIEW = 2400;
const OUTPUT_PREVIEW = 800;
// Raw HTML stays text. Images keep using the authenticated media/preview path.
const markdown = new MarkdownIt({ html: false, linkify: false, breaks: true }).disable("image");
const validateMarkdownLink = markdown.validateLink.bind(markdown);
function localFilePath(value: string): boolean {
  try { value = decodeURIComponent(value); } catch { return false; }
  return !/[\u0000-\u001f\u007f]/.test(value) && !value.startsWith("//") &&
    (/^\/(?!\/)/.test(value) || /^[A-Za-z]:[\\/]/.test(value)) &&
    !value.split(/[\\/]/).includes("..");
}
// External links reuse the desktop document handler; local paths stay text.
markdown.validateLink = (url) => localFilePath(url) || /^https?:\/\//i.test(url) && validateMarkdownLink(url);
markdown.renderer.rules.link_open = (tokens, index, options, env, self) => {
  const href = tokens[index].attrGet("href") ?? "";
  if (localFilePath(href)) return env?.fileLinks ? `<button type="button" class="conversation__file-link" data-file-path="${markdown.utils.escapeHtml(decodeURIComponent(href))}">` : "<span>";
  tokens[index].attrSet("target", "_blank");
  tokens[index].attrSet("rel", "noopener noreferrer");
  return self.renderToken(tokens, index, options);
};
markdown.renderer.rules.link_close = (tokens, index, options, env, self) => {
  for (let previous = index - 1; previous >= 0; previous--) {
    if (tokens[previous].type === "link_open") return localFilePath(tokens[previous].attrGet("href") ?? "") ? env?.fileLinks ? "</button>" : "</span>" : self.renderToken(tokens, index, options);
  }
  return self.renderToken(tokens, index, options);
};
markdown.renderer.rules.fence = (tokens, index) => {
  const token = tokens[index];
  const language = token.info.trim().split(/\s+/, 1)[0] || "代码";
  return `<div class="conversation__code"><div class="conversation__code-toolbar"><span>${markdown.utils.escapeHtml(language)}</span><button type="button" data-copy-code>复制代码</button></div><pre><code>${markdown.utils.escapeHtml(token.content)}</code></pre></div>`;
};
markdown.renderer.rules.list_item_open = (tokens, index, options, _env, self) => {
  const inline = tokens[index + 2];
  const marker = inline?.type === "inline" && /^\[([ xX])\] /.exec(inline.content);
  if (!marker || inline.children?.[0]?.type !== "text") return self.renderToken(tokens, index, options);
  inline.children[0].content = inline.children[0].content.slice(4);
  return `<li class="conversation__task-item"><input type="checkbox" disabled aria-label="${marker[1] === " " ? "未完成" : "已完成"}"${marker[1] === " " ? "" : " checked"}>`;
};

function text(value: unknown): string { return typeof value === "string" ? value : ""; }
function errorText(value: unknown): string { return typeof value === "string" ? value : value && typeof value === "object" ? text((value as Record<string, unknown>).message) : ""; }
function failureReason(item: TimelineItem): string {
  return [errorText(item.error), errorText(item.failure), text(item.statusMessage)].filter(Boolean).join(" · ");
}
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
const activity = (entry: TimelineEntry) => ["commandExecution", "mcpToolCall", "dynamicToolCall", "fileChange", "collabAgentToolCall", "collabToolCall", "subAgentActivity", "imageGeneration", "imageView"].includes(entry.item.type);
function status(item: TimelineItem): string {
  if (item.type === "hookPrompt") return "";
  const value = text(item.status) || (item.failure || item.error ? "failed" : "");
  if (item.type === "hookRun") {
    const state = ({ running: "进行中", completed: "已完成", blocked: "已阻止", failed: "失败", error: "失败", stopped: "已停止" } as Record<string, string>)[value] ?? value;
    return [state, item.hookAssociation === "unmatchedStart" || item.hookAssociation === "unmatchedCompletion" ? "未关联" : ""].filter(Boolean).join(" · ");
  }
  const state = ({ inProgress: "进行中", running: "进行中", completed: "已结束", failed: "失败", error: "失败", declined: "已拒绝", interrupted: "已中断" } as Record<string, string>)[value] ?? value;
  const duration = typeof item.durationMs === "number" && item.durationMs >= 0 ? formatElapsed(item.durationMs) : "";
  return [state === "已结束" ? "✓" : state, reportedFailure(item) ? "工具报告失败" : "", typeof item.exitCode === "number" && item.exitCode !== 0 ? `退出码 ${item.exitCode}` : "", duration].filter(Boolean).join(" · ");
}
function label(item: TimelineItem): string {
  const labels: Record<string, string> = {
    userMessage: "你", agentMessage: "Codex", commandExecution: "命令", fileChange: "文件变更",
    mcpToolCall: "工具调用", dynamicToolCall: "工具调用", collabAgentToolCall: "协作动作",
    collabToolCall: "协作", subAgentActivity: "子任务进度", hostTask: "工作台子任务", plan: "计划", turnPlan: "计划",
    diff: "变更摘要", turnDiff: "变更摘要", imageGeneration: "生成图片", imageView: "查看图片",
    reasoning: "思考", reasoningSummary: "思考", hookRun: "操作检查", hookPrompt: "操作提示", contextCompaction: "压缩上下文",
    webSearch: "网页搜索", sleep: "等待", enteredReviewMode: "进入代码审查", exitedReviewMode: "结束代码审查"
  };
  return labels[item.type] ?? `工具 · ${item.type}`;
}
function title(item: TimelineItem): string {
  switch (item.type) {
    case "hookRun": {
      return "操作检查";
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
    case "webSearch": return text(item.query) || label(item);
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

export async function copyConversationText(value: string) {
  const native = getNativeBridge();
  if (native) {
    if (!native.copyText) throw new Error('当前安装版尚不支持复制，请更新工作台');
    await native.copyText(value);
  } else await navigator.clipboard.writeText(value);
}

export function TruncatedText({ value, output = false, partial = false, prose = false, onFileLink, outputLabel = '结果' }: { value: string; output?: boolean; partial?: boolean; prose?: boolean; onFileLink?: (path: string) => void; outputLabel?: string }) {
  const [expanded, setExpanded] = useState(false);
  const [copyState, setCopyState] = useState("");
  const limit = output ? OUTPUT_PREVIEW : TEXT_PREVIEW;
  const long = value.length > limit;
  const shown = long && !expanded ? value.slice(0, limit) : value;
  const html = useMemo(() => prose ? markdown.render(shown, { fileLinks: Boolean(onFileLink) }) : "", [prose, shown, onFileLink]);
  async function copy(value: string, button?: HTMLButtonElement) {
    try { await copyConversationText(value); if (button) button.textContent = "已复制"; else setCopyState("已复制"); }
    catch (cause) { const error = cause instanceof Error ? cause.message : "复制失败"; if (button) { button.textContent = "复制失败"; button.title = error; } else setCopyState(`复制失败：${error}`); }
  }
  return <div className={`conversation__timeline-text${output && !prose ? " conversation__output" : ""}`}>
    {prose ? <div className="conversation__prose" onClick={(event) => {
      const target = event.target as HTMLElement;
      const file = target.closest<HTMLButtonElement>("button[data-file-path]");
      const path = file?.getAttribute("data-file-path") ?? "";
      if (file && event.currentTarget.contains(file) && localFilePath(path)) { event.preventDefault(); onFileLink?.(path); return; }
      const button = target.closest<HTMLButtonElement>("button[data-copy-code]");
      if (button && event.currentTarget.contains(button)) void copy(button.closest(".conversation__code")?.querySelector("code")?.textContent ?? "", button);
    }} dangerouslySetInnerHTML={{ __html: html }} />
      : <>{output && <div className="conversation__code-toolbar"><span>{outputLabel}</span><button type="button" onClick={() => void copy(value)}>{copyState || "复制"}</button></div>}<pre>{shown}</pre></>}
    {long && <button type="button" onClick={() => setExpanded((current) => !current)}>{expanded ? "收起内容" : `${partial ? "展开本页保留的内容" : "展开完整内容"}（共 ${value.length.toLocaleString()} 字符）`}</button>}
    {long && !expanded && <small>仅显示前 {limit.toLocaleString()} 字符；点击展开查看本页已加载的完整内容。</small>}
  </div>;
}

function TimelineRow({ entry, onArtifact, onFileLink, onSaveAgent, onLoadDetail, focused = false, focusRequest = 0, readOnly = false, mediaThreadId = "", localImageUrl, subtasks, onSubtask }: {
  entry: TimelineEntry;
  onArtifact: (path: string) => void;
  onFileLink?: (path: string) => void;
  onSaveAgent?: (entry: TimelineEntry) => void;
  onLoadDetail?: (entry: TimelineEntry, offset: number) => Promise<{ text: string; nextOffset: number | null }>;
  focused?: boolean;
  focusRequest?: number;
  readOnly?: boolean;
  mediaThreadId?: string;
  localImageUrl: (path: string) => string;
  subtasks?: Map<string, ConversationSubtask>;
  onSubtask?: (id: string) => void;
}) {
  const item = entry.item;
  const isReview = item.type === "exitedReviewMode";
  const isMessage = item.type === "userMessage" || item.type === "agentMessage" || isReview;
  const isSummary = item.type === "reasoning" || item.type === "reasoningSummary";
  const summaryRunning = isSummary && ["inProgress", "running"].includes(text(item.status));
  const attention = needsAttention(item);
  const rowRef = useRef<HTMLElement>(null);
  const scrolledRequest = useRef(0);
  const [replyCopied, setReplyCopied] = useState("");
  const [open, setOpen] = useState(summaryRunning || attention && item.type !== "hookRun" || focused);
  useEffect(() => { if (summaryRunning || attention && item.type !== "hookRun" || focused) setOpen(true); }, [summaryRunning, attention, focused, focusRequest, item.type]);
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
  const body = item.type === "hookRun" ? [timelineItemText(item), errorText(item.error), errorText(item.failure)].filter(Boolean).join("\n\n") : timelineItemText(item);
  const messageBody = fullItem ? timelineItemText(fullItem) : body;
  const configSeparator = "\n\n本轮内容要求与参考：\n";
  const configIndex = item.type === "userMessage" ? messageBody.lastIndexOf(configSeparator) : -1;
  const config = configIndex < 0 ? "" : messageBody.slice(configIndex + configSeparator.length);
  const isProductConfig = /^本轮已在工作台选用 \d+ 组成套商品图片模板。/.test(config);
  const hasWorkflowConfig = isProductConfig || /^(初始内容处理入口：|本轮显式调整的样式参考；)/.test(config);
  const templateNames = item.type === "userMessage" && Array.isArray(item.productTemplateNames)
    ? item.productTemplateNames.filter((name): name is string => typeof name === "string")
    : [];
  const output = item.type === "commandExecution" || item.type === "fileChange" || item.type.includes("ToolCall");
  const paths = [item.path, item.outputPath, item.filePath].filter((value): value is string => typeof value === "string" && value.startsWith("/"));
  const contentItems = Array.isArray(displayItem.contentItems) ? displayItem.contentItems : [];
  const messageImages = item.type === "userMessage" && Array.isArray(displayItem.content) ? displayItem.content.flatMap((part: unknown) => {
    if (!part || typeof part !== "object") return [];
    const value = part as Record<string, unknown>, file = text(value.path);
    const media = text(value.mediaUrl);
    if (/^\/api\/conversations\/[^/]+\/media\/[^/?#]+$/.test(media) && (!readOnly || media.startsWith(`/api/conversations/${encodeURIComponent(mediaThreadId)}/media/`))) return [{ src: media, name: "消息图片" }];
    return !readOnly && value.type === "localImage" && localFilePath(file) && /\.(png|jpe?g|webp|gif)$/i.test(file) &&
      !/(?:^|[\\/])(?:\.env[^\\/]*|\.ssh|\.git|[^\\/]*(?:credentials|secrets)[^\\/]*)(?:[\\/]|$)|\.(?:key|pem)$/i.test(file)
      ? [{ src: localImageUrl(file), name: text(value.name) || file.split(/[\\/]/).at(-1) || "附件图片" }] : [];
  }) : [];
  const mediaUrl = text(item.mediaUrl);
  const safeMediaUrl = /^\/api\/conversations\/[^/]+\/media\/[^/?#]+(?:\?[^#]*)?$/.test(mediaUrl) &&
    (!readOnly || mediaUrl.startsWith(`/api/conversations/${encodeURIComponent(mediaThreadId)}/media/`)) ? mediaUrl : "";
  const result = contentItems.map((part) => part && typeof part === "object" ? text((part as Record<string, unknown>).text) : "").filter(Boolean).join("\n");
  const detail = isSummary ? timelineItemText(displayItem) : item.type === "collabAgentToolCall" ? [text(displayItem.prompt), timelineItemText(displayItem)].filter(Boolean).join("\n\n")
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
    <small>{!canLoadDetail ? "任务结束后可查看完整内容。" : fullItem ? "已显示全部内容。" : detailLoaded ? "还有更多内容。" : "当前显示部分内容，可继续查看。"}</small>
    {canLoadDetail && onLoadDetail && detailOffset !== null && <button type="button" disabled={detailBusy} onClick={() => void loadDetail()}>{detailBusy ? "正在读取详情…" : detailLoaded ? "继续读取详情" : "读取完整详情"}</button>}
    {detailError && <small role="alert">完整内容暂不可用，请重试。</small>}
  </div>;
  return <article ref={rowRef} className={`conversation__timeline-row conversation__timeline-row--${isMessage ? item.type === "userMessage" ? "user" : "agent" : "event"}${attention ? " conversation__timeline-row--attention" : ""}`} data-entry-key={entry.key}>
    {isMessage ? <>
      {isReview && <strong>代码审查结果</strong>}
      {messageImages.length > 0 && <ImageThumbnails images={messageImages} />}
      {body || fullItem ? <TruncatedText value={hasWorkflowConfig ? messageBody.slice(0, configIndex) : messageBody} prose={!readOnly && item.type !== "userMessage"} onFileLink={readOnly ? undefined : onFileLink} /> : !messageImages.length && <p className="conversation__timeline-muted">{isReview ? "原生审查未返回正文。" : "处理中…"}</p>}
      {templateNames.length > 0 && <small className="conversation__message-template">参考模板 {templateNames.map(name => `「${name}」`).join("、")}</small>}
      {hasWorkflowConfig && !isProductConfig && <details className="conversation__message-config"><summary>本轮设置与参考</summary><TruncatedText value={config} /></details>}
      {detailControl}
      {!readOnly && item.type === "agentMessage" && (fullItem ? timelineItemText(fullItem).trim() : body.trim()) && !entry.live && <div className="conversation__reply-actions">
        <button type="button" className="conversation__reply-icon" aria-label="复制回复" title={replyCopied || "复制"} onClick={() => { void copyConversationText(fullItem ? timelineItemText(fullItem) : messageBody).then(() => setReplyCopied("已复制"), cause => setReplyCopied(`复制失败：${cause instanceof Error ? cause.message : "请重试"}`)); }}><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" /></svg></button>
        {onSaveAgent && (serverTruncated && !fullItem ? <small>读取完整正文后才能保存。</small>
          : <button className="conversation__artifact" onClick={() => onSaveAgent(fullItem ? { ...entry, item: fullItem } : entry)}>保存这段文字</button>)}
      </div>}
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
      {!open && (activity(entry) || isSummary) && (isSummary ? body : result || text(item.aggregatedOutput) || text(item.output) || body) && <p className="conversation__activity-result">{activitySummary(isSummary ? body : result || text(item.aggregatedOutput) || text(item.output) || body)}</p>}
      {!open && attention && item.type === "hookRun" && <p role="alert">此操作未能继续，可展开查看原因。</p>}
      {open && <div className="conversation__timeline-detail">
        {failureReason(displayItem) && item.type !== "hookRun" && <p className="conversation__event-failure" role="alert">{failureReason(displayItem)}</p>}
        {item.type === "hookRun" && <small>{[["开始", item.startedAt], ["结束", item.completedAt ?? item.finishedAt]].map(([name, value]) => typeof value === "string" || typeof value === "number" ? `${name}：${value}` : "").concat(text(item.eventName)).filter(Boolean).join(" · ")}</small>}
        {item.type === "commandExecution" && (text(item.command) || text(item.cmd)) && <TruncatedText value={text(item.command) || text(item.cmd)} output outputLabel="命令" />}
        {detail || fullItem ? <TruncatedText value={detail} output outputLabel={item.type === 'commandExecution' ? '输出' : '结果'} prose={isSummary} partial={Number(item.outputOmittedChars) > 0 && !fullItem} /> : <p className="conversation__timeline-muted">{summaryRunning ? "正在整理思路…" : "暂无公开结果。"}</p>}
        {Number(item.outputOmittedChars) > 0 && <small>当前显示最近的内容，任务结束后可查看完整详情。</small>}
        {(item.type === "mcpToolCall" || item.type === "dynamicToolCall") && item.arguments !== undefined && <><small>调用参数</small><TruncatedText value={typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments, null, 2)} output /></>}
        {detailControl}
        {(item.type === "collabAgentToolCall" || item.type === "collabToolCall" || item.type === "subAgentActivity") && <small>这里显示运行状态；业务结果请以最终回复和产物为准。</small>}
        {item.type === "hostTask" && <small>由工作台管理 · {text(item.model)}／{text(item.effort)}{item.execution ? " · 已回读实际执行身份" : " · 执行身份待回读"}</small>}
        {(item.type === "imageGeneration" || item.type === "imageView") && (safeMediaUrl
          ? <ImageThumbnails images={[{ src: safeMediaUrl, name: title(item) }]} />
          : <small>图片预览暂不可用；当前显示公开状态与路径。</small>)}
      </div>}
    </>}
    {subtasks && subtaskIds(item).map((id) => {
      const task = subtasks.get(id);
      return task?.entryKey === entry.key ? <div className="conversation__subtask-card" key={id} data-child-id={id}>
        <small title="最后已知状态">{subtaskStatus(task.status)}</small>
        {onSubtask && !readOnly && <button className="conversation__artifact" type="button" onClick={() => onSubtask(id)}>查看子任务</button>}
      </div> : null;
    })}
    {!readOnly && paths.map((path) => <button key={path} className="conversation__artifact" onClick={() => onArtifact(path)}>{path.split("/").slice(-1)[0]}</button>)}
  </article>;
}

function CheckGroup({ entries, children, focusedEntryKey, focusRequest }: { entries: TimelineEntry[]; children: ReactNode; focusedEntryKey: string; focusRequest: number }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const focused = entries.some((entry) => entry.key === focusedEntryKey);
  useLayoutEffect(() => { if (ref.current && focused) ref.current.open = true; }, [focused, focusRequest]);
  const blocked = entries.filter((entry) => text(entry.item.status) === "blocked");
  const otherFailures = entries.filter((entry) => needsAttention(entry.item) && text(entry.item.status) !== "blocked");
  return <div className="conversation__check-group">
    <details ref={ref} className="conversation__checks">
      <summary>操作检查 · {entries.length} 次 · {blocked.length ? `已阻止 ${blocked.length} 次` : "未阻止"}{otherFailures.length ? ` · ${otherFailures.length} 次异常` : ""}</summary>
      {children}
    </details>
    {blocked.length > 0 && <p className="conversation__check-reason" role="alert">{blocked.map((entry) => failureReason(entry.item) || activitySummary(timelineItemText(entry.item)) || "此操作已阻止，可展开查看记录。").join("；")}</p>}
  </div>;
}

const terminalTurn = new Set(["completed", "failed", "interrupted", "cancelled"]);
const liveStatus = (item: TimelineItem) => ["inProgress", "running", "pending"].includes(text(item.status));
function plainPreview(value: string): string {
  const lines = value.split(/\r?\n/).map((part) => part.replace(/[*_`#>]+/g, "").trim()).filter(Boolean);
  const line = lines[lines.length - 1] ?? "";
  return line.slice(0, 160);
}

/** 同组的公开思考摘要随本轮过程一起展开，可单独收起。 */
function ThinkingRow({ entries, live, focusedEntryKey, focusRequest, onFileLink }: { entries: TimelineEntry[]; live: boolean; focusedEntryKey: string; focusRequest: number; onFileLink?: (path: string) => void }) {
  const [expanded, setExpanded] = useState(true);
  const focused = entries.some((entry) => entry.key === focusedEntryKey);
  useEffect(() => { if (focused && focusRequest > 0) setExpanded(true); }, [focused, focusRequest]);
  const bodies = entries.map((entry) => ({ entry, body: timelineItemText(entry.item) })).filter(({ body }) => body.trim());
  const preview = plainPreview(bodies[bodies.length - 1]?.body ?? "");
  return <div className="conversation__thinking">
    <button type="button" className="conversation__thinking-toggle" aria-expanded={expanded} onClick={() => setExpanded(open => !open)}>
      <WorkbenchMark size={14} mood={live ? "busy" : "still"} />
      <span className="conversation__thinking-label">{live ? "思考中" : "思考"}</span>
      <span className="conversation__thinking-preview" hidden={expanded}>{preview}</span>
      <span className="conversation__fold-chevron" data-open={expanded} aria-hidden="true" />
    </button>
    <div className="conversation__thinking-body" hidden={!expanded}>
      {bodies.map(({ entry, body }) => <div key={entry.key} data-entry-key={entry.key}><TruncatedText value={body} prose onFileLink={onFileLink} /></div>)}
    </div>
  </div>;
}

/** 连续工具成组：标题按类型汇总，组内每个工具一行，可逐项展开命令与输出。 */
function ToolBatch({ entries, focusedEntryKey, children }: { entries: TimelineEntry[]; focusedEntryKey: string; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  const busy = entries.some((entry) => liveStatus(entry.item));
  const shown = open || entries.some((entry) => entry.key === focusedEntryKey);
  return <div className="conversation__tool-batch">
    <button type="button" className="conversation__tool-batch-toggle" aria-expanded={shown} onClick={() => setOpen(!shown)}>
      <span className="conversation__tool-batch-title">{toolBatchTitle(entries)}</span>
      {busy && <span className="conversation__tool-batch-live">执行中</span>}
      <span className="conversation__fold-chevron" data-open={shown} aria-hidden="true" />
    </button>
    <div className="conversation__tool-batch-body" hidden={!shown}>{children}</div>
  </div>;
}

type TurnViewProps = {
  entries: TimelineEntry[];
  running: boolean;
  waiting: boolean;
  runningStatus: string;
  sessionKey: string;
  focusedEntryKey: string;
  focusRequest: number;
  taskTurnId: string;
  lastInTurn: boolean;
  onInspectEntry: (key: string) => void;
  onFileLink?: (path: string) => void;
  onRetryMissingReply?: () => void;
  row: (entry: TimelineEntry) => ReactNode;
};

/** 追加输入从原生发送位置开始新段，用户消息保留在过程卡片外。 */
function TurnView({ entries, running, waiting, runningStatus, sessionKey, focusedEntryKey, focusRequest, taskTurnId, lastInTurn, onInspectEntry, onFileLink, onRetryMissingReply, row }: TurnViewProps) {
  const turnId = entries[0]?.turnId ?? "";
  const processKey = `${turnId}:${entries[0]?.key ?? ""}`;
  const complete = !running;
  const turn = splitTurn(entries, running);
  const ended = lastInTurn && complete && entries.some((entry) => terminalTurn.has(text(entry.turnStatus)));
  const missingReply = ended && (!turn.final || turn.final.item.phase === "commentary");
  const [open, setOpenState] = useState(() => resolveInitialProcessOpen(sessionKey, processKey, complete));
  const [dismissedFocus, setDismissedFocus] = useState(-1);
  const wasComplete = useRef(complete);
  useEffect(() => {
    setOpenState((current) => {
      const next = nextProcessOpenOnCompleteChange({ wasComplete: wasComplete.current, complete, currentOpen: current });
      wasComplete.current = complete;
      rememberProcessOpen(sessionKey, processKey, next);
      return next;
    });
  }, [complete, sessionKey, processKey]);
  const focused = turn.process.some((entry) => entry.key === focusedEntryKey) && dismissedFocus !== focusRequest;
  const shown = !complete || open || focused;
  const toggle = () => {
    const next = !shown;
    if (!next) setDismissedFocus(focusRequest);
    rememberProcessOpen(sessionKey, processKey, next);
    setOpenState(next);
  };
  const durationMs = lastInTurn ? entries.find((entry) => typeof entry.turnDurationMs === "number")?.turnDurationMs : undefined;
  const summary = processSummary(turn.process, durationMs);
  const streaming = running && turn.final !== undefined;
  const showCard = turn.process.length > 0 || running && waiting;
  const body = processSegments(turn.process).map((segment) => {
    const first = segment.entries[0];
    if (segment.kind === "thinking") return <ThinkingRow key={first.key} entries={segment.entries} live={running && segment.entries.some((entry) => liveStatus(entry.item))}
      focusedEntryKey={focusedEntryKey} focusRequest={focusRequest} onFileLink={onFileLink} />;
    if (segment.kind === "text") return <div key={first.key} className="conversation__process-text">{row(first)}</div>;
    return <ToolBatch key={first.key} entries={segment.entries} focusedEntryKey={focusedEntryKey}>
      {segment.entries.map((entry) => taskTurnId && entry.turnId === taskTurnId && ["plan", "turnPlan"].includes(entry.item.type)
        ? <details key={entry.key} className="conversation__plan-history"><summary>查看完整计划记录</summary>{row(entry)}</details> : row(entry))}
    </ToolBatch>;
  });
  return <>
    {turn.users.map(row)}
    {(showCard || turn.final || missingReply || turn.attention.length > 0) && <section
      className={showCard ? `conversation__process${shown ? " is-open" : ""}${running ? " is-live" : ""}` : undefined}
      aria-label={showCard ? "本轮处理过程" : "本轮回复"}>
      {showCard && <>
        {running ? <div className="conversation__process-head" role="status">
          <WorkbenchMark size={18} mood="busy" />
          <span className="conversation__process-title">{runningStatus || "正在处理"}</span>
          {turn.process.length > 0 && <span className="conversation__process-meta">{turn.process.length} 条事件</span>}
        </div> : <button type="button" className="conversation__process-head" aria-expanded={shown} onClick={toggle}>
          <span className="conversation__process-check" aria-hidden="true">✓</span>
          <span className="conversation__process-title">已处理</span>
          <span className="conversation__process-meta" title={summary}>{summary ? `· ${summary}` : ""}</span>
          {turn.attention.length > 0 && <span className="conversation__process-flag">需要留意</span>}
          <span className="conversation__fold-chevron" data-open={shown} aria-hidden="true" />
        </button>}
        <div className="conversation__process-body" hidden={!shown}>
          {body.length ? body : runningStatus !== "发送中" && <p className="conversation__process-waiting">等待第一个事件…</p>}
        </div>
      </>}
      {turn.attention.length > 0 && <details className="conversation__process-attention">
        <summary><span role="status">有 {turn.attention.length} 项操作需要留意</span><span className="conversation__attention-hint">查看记录</span></summary>
        <ul>{turn.attention.map((entry, index) => <li key={entry.key}>
          <button type="button" onClick={() => onInspectEntry(entry.key)}>
            <span className="conversation__attention-title">{index + 1}. {label(entry.item)} · {title(entry.item)}</span>
            <span className="conversation__attention-reason">{failureReason(entry.item) || status(entry.item)}</span>
            <span className="conversation__attention-locate">定位</span>
          </button>
        </li>)}</ul>
      </details>}
      {turn.final && <div className="conversation__answer">
        <WorkbenchMark size={22} mood={streaming ? "busy" : waiting ? "idle" : "still"} className="conversation__answer-mark" />
        <div className="conversation__answer-body">
          {row(turn.final)}
          {streaming && <p className="conversation__answer-streaming" role="status">正在输出…</p>}
        </div>
      </div>}
      {missingReply && <p className="conversation__process-waiting" role="status">
        <span>本轮已结束，未生成最终回复。{showCard && "可展开处理记录查看此前的输出。"}</span>
        {onRetryMissingReply && <button type="button" className="conversation__missing-retry" onClick={onRetryMissingReply}>继续</button>}
      </p>}
    </section>}
  </>;
}

export function ConversationTimeline({ entries, onArtifact, onFileLink, onSaveAgent, onLoadDetail, initialCount = 80, taskTurnId = "", taskSummary, focusedEntryKey: requestedEntryKey = "", focusRequest: requestedFocusRequest = 0, onSubtask, readOnly = false, mediaThreadId = "", localImageUrl = toFileUrl, afterTurn, running = false, runningStatus = "", sessionKey = "", onRetryMissingReply }: {
  entries: TimelineEntry[];
  onArtifact: (path: string) => void;
  onFileLink?: (path: string) => void;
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
  localImageUrl?: (path: string) => string;
  afterTurn?: (turnId: string) => ReactNode;
  /** 当前会话仍有回合在执行；未结束的末尾回合展开过程并在卡片标题显示状态。 */
  running?: boolean;
  runningStatus?: string;
  /** 记住每轮手动展开状态的会话身份。 */
  sessionKey?: string;
  onRetryMissingReply?: () => void;
}) {
  const [inspected, setInspected] = useState<{ key: string; request: number; externalKey: string; externalRequest: number } | null>(null);
  const localFocus = inspected?.externalKey === requestedEntryKey && inspected.externalRequest === requestedFocusRequest ? inspected : null;
  const focusedEntryKey = localFocus?.key ?? requestedEntryKey;
  const focusRequest = localFocus?.request ?? requestedFocusRequest;
  const inspectEntry = (key: string) => setInspected({ key, request: focusRequest + 1, externalKey: requestedEntryKey, externalRequest: requestedFocusRequest });
  const subtasks = useMemo(() => conversationSubtasks(entries), [entries]);
  const [visibleCount, setVisibleCount] = useState(initialCount);
  useEffect(() => {
    if (!focusedEntryKey) return;
    const index = entries.findIndex((entry) => entry.key === focusedEntryKey);
    if (index >= 0) setVisibleCount((count) => Math.max(count, entries.length - index));
  }, [focusedEntryKey, entries]);
  const mainEntries = entries.filter((entry) => {
    if(entry.item.type === "hookRun" && !needsAttention(entry.item) && entry.key !== focusedEntryKey)return false;
    return foldKind(entry.item) !== "thinking" || timelineItemText(entry.item).trim();
  });
  const start = Math.max(0, mainEntries.length - visibleCount);
  const recentEntries = mainEntries.slice(start);
  const visibleTurns = new Set(recentEntries.map((entry) => entry.turnId));
  // 过程可分页，本轮输入始终留在过程卡片外。
  const users = mainEntries.slice(0, start).filter((entry) => foldKind(entry.item) === "user" && visibleTurns.has(entry.turnId));
  const hidden = start - users.length;
  const turns = new Map<string, TimelineEntry[]>();
  for (const entry of [...users, ...recentEntries]) {
    const turn = turns.get(entry.turnId) ?? [];
    turn.push(entry);
    turns.set(entry.turnId, turn);
  }
  const groups = [...turns.values()].flatMap((entries) => {
    const segments: TimelineEntry[][] = [];
    for (const entry of entries) {
      const current = segments[segments.length - 1];
      if (!current || foldKind(entry.item) === "user" && current.some(value => !["user", "check"].includes(foldKind(value.item)))) segments.push([entry]);
      else current.push(entry);
    }
    return segments;
  });
  const row = (entry: TimelineEntry) => <TimelineRow key={entry.key} entry={entry} focused={entry.key === focusedEntryKey} focusRequest={entry.key === focusedEntryKey ? focusRequest : 0} onArtifact={onArtifact} onFileLink={onFileLink} onSaveAgent={onSaveAgent} onLoadDetail={onLoadDetail} subtasks={subtasks} onSubtask={onSubtask} readOnly={readOnly} mediaThreadId={mediaThreadId} localImageUrl={localImageUrl} />;
  const summaryIndex = groups.findIndex((group) => taskTurnId && group.some((entry) => entry.turnId === taskTurnId));
  const lastInTurn = (index: number) => !groups.slice(index + 1).some(later => later[0].turnId === groups[index][0].turnId);
  const groupRunning = (group: TimelineEntry[], index: number) => running && !group.some((entry) => terminalTurn.has(text(entry.turnStatus))) &&
    (lastInTurn(index) || group.some(entry => liveStatus(entry.item)));
  return <>
    {hidden > 0 && <button className="conversation__timeline-more" onClick={() => setVisibleCount((count) => count + initialCount)}>显示更早的 {Math.min(hidden, initialCount)} 条记录（还有 {hidden} 条已加载）</button>}
    {groups.map((group, index) => <div className="conversation__timeline-segment" key={group[0].key} data-turn-id={group[0].turnId}>
      {index === summaryIndex && taskSummary}
      <TurnView entries={group.filter((entry) => entry.item.type !== "hookRun")} running={groupRunning(group, index)} waiting={index === groups.length - 1} lastInTurn={lastInTurn(index)}
        runningStatus={runningStatus} sessionKey={sessionKey || mediaThreadId} focusedEntryKey={focusedEntryKey} focusRequest={focusRequest}
        taskTurnId={taskTurnId} onInspectEntry={inspectEntry} onFileLink={readOnly ? undefined : onFileLink} onRetryMissingReply={index === groups.length - 1 ? onRetryMissingReply : undefined} row={row} />
      {group.some((entry) => entry.item.type === "hookRun") && <CheckGroup entries={group.filter((entry) => entry.item.type === "hookRun")} focusedEntryKey={focusedEntryKey} focusRequest={focusRequest}>{group.filter((entry) => entry.item.type === "hookRun").map(row)}</CheckGroup>}
      {lastInTurn(index) && afterTurn?.(group[0].turnId)}
    </div>)}
    {summaryIndex < 0 && taskSummary}
  </>;
}
