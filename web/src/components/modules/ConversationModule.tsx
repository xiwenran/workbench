import { larkApi } from "../../lib/lark-api.js";
import { ModuleConversationHistory } from "../ModuleConversationHistory.js";
import { notifyTurnCompleted, readDefaultApproval } from "../../lib/ui-preferences.js";
import { knowledgeChatRequest, type KnowledgeChatRequest } from '../../lib/knowledge-chat-request.js';
import { LarkDocumentMessage } from "../LarkDocumentMessage.js";
import { KnowledgePipelineReviewPanel } from "../KnowledgePipelineReviewPanel.js";
import { AuxWorkerTaskPanel } from "../AuxWorkerConnectionPanel.js";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type KeyboardEvent, type ClipboardEvent, type CSSProperties, type ReactNode } from "react";
import type { CodexThread, CodexTurn, ConversationApprovalInput, ConversationEvent, ConversationLink, ConversationTurnInput, ConversationTurnResult, NativeSkill } from "@core/conversation-types.js";
import type { OpenedHistoryDraft } from "../../lib/project-content-api.js";
import type { BootstrapState, WorkspaceDirectory } from "../../shared/contracts.js";
import { conversationApi, onConversationContinued, OPEN_LINKED_CONVERSATION, type ConversationPreferences, type KnowledgePreparationHandoff } from "../../lib/conversation-api.js";
import { nativeProductTurn, xiaohongshuProductApi, type ProductAttachment, type ProductEntry, type ProductTemplate } from "../../lib/xiaohongshu-product-api.js";
import { isTauriRuntime, setActiveTauriThread } from "../../lib/tauri-bridge.js";
import { groupSkills } from "../../lib/skill-groups.js";
import { toFileUrl } from "../../lib/helpers.js";
import { ConversationCollaboration, useCollaboration, collaborationExecutor } from "../ConversationCollaboration.js";
import { ConversationTimeline } from "../ConversationTimeline.js";
import { ConversationFilePreview, readFilePreview, type FilePreview } from "../ConversationFilePreview.js";
import { WorkbenchMark } from "../WorkbenchMark.js";
import { ConversationSubtaskViewer } from "../ConversationSubtaskViewer.js";
import { ConversationTaskSummary, conversationMediaUrl, currentTaskTurnId, newestTaskPlan, taskPlanView } from "../ConversationTaskSummary.js";
import { WorkbenchModal } from "../WorkbenchModal.js";
import { WorkbenchSelect } from "../WorkbenchSelect.js";
import type { CapturePlanPreview } from "@core/knowledge-capture-plan.js";
import { knowledgeApi } from "../../lib/knowledge-api.js";
import { WorkbenchContextMenu, type ContextMenuAction } from "../WorkbenchContextMenu.js";
import { conversationWorkflowContext, type ConversationWorkflow } from "@core/conversation-workflow.js";
import { messageWithKnowledgeReference } from '../../lib/knowledge-reference.js';
import { ConversationApproval, ConversationQuestion, type ApprovalRequest } from "../ConversationApproval.js";
import { ConversationPublishingPreview } from "../ConversationPublishingPreview.js";
import { ConversationDirectoryUpload, ProductDirectoryUploadDock } from "../ConversationDirectoryUpload.js";
import { ConversationControlBar } from "../ConversationControlBar.js";
import { ConversationNativePanel } from "../ConversationNativePanel.js";
import { emptyRuntime, runtimeEvent, runtimeTerminalTurn, type ConversationControls } from "../../lib/conversation-controls.js";
import { aiProviderApi } from "../../lib/ai-provider-client.js";
import type { AiProviderId } from "@core/ai-provider-types.js";
import { getNativeBridge } from "../../lib/native-bridge.js";
import { pastedAttachment, pastedFiles } from "../../lib/clipboard-attachments.js";
import { ImagePreview, type PreviewImage } from "../ImagePreview.js";
import { ConversationVisualInput } from "../ConversationVisualInput.js";
import { applyTimelineEvent, emptyLiveTimeline, retainLiveChecks, timelineItemText } from "../../lib/conversation-timeline.js";
import { mergeThreadMetadata, sessionMessages, sessionThreads, sessionTitle, sortSessionThreads, turnIsTerminal, useConversationSession, type PendingTurn } from "../../lib/conversation-session-state.js";
import { workspaceEnvironmentApi, type EnvironmentSnapshot } from "../../lib/workspace-environment-api.js";
import { WorkspaceEnvironment } from "../WorkspaceEnvironment.js";
import { ConversationInspector, InspectorTabs, type InspectorTab } from "../ConversationInspector.js";

type Item = { id?: string; type: string; [key: string]: unknown };
const EMPTY_CONTROLS: ConversationControls = {};
const COMPOSER_ICONS = {
  file: "M8 12v5a4 4 0 0 0 8 0V7a3 3 0 0 0-6 0v10a1 1 0 0 0 2 0V8",
  folder: "M3 7V5h6l2 2h10v13H3V7Z",
  draft: "M5 3h10l4 4v14H5V3Zm10 0v5h4M8 12h8M8 16h6",
  inbox: "M4 4h16v16H4V4Zm0 10h5l1 3h4l1-3h5",
  quote: "M4 5h6v7H6v5H3v-6l1-6Zm11 0h6v7h-4v5h-3v-6l1-6Z",
  sketch: "m4 17 10-10a3 3 0 0 1 4 4L8 21H3v-5l9-9M14 7l4 4",
  snapshot: "M3 4h18v16H3V4Zm0 4h18M7 6h.1M10 6h.1M9 16l3-3 3 3",
  goal: "M21 12a9 9 0 1 1-9-9M17 12a5 5 0 1 1-5-5M12 12l9-9M16 3h5v5",
  skill: "M9 3H4v6a3 3 0 1 1 0 6v5h5a3 3 0 1 1 6 0h5v-5a3 3 0 1 1 0-6V4h-5a3 3 0 1 0-6-1Z"
};
function ComposerMenuIcon({ kind }: {kind:keyof typeof COMPOSER_ICONS}) {
  return <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={COMPOSER_ICONS[kind]}/></svg>;
}
const CAPTURE_TYPE_LABELS: Record<string, string> = { idea: "想法", topic: "选题", "product-research": "商品资料", project: "项目记录", method: "方法论", insight: "认知", decision: "决策", "standard-doc": "独立规范", plan: "方案", review: "复盘", operation: "工作学习记录", article: "文章草稿" };

export function conversationError(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  return /already has an active writer/i.test(message)
    ? "该会话正被其他 Codex 客户端占用。已有记录可查看；请在原客户端释放会话后重试，或新建会话。"
    : message;
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((part) => contentText(part)).filter(Boolean).join("\n");
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return contentText(obj.text ?? obj.content ?? obj.message ?? "");
  }
  return "";
}

function originalThreadTitle(thread: CodexThread): string {
  return sessionTitle(thread, "", false);
}

export function threadTitle(thread: CodexThread): string {
  return sessionTitle(thread);
}

function itemText(item: Item): string {
  if (item.type === "dynamicToolCall") {
    const result = toolResult(item);
    return `${String(item.tool ?? "工作台工具")} · ${result?.summary ?? (item.success === false ? "执行失败" : "执行中")}`;
  }
  if (item.type === "commandExecution") return String(item.command ?? item.cmd ?? "执行命令");
  if (item.type === "fileChange") return "修改文件";
  return contentText(item.text ?? item.content ?? item.message ?? item.output ?? item.result);
}

function isImage(path: string): boolean { return /\.(png|jpe?g|webp|gif|svg)$/i.test(path); }
function isAbsoluteDirectory(path: string): boolean { return /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(path); }
export function withoutLegacyTemplateDraft(value: string): string {
  const legacy = /(?:^|\n)使用「[^」]+」作为商品图片参考。参考文件：[^\n]+?。请根据我接下来提供的商品资料制作，结果保存到[^\n]+?\/商品名\/批次\/，按主图、详情图、规格图分类。(?=\n|$)/g;
  return legacy.test(value) ? value.replace(legacy, "").replace(/^\n|\n$/, "") : value;
}
export function toolResult(item: Item): { summary?: string; artifactPaths?: string[] } | null {
  if (item.type !== "dynamicToolCall" || !Array.isArray(item.contentItems)) return null;
  const content = item.contentItems.find((entry: unknown) => entry && typeof entry === "object" &&
    typeof (entry as { text?: unknown }).text === "string") as { text: string } | undefined;
  if (!content) return null;
  try {
    const result: unknown = JSON.parse(content.text);
    if (!result || typeof result !== "object") return { summary: content.text };
    const obj = result as Record<string, unknown>;
    return {
      summary: typeof obj.summary === "string" ? obj.summary : content.text,
      artifactPaths: Array.isArray(obj.artifactPaths)
        ? obj.artifactPaths.filter((path): path is string => typeof path === "string" && path.startsWith("/") && !path.includes("/../"))
        : []
    };
  } catch { return { summary: content.text }; }
}
export function artifactPaths(item: Item): string[] {
  const direct = [item.path, item.outputPath, item.filePath].filter((p): p is string => typeof p === "string");
  const paths = Array.isArray(item.paths) ? item.paths.filter((p): p is string => typeof p === "string") : [];
  return [...new Set([...direct, ...paths, ...(toolResult(item)?.artifactPaths ?? [])])]
    .filter((p) => p.startsWith("/") && !p.includes("/../"));
}

type DirectoryPage = { threads: CodexThread[]; nextCursor: string | null; loading: boolean; error: string };
const emptyDirectoryPage = (): DirectoryPage => ({ threads: [], nextCursor: null, loading: false, error: "" });

export type ComposerDraftSource = {text:string;mask:string};
export function editComposerDraft(previous: ComposerDraftSource, text:string, user:boolean): ComposerDraftSource {
  let start=0;while(start<previous.text.length&&start<text.length&&previous.text[start]===text[start])start++;
  let suffix=0;while(suffix<previous.text.length-start&&suffix<text.length-start&&previous.text[previous.text.length-1-suffix]===text[text.length-1-suffix])suffix++;
  return {text,mask:previous.mask.slice(0,start)+(user?"1":"0").repeat(text.length-start-suffix)+(suffix?previous.mask.slice(-suffix):"")};
}
export function composerSource(source:ComposerDraftSource): import("@core/conversation-types.js").ComposerSource {
  const userRanges:Array<{start:number;end:number}>=[];
  for(let n=0;n<source.text.length;){if(source.mask[n]!=="1"){n++;continue;}const start=n;while(source.mask[n]==="1")n++;userRanges.push({start,end:n});}
  return {text:source.text,userRanges};
}

type ConversationDraft = Parameters<typeof conversationApi.saveClientState>[1];
type SharedDraft = ConversationDraft & { source?: ComposerDraftSource };
const desktopDrafts = new Map<string, SharedDraft>();
const desktopDraftListeners = new Set<() => void>();
const desktopDraftTimers = new Map<string, ReturnType<typeof setTimeout>>();

function subscribeDesktopDrafts(listener: () => void) {
  desktopDraftListeners.add(listener);
  return () => { desktopDraftListeners.delete(listener); };
}

function sameDraft(left: ConversationDraft, right: ConversationDraft) {
  return left.draft === right.draft && JSON.stringify(left.controls) === JSON.stringify(right.controls)
    && JSON.stringify(left.attachments ?? []) === JSON.stringify(right.attachments ?? []);
}

export function ConversationModule({ bootstrap, workspaceDirectories = [], selectedProjectId, initialSourcePath = "", skillConfigurationRevision = 0, preparationHandoff, onPreparationConsumed, onActivate, onSelectProject, onCwdChange, onAddWorkspaceDirectory, onReviewKnowledgeIngest, onReviewKnowledgeIntake, onPrepareKnowledge, onCaptureOutcome, onContinueKnowledgeSave, onReviewKnowledgeMaintenance, onReviewPipelineTopic, onKnowledgeRequest, embedded = false, reopenUnfinishedOnEntry = false, workflow, active = true, openThreadRequest, onThreadRequestConsumed, onThreadChange, onTurnCompleted, draftHandoff, onDraftHandoffConsumed, pinnedSkill, insertTextRequest, composerPlaceholder, emptyTitle, emptyMessage, productTemplates = [], onClearProductTemplate, attachmentLimit = 16, messageReference, onValidateReference, onClearMessageReference, onReferenceSent, draftScope, controlledWorkflow, productConversation, researchJobId }: {
  controlledWorkflow?: { threadId:string;disabled:boolean;start?:(text:string)=>Promise<void>;send:(text:string)=>Promise<{turnId:string}>;stop:()=>Promise<unknown>;formatEntries?:(entries:import('../../lib/conversation-timeline.js').TimelineEntry[])=>import('../../lib/conversation-timeline.js').TimelineEntry[];results?:ReactNode;attachmentPreview?:ReactNode;attachFiles?:(files:File[])=>void };
  bootstrap: BootstrapState | null;
  embedded?: boolean;
  reopenUnfinishedOnEntry?: boolean;
  pinnedSkill?: { name: string; path?: string };
  productConversation?: {
    projectId: string;
    task: ProductEntry;
    templates: ProductTemplate[];
  };
  insertTextRequest?: { requestId: string; text: string; threadId?: string; cwd?: string } | null;
  researchJobId?: string;
  composerPlaceholder?: string;
  emptyTitle?: string;
  emptyMessage?: string;
  productTemplates?: Array<{ id: string; name: string }>;
  onClearProductTemplate?: () => void;
  attachmentLimit?: 16 | 18;
  messageReference?: import('../../lib/knowledge-reference.js').KnowledgeMessageReference | null;
  draftScope?: 'knowledge';
  onKnowledgeRequest?: (request: KnowledgeChatRequest) => void | Promise<void>;
  onValidateReference?: (reference: import('../../lib/knowledge-reference.js').KnowledgeMessageReference) => Promise<void>;
  onClearMessageReference?: () => void;
  onReferenceSent?: (id: string) => void;
  workflow?: ConversationWorkflow;
  active?: boolean;
  openThreadRequest?: { requestId: string; threadId: string; cwd: string; draftState?: OpenedHistoryDraft["draftState"] } | null;
  onThreadRequestConsumed?: () => void;
  onThreadChange?: (threadId: string) => void;
  onTurnCompleted?: () => void;
  draftHandoff?: { requestId: string; cwd: string; text: string; attachments: NonNullable<ConversationTurnInput["attachments"]>; preserveExistingDraft?: boolean } | null;
  onDraftHandoffConsumed?: () => void;
  workspaceDirectories?: WorkspaceDirectory[];
  selectedProjectId: string;
  initialSourcePath?: string;
  skillConfigurationRevision?: number;
  preparationHandoff?: KnowledgePreparationHandoff | null;
  onPreparationConsumed?: (requestId: string) => void;
  onActivate?: () => void;
  onSelectProject?: (projectId: string) => void;
  onCwdChange?: (cwd: string) => void;
  onAddWorkspaceDirectory?: () => Promise<string | null>;
  onReviewKnowledgeIngest?: (value: import("../KnowledgeIngestPanel.js").KnowledgeIngestHandoff) => void;
  onReviewKnowledgeIntake?: (value: import("../KnowledgeIntakePanel.js").KnowledgeIntakeHandoff) => void;
  onPrepareKnowledge?: (kind: "intake" | "ingest") => void;
  onCaptureOutcome?: (record: import("@core/conversation-outcome.js").ConversationOutcome) => void;
  onReviewKnowledgeMaintenance?: (value: import("../../lib/conversation-api.js").KnowledgeMaintenanceHandoff) => void;
  onContinueKnowledgeSave?: (value: import("../KnowledgeSavePanel.js").KnowledgeSaveHandoff) => void;
  onReviewPipelineTopic?: (value: Extract<import('@core/echo-pipeline-review.js').PipelineReviewHandoff, { kind: 'topic' }>) => void;
}) {
  const productTemplate = productTemplates.length > 0;
  const projects = bootstrap?.projects ?? [];
  const businessDirectories = Object.entries(bootstrap?.businessWorkspaces ?? {})
    .filter(([kind]) => !["mobile", "video"].includes(kind)).map(([, entry]) => entry);
  const businessDirectory = (directory: string) => businessDirectories.find(entry => entry.path === directory);
  const listDirectory = (thread: CodexThread) => businessDirectories.find(entry => entry.id === thread.workbenchProjectId)?.path ?? thread.cwd;
  const workspaceName = bootstrap?.settings.workspaceName?.trim() || "工作台";
  const [cwd, setCwd] = useState(() => (embedded ? bootstrap?.projects.find((project) => project.id === selectedProjectId && project.status !== "missing")?.path : "") || bootstrap?.settings.projectRoot || "");
  useEffect(() => { onCwdChange?.(cwd); }, [cwd, onCwdChange]);
  const [linkedProjectId, setLinkedProjectId] = useState<string | null>(null);
  const project = projects.find((entry) => entry.id === linkedProjectId && entry.status !== "missing")
    ?? projects.find((entry) => entry.path === cwd && entry.status !== "missing")
    ?? Object.values(bootstrap?.businessWorkspaces ?? {}).find(entry => entry.path === cwd && entry.status !== "missing");
  const [threads, setThreads] = useState<CodexThread[]>([]);
  const [threadsLoading, setThreadsLoading] = useState(false);
  const [threadsError, setThreadsError] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [pipelineSource, setPipelineSource] = useState<import("@core/echo-pipeline-review.js").PipelineSource | null>(null);
  const [pipelineNotice, setPipelineNotice] = useState("");
  const [searchTerm, setSearchTerm] = useState("");
  const queryIdentity = useRef("");
  const autoLoadedDirectories = useRef(new Set<string>());
  queryIdentity.current = searchTerm;
  const [recentThreads, setRecentThreads] = useState<CodexThread[]>([]);
  const [recentCursor, setRecentCursor] = useState<string | null>(null);
  const [directoryPages, setDirectoryPages] = useState<Record<string, DirectoryPage>>({});
  const [openDirectories, setOpenDirectories] = useState<Record<string, boolean>>({});
  const [hiddenDirectories, setHiddenDirectories] = useState<string[]>([]);
  const [pinnedThreads, setPinnedThreads] = useState<Record<string, { cwd: string; title: string }>>({});
  const [sentAt, setSentAt] = useState<Record<string, number>>({});
  useEffect(() => embedded ? undefined : onConversationContinued(id => setSentAt(current => ({ ...current, [id]: Date.now() }))), [embedded]);
  const [preferencesLoaded, setPreferencesLoaded] = useState(false);
  const [preferencesError, setPreferencesError] = useState("");
  const [preferencesReload, setPreferencesReload] = useState(0);
  const [preferencesSaveRetry, setPreferencesSaveRetry] = useState(0);
  const preferencesQueue = useRef<Promise<unknown>>(Promise.resolve());
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [skillsRequested, setSkillsRequested] = useState(false);
  const [skillsError, setSkillsError] = useState("");
  const [skillSelectionNotice, setSkillSelectionNotice] = useState("");
  const [skillReadErrors, setSkillReadErrors] = useState<Array<{ path: string; message: string }>>([]);
  const [reloadKey, setReloadKey] = useState(0);
  const [skillReloadKey, setSkillReloadKey] = useState(0);
  const [loadedSkillRevision, setLoadedSkillRevision] = useState<number | null>(null);
  const skillsPending = skillsLoading || loadedSkillRevision !== skillConfigurationRevision;
  const [threadId, setThreadId] = useState("");
  useEffect(() => { onThreadChange?.(threadId); }, [threadId]);
  const [threadLink, setThreadLink] = useState<ConversationLink | null>(null);
  const [syncAudit, setSyncAudit] = useState<import("@core/echo-sync-audit.js").EchoSyncAudit | null>(null);
  useEffect(() => { setSyncAudit(null); }, [threadId]);
  const preparation = threadLink?.threadId === threadId ? threadLink.preparation : undefined;
  const chatAnalysis = threadLink?.threadId === threadId ? threadLink.chatAnalysis : undefined;
  const [collaborationRevision, setCollaborationRevision] = useState(0);
  const ordinaryHostTask = threadLink?.threadId === threadId && Boolean(threadLink.hostTask);
  const controllerContinuation = threadLink?.threadId === threadId ? threadLink.controllerContinuation : undefined;
  const controllerUnavailable = Boolean(controllerContinuation && controllerContinuation.state !== "active");
  const collaborationSupported = !isTauriRuntime();
  const collaboration = useCollaboration(threadId, collaborationSupported && !preparation && !chatAnalysis && !ordinaryHostTask, collaborationRevision);
  const independentExecutor = Boolean((threadLink?.threadId === threadId && threadLink.collaboration?.role === "executor") || collaborationExecutor(collaboration.snapshot.tasks, threadId));
  const consumedPreparations = useRef(new Set<string>());
  const [turns, setTurns] = useState<CodexTurn[]>([]);
  const [threadLoading, setThreadLoading] = useState(false);
  const [threadError, setThreadError] = useState("");
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [olderLoading, setOlderLoading] = useState(false);
  const [olderError, setOlderError] = useState("");
  const session = useConversationSession();
  const { activeTurn, status, stopPending } = session.state;
  const [liveTimeline, setLiveTimeline] = useState(emptyLiveTimeline);
  const [liveTaskPlan, setLiveTaskPlan] = useState<ConversationEvent | null>(null);
  const taskTurnRef = useRef("");
  const [draft, setDraftState] = useState("");
  const [working, setWorking] = useState(false);
  const draftSource = useRef<ComposerDraftSource>({text:"",mask:""});
  const knowledgePaste = useRef(false);
  const sourceCache = useRef(new Map<string,ComposerDraftSource>());
  function setDraft(value: string | ((current:string)=>string)) {
    setDraftState(current=>{
      const text=typeof value==="function"?value(current):value;
      const previous=draftSource.current.text===current?draftSource.current:{text:current,mask:"0".repeat(current.length)};
      draftSource.current=typeof value==="function"?editComposerDraft(previous,text,false):{text,mask:"0".repeat(text.length)};
      return text;
    });
  }
  function restoreDraft(text:string,key:string) {
    const cached=sourceCache.current.get(key);
    draftSource.current=cached?.text===text?cached:{text,mask:"0".repeat(text.length)};
    setDraftState(text);
  }
  const [larkMessages, setLarkMessages] = useState<import("@core/lark-document-types.js").LarkDocumentMessage[]>([]);
  useEffect(()=>{
    let active=true;setLarkMessages([]);
    if(threadId && !isTauriRuntime()) void larkApi.documentMessages(threadId).then(messages=>{if(active)setLarkMessages(current=>[...messages.filter(message=>!current.some(value=>value.request?.id === message.request?.id)),...current]);}).catch(cause=>{if(active)setLarkMessages([{kind:"result",message:cause instanceof Error?cause.message:"飞书记录未能读取，请稍后刷新"}]);});
    return ()=>{active=false;};
  },[threadId]);
  const [researchAuthorizationMessage, setResearchAuthorizationMessage] = useState("");
  const [researchAuthorizationPending, setResearchAuthorizationPending] = useState(false);
  const composerTextarea = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (active && messageReference) composerTextarea.current?.focus(); }, [active, messageReference?.id]);
  useLayoutEffect(() => {
    const input = composerTextarea.current;
    if (!input) return;
    const resize = () => { input.style.height = "auto"; input.style.height = `${input.scrollHeight}px`; };
    resize();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize);
    if (input.parentElement) observer?.observe(input.parentElement);
    return () => observer?.disconnect();
  }, [draft]);
  const [controlsByThread, setControlsByThread] = useState<Record<string, ConversationControls>>({});
  const [attachments, setAttachments] = useState<NonNullable<ConversationTurnInput["attachments"]>>([]);
  const [attachmentPreview, setAttachmentPreview] = useState<{ images: PreviewImage[]; index: number } | null>(null);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const [pasteBusy, setPasteBusy] = useState(false);
  const pasteBusyRef = useRef(false);
  const [runtime, setRuntime] = useState(() => emptyRuntime());
  const [manageOpen, setManageOpen] = useState(false);
  const [inputAction, setInputAction] = useState<"steer" | "queue" | "switch">("steer");
  const runningInputAction = researchAuthorizationPending && inputAction === "steer" ? "queue" : inputAction;
  const [queuedMessage, setQueuedMessage] = useState<ConversationTurnInput | null>(null);
  const [followupSendingThread, setFollowupSendingThread] = useState("");
  const [lastExecution, setLastExecution] = useState<NonNullable<import("@core/conversation-types.js").ConversationTurnResult["execution"]> | null>(null);
  const [clientStateLoaded, setClientStateLoaded] = useState(false);
  const draftCache = useRef<Record<string, { draft: string; controls?: ConversationControls; attachments?: NonNullable<ConversationTurnInput["attachments"]> }>>({});
  const productDraftScope = productConversation ? `product:${productConversation.task}:` : "";
  const draftKey = threadId || `new:${productDraftScope}${workflow ? workflow.kind + ":" + workflow.tool + ":" : draftScope ? draftScope + ':' : ""}${cwd}`;
  const sharedDraftKey = isTauriRuntime() ? threadId : "";
  const sharedDraft = useSyncExternalStore(subscribeDesktopDrafts, () => desktopDrafts.get(sharedDraftKey));
  const observedDraft = useRef<{ key: string; shared: SharedDraft | undefined; local: ConversationDraft; sending: boolean } | null>(null);
  const productLaunch = useRef<{ key: string; requestId: string } | null>(null);
  const productSubmission = useRef<{ key: string; submissionId: string } | null>(null);
  const productMaterials = useRef<{ threadId: string; files: ProductAttachment[] } | null>(null);
  const productHistoryRequest = useRef(0);
  useEffect(() => { if (active && productConversation) setActiveTauriThread(threadId); }, [active, productConversation?.task, threadId]);
  useEffect(() => { if (active && !threadId && !productConversation) setActiveTauriThread(""); }, [active, threadId, productConversation]);
  function persistDraft(key: string, value: Parameters<typeof conversationApi.saveClientState>[1]) {
    if (isTauriRuntime() && value.controls?.mode === "plan") value = { ...value, controls: { ...value.controls, mode: "default" } };
    const native = productMaterials.current;
    if (native?.threadId !== key) return conversationApi.saveClientState(key, value);
    const { attachments } = nativeProductTurn({ text: value.draft, attachments: value.attachments }, native.files);
    return conversationApi.saveProductDraft(key, { ...value, attachments });
  }
  function shareDesktopDraft(key: string, value: SharedDraft, saveNow = false) {
    desktopDrafts.set(key, value);
    for (const listener of desktopDraftListeners) listener();
    clearTimeout(desktopDraftTimers.get(key));
    const { source: _source, ...stored } = value;
    const save = () => {
      desktopDraftTimers.delete(key);
      void persistDraft(key, stored).catch(cause => setError(`草稿未保存：${conversationError(cause)}`));
    };
    if (saveNow) save();
    else desktopDraftTimers.set(key, setTimeout(save, 400));
  }

  function consumeSubmittedDraft(key: string, sent: string, sentAttachments: typeof attachments, planned: boolean) {
    if (!isTauriRuntime()) return;
    const shared = desktopDrafts.get(key);
    if (!shared) return;
    const current = currentDraftKey.current === key ? draftSource.current : undefined;
    const source = shared.draft === sent
      ? current && current.text !== sent ? current : undefined
      : shared.source;
    const value = {
      ...shared,
      draft: shared.draft === sent ? source?.text ?? "" : shared.draft,
      source,
      controls: planned && shared.controls?.mode === "plan" ? { ...shared.controls, mode: "default" as const } : shared.controls,
      attachments: shared.attachments?.filter(file => !sentAttachments.some(sentFile =>
        sentFile.path === file.path && sentFile.type === file.type))
    };
    draftCache.current[key] = value;
    if (!sameDraft(value, shared)) shareDesktopDraft(key, value, true);
  }
  const newChatCwd=useRef(cwd);
  useEffect(()=>{if(!threadId)newChatCwd.current=cwd;},[threadId,cwd]);
  const [draftOwner, setDraftOwner] = useState(draftKey);
  const currentDraftKey = useRef(draftKey);
  currentDraftKey.current = draftKey;
  const [defaultProvider, setDefaultProvider] = useState<AiProviderId>("openai");
  useEffect(() => {
    let active = true;
    void aiProviderApi.status().then(snapshot => { if (active) setDefaultProvider(snapshot.defaultProvider); }).catch(() => {if(active)setError('AI 服务状态读取失败，请刷新状态。');});
    return () => { active = false; };
  }, []);
  const savedControls = controlsByThread[draftKey];
  const nativeDesktop = isTauriRuntime();
  const approvalLocked = Boolean(preparation || chatAnalysis || controllerContinuation || controlledWorkflow || independentExecutor
    || (cwd && bootstrap?.businessWorkspaces?.publishing?.path === cwd)
    || (threadLink?.threadId === threadId && "rustReadOnly" in threadLink && threadLink.rustReadOnly === true));
  const defaultApproval = readDefaultApproval();
  const previousApproval = savedControls?.approvalMode;
  const controls: ConversationControls = { ...(savedControls ?? EMPTY_CONTROLS), provider: savedControls ? savedControls.provider ?? "openai" : threadId ? "openai" : defaultProvider,
    ...(nativeDesktop && !controlledWorkflow && !preparation && !chatAnalysis && !controllerContinuation && !independentExecutor ? { mode: savedControls?.mode ?? "default" } : {}),
    ...(nativeDesktop ? { desktopApprovalMode: approvalLocked ? undefined : savedControls?.desktopApprovalMode ??
      (previousApproval === "request" || previousApproval === "auto" ? previousApproval : defaultApproval === "request" ? "request" : "auto") }
      : savedControls?.approvalMode || preparation ? {} : { approvalMode: defaultApproval, ...(defaultApproval === "full" && !savedControls?.permissions ? { permissions: ":danger-full-access" } : {}) }) };
  function matchesProductWorkspace(link: ConversationLink | null | undefined, directory: string) {
    return link?.cwd === directory && (!link.projectId || link.projectId === productConversation?.projectId);
  }
  const appliedDefault=useRef('');
  useEffect(()=>{const key=draftKey+':'+defaultProvider;if(threadId||!clientStateLoaded||draftOwner!==draftKey||draft.trim()||attachments.length||appliedDefault.current===key)return;appliedDefault.current=key;setControlsByThread(old=>({...old,[draftKey]:{...old[draftKey],provider:defaultProvider,model:undefined,effort:undefined,serviceTier:undefined}}));},[defaultProvider,clientStateLoaded,draftOwner,draftKey,threadId]);
  const [directoryMenuOpen, setDirectoryMenuOpen] = useState(false);
  const [directoryPicking, setDirectoryPicking] = useState(false);
  const directoryAnchor = useRef<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const controlledFilePicker = useRef<HTMLInputElement | null>(null);
  const messagesRef = useRef<HTMLDivElement | null>(null);
  const followMessages = useRef(true);
  const historyScrollTop = useRef(0);
  const olderPageAnchor = useRef<{ node: HTMLElement; top: number } | null>(null);
  const [showLatest, setShowLatest] = useState(false);
  const [panelWidth, setPanelWidth] = useState(() => {
    try { const value = Number(window.localStorage?.getItem("tuyan.conversation.panelWidth")); return value >= 320 && value <= 720 ? value : 400; } catch { return 400; }
  });
  const [mainWidth, setMainWidth] = useState(0);
  const panelMax = mainWidth >= 840 ? Math.min(720, mainWidth - 520) : Math.min(720, Math.max(320, mainWidth));
  const visiblePanelWidth = Math.min(panelWidth, panelMax);
  useEffect(() => {
    const node = mainRef.current;
    if (!node) return;
    const measure = () => setMainWidth(node.getBoundingClientRect().width);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(node); window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, []);
  useEffect(() => { try { window.localStorage?.setItem("tuyan.conversation.panelWidth", String(panelWidth)); } catch { /* 本机存储不可用时仍可调整本次宽度。 */ } }, [panelWidth]);
  useEffect(() => {
    if (!directoryMenuOpen) return;
    const close = (event: globalThis.MouseEvent) => { if (!directoryAnchor.current?.contains(event.target as Node)) setDirectoryMenuOpen(false); };
    const escape = (event: globalThis.KeyboardEvent) => { if (event.key === "Escape") { setDirectoryMenuOpen(false); directoryAnchor.current?.querySelector<HTMLButtonElement>(".conversation__cwd-trigger")?.focus(); } };
    document.addEventListener("mousedown", close); document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", escape); };
  }, [directoryMenuOpen]);
  const [visualInput, setVisualInput] = useState<"sketch" | "snapshot" | null>(null);
  const [manageAction, setManageAction] = useState("rename");
  const [manageTarget, setManageTarget] = useState<{ id: string; cwd: string } | null>(null);
  const [conversationMenu, setConversationMenu] = useState<{ id: string; cwd: string; title: string; header: boolean; x: number; y: number; trigger?: HTMLElement } | null>(null);
  useEffect(() => { setConversationMenu(null); }, [threadId, cwd, active, manageOpen]);
  const [skillMenuOpen, setSkillMenuOpen] = useState(false);
  useEffect(()=>{if(!skillMenuOpen)return;const close=(event:globalThis.MouseEvent)=>{const node=event.target as HTMLElement;if(!node.closest('.conversation__skill-menu,.conversation__composer textarea'))setSkillMenuOpen(false);};document.addEventListener('mousedown',close);return()=>document.removeEventListener('mousedown',close);},[skillMenuOpen]);
  useEffect(() => { if (conversationMenu || skillMenuOpen || manageOpen || !active) setDirectoryMenuOpen(false); }, [conversationMenu, skillMenuOpen, manageOpen, active]);
  const [slashStart, setSlashStart] = useState<number | null>(null);
  const [skillFocus, setSkillFocus] = useState(0);
  const [selectedSource, setSelectedSource] = useState(initialSourcePath);
  const [notice, setNotice] = useState("");
  const [environmentOpen, setEnvironmentOpen] = useState(false);
  const [environment, setEnvironment] = useState<EnvironmentSnapshot | null>(null);
  const [environmentLoading, setEnvironmentLoading] = useState(false);
  const [environmentError, setEnvironmentError] = useState("");
  const [environmentNotice, setEnvironmentNotice] = useState("");
  const [environmentBusy, setEnvironmentBusy] = useState("");
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("preview");
  const [skills, setSkills] = useState<NativeSkill[]>([]);
  const [selectedSkills, setSelectedSkills] = useState<Array<{ name: string; path: string }>>([]);
  const pinnedSkillMatch = pinnedSkill ? skills.filter((skill) => skill.name === pinnedSkill.name && (!pinnedSkill.path || skill.path === pinnedSkill.path) && skill.enabled !== false) : [];
  const pinnedSkillAvailable = !pinnedSkill || pinnedSkillMatch.length === 1;
  const effectiveSkills = chatAnalysis ? [] : pinnedSkill && pinnedSkillAvailable
    ? [...selectedSkills.filter((skill) => skill.name !== pinnedSkill.name), { name: pinnedSkill.name, path: pinnedSkillMatch[0]!.path }]
    : selectedSkills;
  useEffect(() => { if (pinnedSkill) setSkillsRequested(true); }, [pinnedSkill?.name, pinnedSkill?.path]);
  const lastInsertTextRequest = useRef("");
  useEffect(() => {
    if (!clientStateLoaded || !insertTextRequest || lastInsertTextRequest.current === insertTextRequest.requestId || insertTextRequest.threadId && (threadId !== insertTextRequest.threadId || threadLoading || cwd !== insertTextRequest.cwd)) return;
    lastInsertTextRequest.current = insertTextRequest.requestId;
    setDraft((current) => current.trim() ? `${current.trimEnd()}\n${insertTextRequest.text}` : insertTextRequest.text);
  }, [clientStateLoaded, insertTextRequest, threadId, threadLoading, cwd]);
  useEffect(() => {
    if (clientStateLoaded && productTemplate) setDraft(current => withoutLegacyTemplateDraft(current));
  }, [clientStateLoaded, productTemplates.map(template => template.id).join("|")]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [subtaskView, setSubtaskView] = useState<{ parentId: string; childId: string } | null>(null);
  useEffect(() => { setSubtaskView(null); }, [threadId]);
  const [selectedArtifact, setSelectedArtifact] = useState("");
  const [filePreview,setFilePreview]=useState<FilePreview | null>(null);
  const previewRequest=useRef(0);
  const previewImage=useRef<string|null>(null);
  function releasePreviewImage(){if(previewImage.current){URL.revokeObjectURL(previewImage.current);previewImage.current=null;}}
  useEffect(()=>()=>{++previewRequest.current;releasePreviewImage();},[]);
  useEffect(()=>{++previewRequest.current;releasePreviewImage();setFilePreview(null);},[threadId]);
  useEffect(()=>{if(!previewOpen){++previewRequest.current;releasePreviewImage();}},[previewOpen]);
  const [taskDetailFocus, setTaskDetailFocus] = useState({ key: "", request: 0 });
  const [error, setError] = useState("");
  const sendLock = useRef(false);
  const entryLookup = useRef<AbortController | null>(null);
  const pendingSubmission = useRef<{ id: string; threadId: string; accept: (turnId: string) => void } | undefined>(undefined);
  const sentWorkflowByThread = useRef<Record<string, string>>({});
  const readSeq = useRef(0);
  const usageEventSeq = useRef(0);
  const threadEpoch = useRef(0);
  const readAbort = useRef<AbortController | null>(null);
  const olderAbort = useRef<AbortController | null>(null);
  const eventEpochRef = useRef("");
  const eventAfterRef = useRef("");
  const listSeq = useRef(0);
  const freshThreadIds = useRef(new Set<string>());
  const composingRef = useRef(false);
  const cwdInputRef = useRef<HTMLInputElement | null>(null);

  const lastTurn = turns.at(-1);
  const running = (!!lastTurn && !turnIsTerminal(lastTurn)) || (runtime.threadId === threadId && runtime.busy);
  const timelineRunning = running || activeTurn?.threadId === threadId;
  const capture = preparation?.workflowId === "obsidian-capture" && !preparation.intake && !preparation.ingest;
  const syncPreparation = preparation?.workflowId === "obsidian-sync" ? preparation.sync : undefined;
  const captureStatus = threads.find(value => value.id === threadId)?.status;
  const captureIdle = ["idle", "notLoaded"].includes(typeof captureStatus === "string" ? captureStatus : captureStatus?.type ?? "");
  const captureItem = (capture || syncPreparation) && captureIdle && lastTurn?.status === "completed" && !running && !activeTurn && !threadLoading
    ? lastTurn.items?.filter(item => item.type === "agentMessage" && item.phase === "final_answer").at(-1) : undefined;
  const captureKey = captureItem?.phase === "final_answer" && typeof captureItem.id === "string" ? `${threadId}:${lastTurn!.id}:${captureItem.id}` : "";
  const [captureDraft, setCaptureDraft] = useState<{ key: string; text: string; sha256: string } | null>(null);
  const [capturePlan, setCapturePlan] = useState<{ key: string; preview: CapturePlanPreview } | null>(null);
  const [captureType, setCaptureType] = useState("operation");
  const [captureTitle, setCaptureTitle] = useState("知识记录");
  const [captureCategory, setCaptureCategory] = useState("engineering_project");
  const [captureConcepts, setCaptureConcepts] = useState<{ name: string; reason: string }[]>([]);
  const [maintenanceSuggestion, setMaintenanceSuggestion] = useState<{ key: string; workflow: "publication" | "profile"; preview: import("../../lib/knowledge-maintenance-api.js").MaintenancePreview } | null>(null);
  const [maintenanceNotice, setMaintenanceNotice] = useState("");
  const [captureSuggestionNotice, setCaptureSuggestionNotice] = useState("");
  const captureFieldsEdited = useRef(false);
  const [captureCandidates, setCaptureCandidates] = useState<string[]>([]);
  const [captureDirectory, setCaptureDirectory] = useState("");
  const [captureRoots, setCaptureRoots] = useState<string[]>([]);
  const [captureEntries, setCaptureEntries] = useState<{ path: string; type: "file" | "directory"; name: string }[]>([]);
  const [captureError, setCaptureError] = useState(""); const [captureSaving, setCaptureSaving] = useState(false);
  const captureLock = useRef(false); const captureView = useRef({ key: "", epoch: 0 });
  const captureProjectId = syncPreparation?.projectId ?? selectedProjectId;
  const captureViewKey = `${captureKey}:${captureProjectId}:${active}`;
  if (captureView.current.key !== captureViewKey) captureView.current = { key: captureViewKey, epoch: captureView.current.epoch + 1 };
  useEffect(() => () => { captureView.current = { key: "", epoch: captureView.current.epoch + 1 }; }, []);
  const captureTarget = (syncPreparation ? [...projects, ...Object.values(bootstrap?.businessWorkspaces ?? {})] : projects)
    .find(value => value.id === captureProjectId && value.status !== "missing");
  useEffect(() => { setCapturePlan(null); setCaptureCandidates([]); setCaptureEntries([]); setCaptureDirectory(""); }, [captureViewKey]);
  useEffect(() => { setCapturePlan(null); }, [captureType, captureTitle, captureCategory, captureCandidates, captureConcepts]);
  useEffect(() => { captureFieldsEdited.current = false; setCaptureType("operation"); setCaptureTitle("知识记录"); setCaptureCategory("engineering_project"); setCaptureConcepts([]); setCaptureSuggestionNotice(""); }, [captureKey]);
  useEffect(() => {
    if (!capturePlan) return;
    const ownerThread = threadId; const id = capturePlan.preview.planId;
    return () => { void conversationApi.cancelCapturePlan(ownerThread, id).catch(cause => setCaptureError(`预览释放未核实：${conversationError(cause)}`)); };
  }, [capturePlan, threadId]);
  useEffect(() => {
    let cancelled = false; setCaptureDraft(null); setCaptureError(""); setMaintenanceSuggestion(null); setMaintenanceNotice("");
    if (captureKey && previewOpen) void (async () => {
      try {
        let offset = 0; let serialized = "";
        do {
          const page = await conversationApi.readItemDetail(threadId, lastTurn!.id, String(captureItem!.id), offset);
          serialized += page.text;
          if (page.nextOffset === null) break;
          if (page.nextOffset <= offset) throw new Error("完整稿读取未完成，请重新打开预览。");
          offset = page.nextOffset;
        } while (!cancelled);
        if (cancelled) return;
        const item = JSON.parse(serialized) as Item;
        if (item.id !== captureItem!.id || item.type !== "agentMessage" || item.phase !== "final_answer" || item.truncated || item.historyTextTruncated || typeof item.text !== "string" || !item.text.trim()) throw new Error("这份稿件尚未完整完成，暂不能保存。");
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(item.text));
        const sha256 = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
        if (!cancelled) setCaptureDraft({ key: captureKey, text: item.text, sha256 });
        if (!cancelled && preparation?.maintenanceTools === 1) {
          try {
            const { suggestion } = await conversationApi.readMaintenanceSuggestion(threadId, { turnId: lastTurn!.id, itemId: String(captureItem!.id), expectedTextSha256: sha256 });
            if (!cancelled && suggestion) setMaintenanceSuggestion({ key: captureViewKey, ...suggestion });
          } catch (cause) { if (!cancelled) setMaintenanceNotice(conversationError(cause)); }
        }
        if (!cancelled && !syncPreparation) {
          try {
            const { suggestion } = await conversationApi.readCaptureSuggestion(threadId, { turnId: lastTurn!.id, itemId: String(captureItem!.id), expectedTextSha256: sha256 });
            if (!cancelled) {
              if (suggestion && !captureFieldsEdited.current) { setCaptureType(suggestion.recordType); setCaptureTitle(suggestion.title); setCaptureCategory(suggestion.planCategory ?? "engineering_project"); setCaptureConcepts(suggestion.concepts); setCaptureSuggestionNotice("AI 已提供分类、标题和概念建议，可修改后确认。"); }
              else if (suggestion) setCaptureSuggestionNotice("AI 建议已读取，已保留本次手动修改。");
              else setCaptureSuggestionNotice("当前回合没有结构化建议，可手动填写；概念留空时按正文关键词整理。");
            }
          } catch (cause) { if (!cancelled) setCaptureSuggestionNotice(`分类建议暂不可用：${conversationError(cause)}。可继续手动填写。`); }
        }
      } catch (cause) { if (!cancelled) setCaptureError(conversationError(cause)); }
    })();
    return () => { cancelled = true; };
  }, [captureViewKey, previewOpen]);
  async function saveCaptureDraft() {
    if (captureLock.current || sendLock.current || working || !captureTarget || !captureDraft || captureDraft.key !== captureKey || !onContinueKnowledgeSave) return;
    const view = captureView.current; const projectId = captureTarget.id;
    const input = { projectId, turnId: lastTurn!.id, itemId: String(captureItem!.id), expectedTextSha256: captureDraft.sha256, confirmed: true as const, ...(capturePlan?.key === captureViewKey ? { planId: capturePlan.preview.planId } : {}) };
    captureLock.current = true; setCaptureSaving(true); setCaptureError("");
    try {
      const result = syncPreparation
        ? await knowledgeApi.saveSyncDraft({ projectId, runId: syncPreparation.runId, threadId, turnId: input.turnId, itemId: input.itemId, expectedTextSha256: input.expectedTextSha256, confirmed: true })
        : await conversationApi.saveCaptureDraft(threadId, input);
      const validId = (value: unknown) => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
      if (result.projectId !== projectId || !validId(result.requestId) || !validId(result.contentId) || !Number.isFinite(result.createdAt)) throw new Error("保存结果归属未核实，请到原项目核对文稿。");
      if (captureView.current === view) onContinueKnowledgeSave(result);
    } catch (cause) { if (captureView.current === view) setCaptureError(`保存未核实：${conversationError(cause)}。请先核对原项目文稿，不会自动重试。`); }
    finally { captureLock.current = false; setCaptureSaving(false); }
  }
  async function captureFolder(directory?: string) {
    const view = captureView.current;
    try {
      const status = await knowledgeApi.status();
      const selected = directory ?? status.connection?.allowedDirectories[0];
      if (!selected) throw new Error("请先连接知识库并选择允许目录");
      const listed = await knowledgeApi.list(selected);
      if (listed.truncated) throw new Error("目录清单已截断，请选择更具体的允许目录");
      if (captureView.current === view) { setCaptureRoots(status.connection!.allowedDirectories); setCaptureDirectory(selected); setCaptureEntries(listed.entries); }
    } catch (cause) { if (captureView.current === view) setCaptureError(conversationError(cause)); }
  }
  async function prepareCapturePlan() {
    if (captureLock.current || !captureTarget || !captureDraft || captureDraft.key !== captureKey || working) return;
    const view = captureView.current;
    captureLock.current = true; setCaptureSaving(true); setCaptureError(""); setCapturePlan(null);
    try {
      const preview = await conversationApi.prepareCapturePlan(threadId, { projectId: captureTarget.id, turnId: lastTurn!.id, itemId: String(captureItem!.id), expectedTextSha256: captureDraft.sha256, recordType: captureType, title: captureTitle, candidatePaths: captureCandidates, concepts: captureConcepts, ...(captureType === "plan" ? { planCategory: captureCategory } : {}) });
      if (captureView.current === view) setCapturePlan({ key: captureViewKey, preview });
    } catch (cause) { if (captureView.current === view) setCaptureError(conversationError(cause)); }
    finally { captureLock.current = false; setCaptureSaving(false); }
  }

  useEffect(() => {
    let active = true;
    void conversationApi.clientState().then((state) => {
      if (!active) return;
      draftCache.current = {...state,...draftCache.current};
      setControlsByThread(old=>({...Object.fromEntries(Object.entries(state).filter(([, value]) => value.controls).map(([id, value]) =>
        [id, isTauriRuntime() && value.controls?.mode === "plan" ? { ...value.controls, mode: "default" } : value.controls!])),...old}));
      const initial = state[currentDraftKey.current];
      if (initial) { setDraft((current) => current || initial.draft); setAttachments(initial.attachments ?? []); }
      setClientStateLoaded(true);
    }).catch((cause) => { if (active) setError(`草稿恢复失败：${conversationError(cause)}`); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!clientStateLoaded || draftOwner !== draftKey || working || sharedDraftKey) return;
    const value = { draft, controls, attachments };
    if(draftSource.current.text===draft)sourceCache.current.set(draftKey,draftSource.current);
    draftCache.current[draftKey] = value;
    const timer = setTimeout(() => { void persistDraft(draftKey, value).catch((cause) => setError(`草稿未保存：${conversationError(cause)}`)); }, 400);
    return () => clearTimeout(timer);
  }, [draftKey, draftOwner, draft, controls, attachments, clientStateLoaded, working, sharedDraftKey]);
  useLayoutEffect(() => {
    if (!sharedDraftKey || !clientStateLoaded || draftOwner !== sharedDraftKey) {
      observedDraft.current = null;
      return;
    }
    const prior = observedDraft.current?.key === sharedDraftKey ? observedDraft.current : null;
    // While a send is pending, keep the last intact draft available to the other entry.
    if (working) {
      if (prior) prior.sending = true;
      return;
    }
    const local = { draft, controls, attachments };
    if (sharedDraft && sharedDraft !== prior?.shared) {
      let value = sharedDraft;
      if (prior?.sending) {
        const draftWasEdited = sharedDraft.draft !== prior.local.draft;
        const attachmentsWereEdited = JSON.stringify(sharedDraft.attachments) !== JSON.stringify(prior.local.attachments);
        value = {
          draft: draftWasEdited ? sharedDraft.draft : draft,
          source: draftWasEdited ? sharedDraft.source : draftSource.current,
          attachments: attachmentsWereEdited ? sharedDraft.attachments : attachments,
          controls: controls.mode !== prior.local.controls?.mode
            ? { ...sharedDraft.controls, mode: controls.mode }
            : sharedDraft.controls
        };
        if (!sameDraft(value, sharedDraft)) shareDesktopDraft(sharedDraftKey, value);
        else value = sharedDraft;
      }
      draftCache.current[sharedDraftKey] = value;
      if (value.source) sourceCache.current.set(sharedDraftKey, value.source);
      else sourceCache.current.delete(sharedDraftKey);
      restoreDraft(value.draft, sharedDraftKey);
      if (!sameDraft(value, local)) {
        setAttachments(value.attachments ?? []);
        setControlsByThread(old => ({ ...old, [sharedDraftKey]: value.controls ?? EMPTY_CONTROLS }));
      }
      observedDraft.current = { key: sharedDraftKey, shared: value, local: value, sending: false };
      return;
    }
    const finishedSending = prior?.sending;
    if (prior) prior.sending = false;
    if ((!active && !finishedSending) || (prior && sameDraft(local, prior.local))) return;
    const value: SharedDraft = { ...local, source: draftSource.current.text === draft ? draftSource.current : undefined };
    draftCache.current[sharedDraftKey] = value;
    if (value.source) sourceCache.current.set(sharedDraftKey, value.source);
    observedDraft.current = { key: sharedDraftKey, shared: value, local, sending: false };
    shareDesktopDraft(sharedDraftKey, value);
  });
  useEffect(() => {
    if (!clientStateLoaded || draftOwner === draftKey) return;
    const previous = draftCache.current[draftOwner];
    if (previous && !(isTauriRuntime() && !draftOwner.startsWith("new:"))) void persistDraft(draftOwner, previous).catch((cause) => setError(`草稿未保存：${conversationError(cause)}`));
    restoreDraft(draftCache.current[draftKey]?.draft ?? "",draftKey);
    setAttachments(draftCache.current[draftKey]?.attachments ?? []);
    setSelectedSkills([]);
    setSelectedSource("");
    setDraftOwner(draftKey);
  }, [draftKey, draftOwner, clientStateLoaded]);
  useEffect(() => {
    setRuntime(emptyRuntime(threadId)); setLastExecution(null); setQueuedMessage(null); setVisualInput(null);
    let active = true;
    if (threadId) void conversationApi.queued(threadId).then((result) => {
      if (!active) return;
      setQueuedMessage(result.queued?.input ?? result.failed?.input ?? null);
      if (result.error) setError(`待发送消息未执行：${result.error}`);
    }).catch((cause) => { if (active) setError(`待发送消息读取失败：${conversationError(cause)}`); });
    return () => { active = false; };
  }, [threadId]);

  useEffect(() => {
    if (!preparationHandoff || consumedPreparations.current.has(preparationHandoff.requestId)) return;
    consumedPreparations.current.add(preparationHandoff.requestId);
    const { thread, link, intent, requestId } = preparationHandoff;
    void chooseThread(thread.id);
    setCwd(link.cwd);
    setThreadLink(link);
    setDraft(intent);
    setSelectedSource("");
    setSelectedSkills([]);
    setSkillMenuOpen(false);
    setSlashStart(null);
    setThreads((current) => [thread, ...current.filter((entry) => entry.id !== thread.id)]);
    onPreparationConsumed?.(requestId);
  }, [preparationHandoff, onPreparationConsumed]);

  const handledOpenRequests = useRef(new Set<string>());
  const handledDraftRequests = useRef(new Set<string>());
  useEffect(() => {
    if (!draftHandoff || !clientStateLoaded || handledDraftRequests.current.has(draftHandoff.requestId)) return;
    handledDraftRequests.current.add(draftHandoff.requestId);
    applyCwd(draftHandoff.cwd);
    void chooseThread("");
    if (draftHandoff.preserveExistingDraft) { onDraftHandoffConsumed?.(); return; }
    const targetKey = `new:${workflow ? workflow.kind + ":" + workflow.tool + ":" : ""}${draftHandoff.cwd}`;
    setDraftOwner(targetKey);
    setDraft(draftHandoff.text);
    setAttachments(draftHandoff.attachments);
    onDraftHandoffConsumed?.();
  }, [draftHandoff, clientStateLoaded]);
  useEffect(() => {
    if (!openThreadRequest || (openThreadRequest.draftState && !clientStateLoaded)
      || handledOpenRequests.current.has(openThreadRequest.requestId)) return;
    handledOpenRequests.current.add(openThreadRequest.requestId);
    if (openThreadRequest.draftState) {
      const id = openThreadRequest.threadId;
      draftCache.current[id] = { ...draftCache.current[id], ...openThreadRequest.draftState };
    }
    applyCwd(openThreadRequest.cwd);
    void chooseThread(openThreadRequest.threadId, openThreadRequest.cwd);
    onThreadRequestConsumed?.();
  }, [openThreadRequest, clientStateLoaded]);
  useEffect(() => {
    if (!embedded || threadId) return;
    const target = projects.find((project) => project.id === selectedProjectId && project.status !== "missing");
    if (target) applyCwd(target.path);
  }, [embedded, selectedProjectId]);

  useEffect(() => {
    if (bootstrap?.settings.projectRoot && !cwd) {
      setCwd(bootstrap.settings.projectRoot);
    }
  }, [bootstrap?.settings.projectRoot]);

  useEffect(() => {
    if (!project) { setSelectedSource(""); return; }
    setSelectedSource(initialSourcePath.startsWith(`${project.path}/`) ? initialSourcePath : "");
  }, [project?.id, initialSourcePath]);

  useEffect(() => {
    if (embedded) return;
    let active = true;
    setPreferencesLoaded(false);
    void conversationApi.preferences().then((value) => {
      if (!active) return;
      setPinnedThreads(Object.fromEntries(value.pinnedThreads.map(({ id, title, cwd }) => [id, { title, cwd }])));
      setOpenDirectories(Object.fromEntries(value.collapsedCwds.map((directory) => [directory, false])));
      setHiddenDirectories(value.hiddenCwds ?? []);
      setPreferencesError("");
      setPreferencesLoaded(true);
    }).catch((cause: unknown) => { if (active) setPreferencesError(`侧栏偏好读取失败：${conversationError(cause)}`); });
    return () => { active = false; };
  }, [embedded, preferencesReload]);
  useEffect(() => {
    const reload = () => setPreferencesReload((value) => value + 1);
    window.addEventListener("workbench:conversation-directories-changed", reload);
    return () => window.removeEventListener("workbench:conversation-directories-changed", reload);
  }, []);

  useEffect(() => {
    if (embedded || !preferencesLoaded) return;
    const value: ConversationPreferences = {
      pinnedThreads: Object.entries(pinnedThreads).map(([id, item]) => ({ id, title: item.title.slice(0, 160), cwd: item.cwd })),
      collapsedCwds: Object.entries(openDirectories).filter(([, open]) => !open).map(([directory]) => directory),
      hiddenCwds: hiddenDirectories
    };
    preferencesQueue.current = preferencesQueue.current.catch(() => undefined).then(() => conversationApi.savePreferences(value))
      .then(() => setPreferencesError(""))
      .catch((cause: unknown) => setPreferencesError(`侧栏偏好保存失败：${conversationError(cause)}`));
  }, [embedded, preferencesLoaded, pinnedThreads, openDirectories, hiddenDirectories, preferencesSaveRetry]);

  useEffect(() => {
    if (embedded) return;
    let active = true;
    setThreadsLoading(true);
    void conversationApi.list(undefined, undefined, false, { searchTerm, archived: false }).then((result) => {
      if (active) { setRecentThreads(result.threads); setRecentCursor(result.nextCursor); setThreadsError(""); }
    }).catch((cause: unknown) => { if (active) setThreadsError(conversationError(cause)); })
      .finally(() => { if (active) setThreadsLoading(false); });
    return () => { active = false; };
  }, [embedded, reloadKey, searchTerm]);

  function applyCwd(next: string, moveDraft = true) {
    if (!isAbsoluteDirectory(next)) { setError("工作目录请输入绝对路径。"); return; }
    const unavailable = workspaceDirectories.find((entry) => entry.cwd === next && entry.status !== "available");
    if (unavailable) { setError(unavailable.error || "目录不可用，请检查文件夹位置。"); return; }
    setVisualInput(null);
    setDirectoryMenuOpen(false);
    const matchingProject = projects.find((entry) => entry.path === next && entry.status !== "missing");
    if (matchingProject && matchingProject.id !== selectedProjectId) onSelectProject?.(matchingProject.id);
    if(moveDraft)newChatCwd.current=next;
    if (next === cwd) return;
    const destinationKey = `new:${workflow ? workflow.kind + ":" + workflow.tool + ":" : ""}${next}`;
    const destination = draftCache.current[destinationKey];
    if (moveDraft && !threadId && draftOwner === draftKey && (draft || attachments.length || Object.keys(controls).length) && !destination?.draft && !destination?.attachments?.length) {
      // 未发送内容随用户选定的目标移动；已有会话的草稿仍留在原会话。
      const nextKey = destinationKey;
      const value = { draft, controls, attachments };
      draftCache.current[draftKey] = { draft: "", controls, attachments: [] };
      draftCache.current[nextKey] = value;
      setControlsByThread(old => ({ ...old, [nextKey]: controls }));
      setDraftOwner(nextKey);
      if (clientStateLoaded) void persistDraft(draftKey, draftCache.current[draftKey]).catch(cause => setError(`草稿未保存：${conversationError(cause)}`));
    } else if (moveDraft && !threadId && (draft || attachments.length) && (destination?.draft || destination?.attachments?.length)) {
      setNotice("已恢复目标项目原有草稿，正在编辑的内容仍保留在原项目。");
    }
    setCwd(next);
    setThreadId("");
    ++readSeq.current;
    ++threadEpoch.current;
    eventEpochRef.current = "";
    eventAfterRef.current = "";
    readAbort.current?.abort();
    olderAbort.current?.abort();
    setLinkedProjectId(null);
    setTurns([]);
    setThreadLoading(false);
    setThreadError("");
    setOlderCursor(null);
    setOlderError("");
    setOlderLoading(false);
    session.dispatch({ type: "select", threadId: "" });
    setLiveTimeline(emptyLiveTimeline());
    setSelectedSource("");
    setSelectedArtifact("");


    setSkillsRequested(false);
    setSelectedSkills([]);
    setSkillSelectionNotice("");
    setSkills([]);
    setSkillsError("");
    setSkillReadErrors([]);
    setSkillMenuOpen(false);
    setSlashStart(null);
  }

  async function refreshEnvironment() {
    if (!cwd) { setEnvironment(null); setEnvironmentError("先选择工作目录。"); return; }
    setEnvironmentLoading(true); setEnvironmentError("");
    try { setEnvironment(await workspaceEnvironmentApi.read(cwd)); }
    catch (cause) { setEnvironmentError(conversationError(cause)); }
    finally { setEnvironmentLoading(false); }
  }
  async function runEnvironment(kind: string, action: () => Promise<unknown>, done: string) {
    setEnvironmentBusy(kind); setEnvironmentError(""); setEnvironmentNotice("");
    try { await action(); setEnvironmentNotice(done); await refreshEnvironment(); }
    catch (cause) { setEnvironmentError(conversationError(cause)); throw cause; }
    finally { setEnvironmentBusy(""); }
  }
  async function pickWorkspaceDirectory() {
    if (!onAddWorkspaceDirectory || directoryPicking) return;
    const epoch = threadEpoch.current;
    setDirectoryPicking(true);
    try { const next = await onAddWorkspaceDirectory(); if (next && epoch === threadEpoch.current) applyCwd(next); }
    catch (cause) { setError(`文件夹未登记：${conversationError(cause)}`); }
    finally { setDirectoryPicking(false); }
  }

  function updateDraft(value: string) {
    const previous=draftSource.current.text===draft?draftSource.current:{text:draft,mask:"0".repeat(draft.length)};
    draftSource.current=editComposerDraft(previous,value,!knowledgePaste.current);
    knowledgePaste.current=false;
    setDraftState(value);
    if (preparation||chatAnalysis||controlledWorkflow) return;
    const match = /(?:^|\s)\/([^\s/]*)$/.exec(value);
    if (!match) { setSkillMenuOpen(false); setSlashStart(null); return; }
    setSlashStart(value.length - match[1].length - 1);
    setSkillFocus(0);
    setSkillMenuOpen(true);
    setSkillsRequested(true);
  }

  function chooseSkill(selected: NativeSkill) {
    if (chatAnalysis) return;
    if (pinnedSkill?.name === selected.name) return;
    if (skillsPending || skillsError || selected.enabled === false || !skills.some((skill) => skill.name === selected.name && skill.path === selected.path && skill.enabled !== false)) return;
    if (slashStart !== null) setDraft((current) => current.slice(0, slashStart).trimEnd() + (current.slice(0, slashStart).trimEnd() ? " " : ""));
    const previous = selectedSkills.find((skill) => skill.name === selected.name);
    setSkillSelectionNotice(previous && previous.path !== selected.path ? `已替换「${selected.name}」来源：${previous.path} → ${selected.path}。本回合只使用新来源。` : "");
    setSelectedSkills((current) => current.some((skill) => skill.name === selected.name && skill.path === selected.path) ? current : [...current.filter((skill) => skill.name !== selected.name), { name: selected.name, path: selected.path }]);
    setSkillMenuOpen(false);
    setSlashStart(null);
  }

  useEffect(() => {
    if (!isAbsoluteDirectory(cwd) || !skillsRequested) return;
    const seq = ++listSeq.current;
    setError("");
    setSkillsError("");
    setSkillsLoading(true);
    void conversationApi.skills(cwd, skillReloadKey > 0 || skillConfigurationRevision > 0, threadId || undefined).then((available) => {
      if (seq !== listSeq.current) return;
      setSkills(available.skills);
      setSkillReadErrors(available.errors);
      setSelectedSkills((current) => current.filter((selected) => available.skills.some((skill) => skill.name === selected.name && skill.path === selected.path && skill.enabled !== false)));
      setLoadedSkillRevision(skillConfigurationRevision);
    }).catch((cause: unknown) => {
      if (seq === listSeq.current) setSkillsError(conversationError(cause));
    }).finally(() => { if (seq === listSeq.current) setSkillsLoading(false); });
    return () => { ++listSeq.current; };
  }, [cwd, threadId, skillReloadKey, skillsRequested, skillConfigurationRevision]);

  async function refresh(id = threadId, replace = false): Promise<boolean> {
    if (!id) return false;
    const seq = ++readSeq.current;
    readAbort.current?.abort();
    const controller = new AbortController();
    readAbort.current = controller;
    setThreadLoading(true);
    setThreadError("");
    try {
      const result = await conversationApi.readPage(id, { signal: controller.signal, ...(productConversation ? { activate: false } : {}) });
      if (seq !== readSeq.current) return false;
      if (embedded && result.thread.cwd !== cwd) throw new Error("会话不属于当前模块的保存位置。");
      if (productConversation && !matchesProductWorkspace(result.link, cwd)) throw new Error("无法核对该会话的商品工作区。");
      if (typeof result.thread.cwd === "string") setCwd(result.thread.cwd);
      setTurns((current) => {
        if (replace) return result.turns;
        const latest = new Map(result.turns.map((turn) => [turn.id, turn]));
        return [...current.filter((turn) => !latest.has(turn.id)), ...result.turns];
      });
      if (replace || freshThreadIds.current.has(id)) setOlderCursor(result.nextCursor);
      eventEpochRef.current = result.eventEpoch;
      eventAfterRef.current = `${result.eventEpoch}:${result.eventCursor}`;
      if (replace) setLiveTimeline((current) => current.epoch === result.eventEpoch && current.lastSequence > result.eventCursor
        ? current : retainLiveChecks(current, result.eventEpoch, isTauriRuntime() ? -1 : result.eventCursor));
      setLinkedProjectId(result.link?.projectId ?? null);
      setThreadLink(result.link ?? null);
      setThreads((current) => {
        const previous = current.find((entry) => entry.id === id);
        return [mergeThreadMetadata(previous, { ...result.thread, workbenchProjectId: result.link?.projectId }),
        ...current.filter((entry) => entry.id !== id)];
      });
      session.dispatch({ type: "read", threadId: id, turns: result.turns });
      if (result.link?.echo && !result.link.preparation) void conversationApi.syncAudit(id, controller.signal).then((audit) => {
        if (seq === readSeq.current && audit?.threadId === id && audit.turnId === result.turns.at(-1)?.id) setSyncAudit(audit);
      }).catch((cause) => {
        const turnId = result.turns.at(-1)?.id;
        if (seq === readSeq.current && !controller.signal.aborted && turnId) setSyncAudit({ threadId: id, turnId, checkedAt: new Date().toISOString(), state: "unavailable", checks: [{ id: "audit-readback", state: "unavailable", detail: `同步审计未读取：${conversationError(cause)}` }] });
      });
      const usageSequence = usageEventSeq.current;
      void conversationApi.usage(id, controller.signal).then((snapshot) => {
        if (seq !== readSeq.current || snapshot.threadId !== id || usageSequence !== usageEventSeq.current) return;
        setRuntime((state) => state.threadId === id ? { ...state, usage: snapshot.usage ?? state.usage, usageError: snapshot.reason } : state);
      }).catch((cause) => {
        if (seq === readSeq.current && usageSequence === usageEventSeq.current && !controller.signal.aborted) setRuntime((state) => state.threadId === id ? { ...state, usageError: conversationError(cause) } : state);
      });
      const latestTurn = result.turns.at(-1);
      if (latestTurn && turnIsTerminal(latestTurn)) setRuntime((state) => runtimeTerminalTurn(state, latestTurn));
      setControlsByThread(current => ({ ...current, [id]: { ...(current[id] ?? (typeof result.thread.model === "string" && typeof result.thread.reasoningEffort === "string" ? { model: result.thread.model, effort: result.thread.reasoningEffort } : {})), provider: result.thread.modelProvider === "deepseek" ? "deepseek" : "openai" } }));
      taskTurnRef.current = currentTaskTurnId(session.ref.current.activeTurn, result.turns.at(-1)?.id ?? "");
      if (!session.ref.current.activeTurn && result.turns.some(turnIsTerminal)) freshThreadIds.current.delete(id);
      return true;
    } catch (cause) {
      if (seq === readSeq.current && !controller.signal.aborted) setThreadError(conversationError(cause));
      return false;
    } finally {
      if (seq === readSeq.current) { setThreadLoading(false); readAbort.current = null; }
    }
  }

  async function loadOlder() {
    if (!threadId || !olderCursor || olderLoading || (olderAbort.current && !olderAbort.current.signal.aborted)) return;
    const id = threadId;
    const cursor = olderCursor;
    const epoch = threadEpoch.current;
    const controller = new AbortController();
    olderAbort.current = controller;
    followMessages.current = false;
    setOlderLoading(true);
    setOlderError("");
    try {
      const result = await conversationApi.readPage(id, { cursor, signal: controller.signal, ...(productConversation ? { activate: false } : {}) });
      if (epoch !== threadEpoch.current || controller.signal.aborted) return;
      if (result.nextCursor === cursor) throw new Error("历史分页返回了相同位置，请重试。");
      const viewport = messagesRef.current;
      if (viewport && !followMessages.current) {
        const edge = viewport.getBoundingClientRect().top;
        const node = [...viewport.querySelectorAll<HTMLElement>("[data-turn-id]")]
          .find(turn => turn.getBoundingClientRect().bottom > edge);
        if (node) olderPageAnchor.current = { node, top: node.getBoundingClientRect().top };
      }
      setTurns((current) => {
        const known = new Set(current.map((turn) => turn.id));
        return [...result.turns.filter((turn) => !known.has(turn.id)), ...current];
      });
      setOlderCursor(result.nextCursor);
    } catch (cause) {
      if (epoch === threadEpoch.current && !controller.signal.aborted) setOlderError(conversationError(cause));
    } finally {
      if (olderAbort.current === controller) {
        olderAbort.current = null;
        if (epoch === threadEpoch.current) setOlderLoading(false);
      }
    }
  }

  function scrollMessages(node: HTMLDivElement) {
    const top = node.scrollTop;
    const movingUp = top < historyScrollTop.current;
    historyScrollTop.current = top;
    followMessages.current = node.scrollHeight - node.clientHeight - top < 64;
    if (followMessages.current) setShowLatest(false);
    if (movingUp && top <= 64 && !olderError) void loadOlder();
  }

  useEffect(() => {
    if (!threadId) return;
    let disposed = false;
    let close: () => void = () => undefined;
    const onEvent = (event: ConversationEvent) => {
      const params = event.params;
      if (disposed || (typeof params.threadId === "string" && params.threadId !== threadId)) return;
      const submission = pendingSubmission.current;
      if (event.method === "turn/started" && submission && submission.threadId === threadId && params.submissionId === submission.id) {
        const turnId = (params.turn as { id?: unknown } | undefined)?.id;
        if (typeof turnId === "string" && turnId) submission.accept(turnId);
      }
      if (event.method === "conversation/collaborationUpdated" || event.method === "conversation/eventsGap" || event.method === "history/gap" || event.method === "conversation/connectionLost") setCollaborationRevision(value => value + 1);
      if (event.method === "conversation/syncAuditCompleted") {
        const audit = params.audit as import("@core/echo-sync-audit.js").EchoSyncAudit | undefined;
        if (audit?.threadId === threadId && audit.turnId === params.turnId) setSyncAudit(audit);
        return;
      }
      if (event.method === "conversation/syncAuditUnavailable" && typeof params.turnId === "string") {
        setSyncAudit({ threadId, turnId: params.turnId, checkedAt: new Date().toISOString(), state: "unavailable", checks: [{ id: "audit-readback", state: "unavailable", detail: String(params.message ?? "同步审计未核实，请在设置中核对来源") }] });
        return;
      }
      if (event.method === "thread/tokenUsage/updated") ++usageEventSeq.current;
      setRuntime((state) => runtimeEvent(state, event));
      if (event.method === "conversation/queueStarted") { setQueuedMessage(null); if (params.execution) setLastExecution(params.execution as { model: string; effort: string }); void refresh(threadId); }
      if (event.method === "conversation/queueFailed") { setQueuedMessage(params.input as ConversationTurnInput); setError(`待发送消息未执行：${String(params.message)}`); }
      const incomingEpoch = event.epoch ?? event.eventId?.split(":")[0] ?? "";
      if (eventEpochRef.current && incomingEpoch && incomingEpoch !== eventEpochRef.current) { void refresh(threadId); setCollaborationRevision(value => value + 1); }
      if (incomingEpoch) eventEpochRef.current = incomingEpoch;
      if (event.method === "conversation/eventsGap" || event.method === "history/gap") { void refresh(threadId); return; }
      const metadata = params.thread as CodexThread | undefined;
      if (metadata?.id === threadId && (typeof metadata.name === "string" || typeof metadata.preview === "string")) {
        setThreads((current) => [mergeThreadMetadata(current.find((thread) => thread.id === threadId), metadata), ...current.filter((thread) => thread.id !== threadId)]);
      }
      if (event.method === "conversation/larkDocument") {
        const message = params.message as import("@core/lark-document-types.js").LarkDocumentMessage;
        if (message && ["source", "preview", "result"].includes(message.kind)) setLarkMessages(current => [...current.filter(value => !message.request || value.request?.id !== message.request.id), message]);
        return;
      }
      if (event.method === "conversation/researchAuthorization") {
        setResearchAuthorizationMessage(typeof params.message === "string" ? params.message : "");
        setResearchAuthorizationPending(params.pending === true);
        return;
      }
      if (event.method === "conversation/approvalSnapshot") {
        if (Array.isArray(params.requests)) setApprovals(params.requests as ApprovalRequest[]);
        return;
      }
      if (event.method === "serverRequest/resolved" || event.method === "conversation/approvalExpired") {
        const resolvedId = typeof params.requestId === "string" || typeof params.requestId === "number" ? String(params.requestId) : "";
        if (resolvedId && event.connectionNonce) setApprovals((current) => current.filter((entry) =>
          entry.requestId !== resolvedId || entry.connectionNonce !== event.connectionNonce));
        return;
      }
      if (event.method === "conversation/connectionLost") {
        const lostNonce = typeof params.connectionNonce === "string" ? params.connectionNonce : event.connectionNonce;
        if (lostNonce) setApprovals((current) => current.filter((entry) => entry.connectionNonce !== lostNonce));
        return;
      }
      if (event.requestId) {
        if (!event.connectionNonce) { setError("审批请求缺少连接标识，无法安全提交。"); return; }
        setApprovals((current) => {
          const sameConnection = current.filter((entry) => entry.connectionNonce === event.connectionNonce);
          return sameConnection.some((entry) => entry.requestId === event.requestId) ? sameConnection
            : [...sameConnection, { requestId: event.requestId!, connectionNonce: event.connectionNonce!, method: event.method, params }];
        });
        return;
      }
      if (event.method === "turn/plan/updated") {
        setLiveTaskPlan((current) => newestTaskPlan(current, event, taskTurnRef.current));
      }
      setLiveTimeline((current) => applyTimelineEvent(current, event));
      session.dispatch({ type: "event", threadId, event });
      if (event.method === "turn/completed") {
        void refresh(threadId);
        onTurnCompleted?.();
        notifyTurnCompleted();
      }
    };
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    void (async () => {
      if (!freshThreadIds.current.has(threadId)) await refresh(threadId, true);
      if (disposed) return;
      close = conversationApi.events(threadId, onEvent, () => {
        if (disposed) return;
        session.dispatch({ type: "disconnected", threadId });
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (!disposed) void refresh(threadId);
        }, 1500);
      },
        isTauriRuntime() ? undefined : eventAfterRef.current || undefined);
    })();
    return () => { disposed = true; if (reconnectTimer) clearTimeout(reconnectTimer); close(); setLarkMessages([]); setResearchAuthorizationMessage(""); setResearchAuthorizationPending(false); ++readSeq.current; readAbort.current?.abort(); olderAbort.current?.abort(); setApprovals([]); };
  }, [threadId]);

  useEffect(() => () => { ++productHistoryRequest.current; }, [active]);

  async function chooseThread(id: string, expectedCwd = cwd) {
    entryLookup.current?.abort();
    if (productConversation) {
      const request = ++productHistoryRequest.current;
      if (id && id !== threadId) {
        try {
          const result = await conversationApi.readPage(id, { activate: false });
          if (request !== productHistoryRequest.current) return;
          if (result.thread.id !== id || result.thread.cwd !== expectedCwd
            || !matchesProductWorkspace(result.link, expectedCwd)) {
            throw new Error("无法核对该会话的商品工作区。");
          }
          setError("");
        } catch (cause) {
          if (request === productHistoryRequest.current) setError(conversationError(cause));
          return;
        }
      }
    }
    setVisualInput(null);
    const targetCwd=!id&&!preparation?newChatCwd.current:cwd;
    const targetKey=id||`new:${productDraftScope}${workflow?workflow.kind+':'+workflow.tool+':':''}${targetCwd}`;
    if(!threadId&&id)newChatCwd.current=cwd;
    if (id !== threadId || !id&&targetCwd!==cwd) {
      if (draftOwner === draftKey) {
        const value = { draft, controls, attachments };
        draftCache.current[draftOwner] = value;
        if (clientStateLoaded && !(isTauriRuntime() && threadId)) void persistDraft(draftOwner, value).catch((cause) => setError(`草稿未保存：${conversationError(cause)}`));
      }
      restoreDraft(draftCache.current[targetKey]?.draft ?? "",targetKey); setAttachments(draftCache.current[targetKey]?.attachments ?? []);
      setDraftOwner(targetKey);
      if(!id)setCwd(targetCwd);
      setSelectedSkills([]);setSelectedSource('');setSkillMenuOpen(false);setSlashStart(null);setSkillSelectionNotice('');setPreviewOpen(false);
      setManageOpen(false);
      ++readSeq.current;
      ++threadEpoch.current;
      eventEpochRef.current = "";
      eventAfterRef.current = "";
      readAbort.current?.abort();
      olderAbort.current?.abort();
      setTurns([]);
      setLiveTimeline(emptyLiveTimeline());
      session.dispatch({ type: "select", threadId: id });
      setThreadLoading(Boolean(id));
      setThreadError("");
      setOlderCursor(null);
      setOlderLoading(false);
      setOlderError("");
      setSelectedArtifact("");


    }
    setThreadId(id);
    session.dispatch({ type: "select", threadId: id });
    if (id !== threadId) setLinkedProjectId(null);
    if (id && id === threadId && !freshThreadIds.current.has(id)) void refresh(id);
    onActivate?.();
    setApprovals([]);
    setLiveTimeline(emptyLiveTimeline());
  }

  const openUnfinishedOnEntry = useEffectEvent(async (signal: AbortSignal) => {
    if (sendLock.current || (threadId && (running || activeTurn || queuedMessage))) return;
    const draftAtEntry = draftSource.current;
    const attachmentsAtEntry = attachmentsRef.current;
    const findRunning = async () => {
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const page = await conversationApi.list(cwd, cursor, false, { archived: false });
        const runningThread = page.threads.find(thread =>
          thread.cwd === cwd && (typeof thread.status === "string" ? thread.status : thread.status?.type) === "active");
        if (runningThread) return runningThread.id;
        cursor = page.nextCursor ?? undefined;
        if (cursor && seen.has(cursor)) throw new Error("会话分页返回重复游标");
        if (cursor) seen.add(cursor);
      } while (!signal.aborted && cursor);
      return undefined;
    };
    const [runningResult, recoveryResult] = await Promise.allSettled([
      findRunning(),
      conversationApi.recoveryCandidates(signal),
    ]);
    if (signal.aborted || sendLock.current || session.ref.current.activeTurn ||
        draftAtEntry !== draftSource.current || attachmentsAtEntry !== attachmentsRef.current) return;
    const recovery = recoveryResult.status === "fulfilled" ? recoveryResult.value.filter(item => item.cwd === cwd) : [];
    const target = (runningResult.status === "fulfilled" ? runningResult.value : undefined)
      ?? recovery.find(item => item.threadId === threadId)?.threadId
      ?? recovery[0]?.threadId;
    if (target && target !== threadId) void chooseThread(target);
    if (!target && runningResult.status === "fulfilled" && recoveryResult.status === "fulfilled") {
      if (threadId) void chooseThread("");
    } else if (!target) {
      const failure = runningResult.status === "rejected" ? runningResult.reason
        : recoveryResult.status === "rejected" ? recoveryResult.reason : undefined;
      setError(`未能核对原会话状态：${conversationError(failure)}`);
    }
  });
  useEffect(() => {
    if (!active || !reopenUnfinishedOnEntry || !cwd || !clientStateLoaded) return;
    const controller = new AbortController();
    entryLookup.current = controller;
    void openUnfinishedOnEntry(controller.signal);
    return () => controller.abort();
  }, [active, reopenUnfinishedOnEntry, cwd, clientStateLoaded]);

  function workflowInput(text: string) {
    if (chatAnalysis) return { text };
    if (!workflow || preparation) return { text, attachments };
    if (threadId && sentWorkflowByThread.current[threadId] === JSON.stringify(workflow)) return { text, attachments };
    const context = conversationWorkflowContext(workflow, Boolean(threadId));
    return { text: `${text}\n\n本轮内容要求与参考：\n${context.text}`, attachments: [...attachments, ...context.referenceFiles.filter((file) => !attachments.some((entry) => entry.path === file.path))] };
  }

  function productFiles(id: string): ProductAttachment[] {
    return [
      ...(productMaterials.current?.threadId === id ? productMaterials.current.files : []),
      ...(productConversation?.templates.flatMap(template => (template.images ?? [template]).map(image => ({ name: image.name, path: image.referencePath, type: "localImage" as const }))) ?? [])
    ];
  }

  function clearDraftForSend(sent: ComposerDraftSource, epoch: number) {
    setDraft("");
    return (owner: string) => {
      if (!sent.text) return;
      const restore = (current: string, source?: ComposerDraftSource): ComposerDraftSource => {
        const separator = current ? "\n\n" : "";
        return { text: sent.text + separator + current,
          mask: sent.mask + "0".repeat(separator.length) + (source?.text === current ? source.mask : "0".repeat(current.length)) };
      };
      if (epoch === threadEpoch.current || currentDraftKey.current === owner) {
        setDraftState(current => {
          draftSource.current = restore(current, draftSource.current);
          return draftSource.current.text;
        });
      } else {
        const shared = isTauriRuntime() ? desktopDrafts.get(owner) : undefined;
        const value = shared ?? draftCache.current[owner];
        if (shared?.draft === sent.text) return;
        const restored = restore(value?.draft ?? "", shared?.source ?? sourceCache.current.get(owner));
        sourceCache.current.set(owner, restored);
        draftCache.current[owner] = { ...value, draft: restored.text };
        if (shared) shareDesktopDraft(owner, { ...value, draft: restored.text, source: restored });
        else void persistDraft(owner, draftCache.current[owner]).catch(cause => setError(`草稿未保存：${conversationError(cause)}`));
      }
    };
  }

  async function send(override?: ConversationTurnInput) {
    if(controlledWorkflow&&(controlledWorkflow.disabled||threadId!==controlledWorkflow.threadId||attachments.length||effectiveSkills.length)){setError('请先保存视频修改并等待制作结束；参考素材从视频工作区添加。');return;}
    if (controllerUnavailable) { setError("本会话已交出主控或交接仍待核实，请打开接续会话。"); return; }
    if (controllerContinuation && (attachments.length || effectiveSkills.length || override?.attachments?.length || override?.skillPaths?.length || productTemplate)) { setError("接续主控保持既定权限，请用文字补充当前任务。"); return; }
    if (independentExecutor || (threadId && threadLoading)) { setError("请通过协作任务卡补充本任务要求。"); return; }
    if (productConversation && threadId && !matchesProductWorkspace(threadLink, cwd)) { setError("商品会话归属未核对，请重新打开。"); return; }
    const referenceSnapshot = messageReference;
    const draftSnapshot = draft;
    const text = override?.text ?? (draft.trim() || selectedSkills.map((skill) => `$${skill.name}`).join(" ") || (productTemplate ? "请使用已选商品模板制作图片。" : attachments.length ? "请查看所附文件。" : ""));
    if (!text || pasteBusyRef.current || captureLock.current || sendLock.current || working || running || session.ref.current.activeTurn?.threadId === threadId) return;
    if (pinnedSkill && (skillsPending || skillsError || !pinnedSkillAvailable)) { setError("此技能当前不可用，请到设置检查安装与启用状态。"); return; }
    if (effectiveSkills.length && (skillsPending || skillsError || effectiveSkills.some((selected) => !skills.some((skill) => skill.name === selected.name && skill.path === selected.path && skill.enabled !== false)))) {
      setError("所选技能未在本次清单中可用，请刷新后重新选择。"); return;
    }
    const startWorkflow = !threadId ? controlledWorkflow?.start : undefined;
    if (!startWorkflow && !isAbsoluteDirectory(cwd)) { setError("工作目录请输入绝对路径。"); return; }
    const unavailable = workspaceDirectories.find((entry) => entry.cwd === cwd && entry.status !== "available");
    if (unavailable) { setError(unavailable.error || "目录不可用，请检查文件夹位置。"); return; }
    if (draftScope === 'knowledge' && onKnowledgeRequest && !preparation && !override && !workflow && !controlledWorkflow && !chatAnalysis && !attachments.length && !effectiveSkills.length && !productTemplate) {
      const kind = knowledgeChatRequest(composerSource(editComposerDraft(draftSource.current, text, false)));
      if (kind) {
        sendLock.current = true;
        try { if (referenceSnapshot) { if (!onValidateReference) throw new Error('引用来源尚未核验，请重新选择文字。'); await onValidateReference(referenceSnapshot); } await onKnowledgeRequest({ kind, text, cwd }); }
        catch (cause) { setError(conversationError(cause)); }
        finally { sendLock.current = false; }
        return;
      }
    }
    sendLock.current = true;
    setWorking(true);
    setError("");
    const epoch = threadEpoch.current;
    const sentSource = editComposerDraft(draftSource.current, draftSnapshot, false);
    const restoreDraftOnFailure = !startWorkflow && !override ? clearDraftForSend(sentSource, epoch) : undefined;
    let owner = draftKey;
    let pending: PendingTurn | undefined;
    let accepted = false;
    try {
      if (startWorkflow) {
        await startWorkflow(text);
        if (epoch === threadEpoch.current) setDraft(current => current === draftSnapshot ? "" : current);
        return;
      }
      pending = { threadId, text: messageWithKnowledgeReference(text, referenceSnapshot), attachments: override?.attachments ?? attachments, productTemplateNames: productTemplates.map(template => template.name) };
      session.dispatch({ type: "begin", pending });
      if (referenceSnapshot) {
        if (!onValidateReference) throw new Error('引用来源尚未核验，请重新选择文字。');
        await onValidateReference(referenceSnapshot);
      }
      let id = threadId;
      if (!id) {
        const associatedProject = projects.find((entry) => entry.path === cwd && entry.status !== "missing");
        let result: { thread: CodexThread; link?: ConversationLink };
        if (productConversation) {
          const { projectId, task } = productConversation;
          const ids = productConversation.templates.map(template => template.id);
          const key = JSON.stringify([projectId, task, ids]);
          if (productLaunch.current?.key !== key) productLaunch.current = { key, requestId: crypto.randomUUID() };
          const opened = await xiaohongshuProductApi.startConversation(projectId, task, cwd, productLaunch.current.requestId, ids);
          if (epoch !== threadEpoch.current) return;
          productLaunch.current = null;
          productMaterials.current = { threadId: opened.thread.id, files: opened.draftState.attachments };
          setThreadLink(opened.link);
          if (opened.notice) setNotice(opened.notice);
          result = opened;
        } else {
          const choice = controls.desktopApprovalMode;
          result = await conversationApi.start({ cwd, provider: controls.provider, ...(controls.model && controls.effort ? {model:controls.model,effort:controls.effort}:{}),
            ...(choice === "request" || choice === "auto" ? { access: "workspace", approvalMode: choice } as const : {}),
            ...(associatedProject ? { projectId: associatedProject.id } : {}) });
          if (epoch === threadEpoch.current) setThreadLink(result.link ?? null);
        }
        if (epoch !== threadEpoch.current) return;
        setLinkedProjectId(associatedProject?.id ?? null);
        id = result.thread.id;
        setControlsByThread((current) => ({ ...current, [id]: { ...controls } }));
        freshThreadIds.current.add(id);
        setDraftOwner(id);
        setThreadId(id);
        setThreads((current) => [{ ...result.thread, workbenchProjectId: result.link?.projectId }, ...current]);
        owner = id;
        pending = { ...pending, threadId: id };
        session.dispatch({ type: "begin", pending });
      }
      const sourceHint = selectedSource && !preparation && !chatAnalysis ? `\n\n参考本地文件：${selectedSource}。请按需要读取，不修改原文。` : "";
      const input: ConversationTurnInput = {
        ...(preparation && isTauriRuntime() ? { model: controls.model, effort: controls.effort } : controls),
        ...workflowInput(text + sourceHint),
        ...override,
        ...(isTauriRuntime() && researchJobId ? { researchJobId } : {}),
        ...(!override && draft.trim() && !preparation && !controlledWorkflow ? {composerSource: composerSource(editComposerDraft(sentSource,text,false))} : {}),
        ...(productTemplate ? { productTemplateIds: productTemplates.map(template => template.id) } : {}),
        skillPaths: effectiveSkills.map(({ name, path }) => ({ name, path }))
      };
      input.text = messageWithKnowledgeReference(input.text, referenceSnapshot);
      const sentThreadId = id;
      const sentPending = pending;
      const productInput = productConversation ? nativeProductTurn(input, productFiles(id)) : undefined;
      let submissionId: string | undefined = controlledWorkflow ? undefined : globalThis.crypto?.randomUUID?.();
      if (productInput && submissionId) {
        const key = JSON.stringify([id, productInput.text, productInput.attachments, productInput.execution, productInput.workingMode, productInput.approvalPreset]);
        if (productSubmission.current?.key !== key) productSubmission.current = { key, submissionId };
        submissionId = productSubmission.current.submissionId;
      }
      const accept = (turnId: string) => {
        if (accepted) return;
        accepted = true;
        if (isTauriRuntime() && input.mode === "plan") setControlsByThread(old => ({ ...old,
          [draftKey]: { ...old[draftKey], mode: "default" }, [sentThreadId]: { ...old[sentThreadId], mode: "default" } }));
        if (productSubmission.current?.submissionId === submissionId) productSubmission.current = null;
        if (productMaterials.current?.threadId === sentThreadId) productMaterials.current = null;
        consumeSubmittedDraft(sentThreadId, draftSnapshot, attachments, input.mode === "plan");
        if (!threadId) {
          const value = { draft: "", controls, attachments: [] };
          draftCache.current[draftKey] = value;
          void persistDraft(draftKey, value).catch((cause) => setError(`草稿未保存：${conversationError(cause)}`));
        }
        if (epoch !== threadEpoch.current) return;
        session.dispatch({ type: "started", threadId: sentThreadId, pending: sentPending, turnId });
        if (workflow) sentWorkflowByThread.current[sentThreadId] = JSON.stringify(workflow);
        if (!session.ref.current.activeTurn) freshThreadIds.current.delete(sentThreadId);
        setDraft((current) => current === draftSnapshot ? "" : current);
        setAttachments(current => current === attachments ? [] : current.filter(file => !attachments.includes(file)));
        if (referenceSnapshot) onReferenceSent?.(referenceSnapshot.id);
        setSkillSelectionNotice("");
        setSelectedSource("");
        onClearProductTemplate?.();
      };
      if (submissionId) pendingSubmission.current = { id: submissionId, threadId: id, accept };
      const started: ConversationTurnResult & { warning?: string } = controlledWorkflow ? await controlledWorkflow.send(input.text)
        : productInput ? await conversationApi.sendProduct(id, productInput, submissionId)
        : await conversationApi.send(id, controllerContinuation || chatAnalysis ? { text: input.text, ...(input.composerSource ? {composerSource:input.composerSource} : {}) } : input, submissionId);
      accept(started.turnId);
      if (epoch !== threadEpoch.current) return;
      if (started.warning) setNotice(started.warning);
      if (started.execution) setLastExecution(started.execution);

    } catch (cause) {
      if (epoch !== threadEpoch.current) return;
      const reason = conversationError(cause);
      setError(accepted ? `消息已发送，后续确认失败：${reason}`
        : restoreDraftOnFailure && sentSource.text ? `发送失败，草稿已恢复：${reason}` : reason);
      if (pending && !accepted) session.dispatch({ type: "sendFailed", threadId: pending.threadId, pending });
    } finally {
      if (!accepted) restoreDraftOnFailure?.(owner);
      pendingSubmission.current = undefined;
      sendLock.current = false;
      setWorking(false);
    }
  }

  async function respond(approval: ApprovalRequest, input: ConversationApprovalInput) {
    try {
      await conversationApi.approve(threadId, approval.requestId, { ...input, connectionNonce: approval.connectionNonce });
      setApprovals((current) => current.filter((entry) => entry.requestId !== approval.requestId || entry.connectionNonce !== approval.connectionNonce));
    } catch (cause) { throw new Error(conversationError(cause)); }
  }

  async function submitInput() {
    if(controlledWorkflow&&(running||session.ref.current.activeTurn?.threadId===threadId)){setError('当前视频回合尚未结束，请等待或停止后继续。');return;}
    if (controllerUnavailable) { setError("本会话已交出主控或交接仍待核实，请打开接续会话。"); return; }
    if (controllerContinuation && (attachments.length || effectiveSkills.length || productTemplate)) { setError("接续主控保持既定权限，请用文字补充当前任务。"); return; }
    if (independentExecutor || (threadId && threadLoading)) { setError("请通过协作任务卡补充本任务要求。"); return; }
    if (productConversation && threadId && !matchesProductWorkspace(threadLink, cwd)) { setError("商品会话归属未核对，请重新打开。"); return; }
    if (!running && session.ref.current.activeTurn?.threadId !== threadId) { await send(); return; }
    const id = threadId;
    const turnId = session.ref.current.activeTurn?.turnId || runtime.turnId || lastTurn?.id;
    const text = draft.trim() || selectedSkills.map((skill) => `$${skill.name}`).join(" ") || (productTemplate ? "请使用已选商品模板制作图片。" : attachments.length ? "请查看所附文件。" : "");
    if (!id || !turnId || !text || pasteBusyRef.current || working || sendLock.current || stopPending) return;
    if (pinnedSkill && (skillsPending || skillsError || !pinnedSkillAvailable)) { setError("此技能当前不可用，请到设置检查安装与启用状态。"); return; }
    if (effectiveSkills.length && (skillsPending || skillsError || effectiveSkills.some((selected) => !skills.some((skill) => skill.name === selected.name && skill.path === selected.path && skill.enabled !== false)))) {
      setError("所选技能未在本次清单中可用，请刷新后重新选择。"); return;
    }
    const epoch = threadEpoch.current, referenceSnapshot = messageReference;
    const input: ConversationTurnInput = { ...controls, ...(draft.trim() && !preparation ? {composerSource:composerSource(editComposerDraft(draftSource.current,text,false))} : {}), ...workflowInput(text + (selectedSource && !preparation && !chatAnalysis ? `\n\n参考本地文件：${selectedSource}` : "")), ...(productTemplate ? { productTemplateIds: productTemplates.map(template => template.id) } : {}), skillPaths: effectiveSkills };
    const action = runningInputAction;
    if (isTauriRuntime() && researchJobId && action !== "steer") input.researchJobId = researchJobId;
    sendLock.current = true;
    setWorking(true); setError("");
    setFollowupSendingThread(id);
    const restoreDraftOnFailure = clearDraftForSend(editComposerDraft(draftSource.current, draft, false), epoch);
    let accepted = false;
    try {
      if (referenceSnapshot) {
        if (!onValidateReference) throw new Error('引用来源尚未核验，请重新选择文字。');
        await onValidateReference(referenceSnapshot);
        input.text = messageWithKnowledgeReference(input.text, referenceSnapshot);
      }
      if (action === "steer") {
        if (productConversation) await conversationApi.followProduct(id, turnId, nativeProductTurn(input, productFiles(id), true), true);
        else await conversationApi.steer(id, controllerContinuation || chatAnalysis ? { expectedTurnId: turnId, text: input.text, ...(input.composerSource ? {composerSource:input.composerSource} : {}) } : {
        expectedTurnId: turnId, text: input.text, composerSource: input.composerSource, skillPaths: input.skillPaths,
        attachments: input.attachments, ...(input.productTemplateIds ? { productTemplateIds: input.productTemplateIds } : {})
        });
      }
      else {
        if (productConversation) await conversationApi.followProduct(id, turnId, nativeProductTurn(input, productFiles(id)), false);
        else await conversationApi.queue(id, turnId, controllerContinuation || chatAnalysis ? { text: input.text, ...(input.composerSource ? {composerSource:input.composerSource} : {}) } : input);
        if (epoch === threadEpoch.current) setQueuedMessage(input);
        if (action === "switch") {
          try { await conversationApi.interrupt(id, turnId); }
          catch (cause) { await conversationApi.cancelQueue(id); throw cause; }
        }
      }
      accepted = true;
      if (isTauriRuntime() && action !== "steer" && input.mode === "plan") setControlsByThread(old => ({ ...old, [id]: { ...old[id], mode: "default" } }));
      consumeSubmittedDraft(id, draft, attachments, action !== "steer" && input.mode === "plan");
      if (referenceSnapshot) onReferenceSent?.(referenceSnapshot.id);
      if (epoch !== threadEpoch.current) return;
      setDraft(current => current === draft ? "" : current);
      setAttachments(current => current === attachments ? [] : current.filter(file => !attachments.includes(file)));
      onClearProductTemplate?.();

      if (workflow) sentWorkflowByThread.current[id] = JSON.stringify(workflow);
      if (action === "steer" && input.productTemplateIds?.length) await refresh(id);
    } catch (cause) {
      if (epoch === threadEpoch.current) {
        const reason = conversationError(cause);
        setError(!accepted && draft ? `发送失败，草稿已恢复：${reason}` : reason);
      }
    }
    finally {
      if (!accepted) restoreDraftOnFailure(id);
      setFollowupSendingThread("");
      sendLock.current = false;
      setWorking(false);
    }
  }
  function addAttachments(files: NonNullable<ConversationTurnInput["attachments"]>): boolean {
    if (chatAnalysis) { setError("微信聊天分析仅接受文字补充。"); return false; }
    const current = attachmentsRef.current;
    const known = new Set(current.map((file) => file.path));
    const additions = files.filter((file) => { if (known.has(file.path)) return false; known.add(file.path); return true; });
    if (current.length + additions.length > attachmentLimit) { setError(`一条消息最多可附加 ${attachmentLimit} 个文件。`); return false; }
    const next = [...current, ...additions];
    attachmentsRef.current = next;
    setAttachments(next);
    return true;
  }
  function removeAttachment(filePath: string) {
    const removed = attachmentsRef.current.find(file => file.path === filePath);
    const next = attachmentsRef.current.filter((file) => file.path !== filePath);
    attachmentsRef.current = next;
    setAttachments(next);
    if (removed?.previewGrant) {
      const url = draftPreviewUrl(removed.previewGrant);
      void fetch(url, { method: "DELETE" }).catch(() => {});
    }
  }
  function draftPreviewUrl(grant: { owner: string; token: string }) {
    return `/api/conversations/draft/file-preview?owner=${encodeURIComponent(grant.owner)}&selected=${encodeURIComponent(grant.token)}`;
  }
  function attachmentUrl({ path, previewGrant }: Pick<NonNullable<ConversationTurnInput["attachments"]>[number], "path" | "previewGrant">) {
    if (!isTauriRuntime()) return toFileUrl(path);
    const clipboard = path.match(/(?:^|[\\/])conversation-clipboard[\\/]([\da-f-]{36}\.(?:png|jpe?g|webp|gif))$/i);
    if (clipboard) return `/api/conversations/clipboard-preview?name=${encodeURIComponent(clipboard[1])}`;
    if (previewGrant) return draftPreviewUrl(previewGrant);
    return threadId ? `/api/conversations/${encodeURIComponent(threadId)}/file-preview?path=${encodeURIComponent(path)}` : toFileUrl(path);
  }
  async function chooseAttachments(kind: "files" | "folders" = "files") {
    if (chatAnalysis) { setError("微信聊天分析仅接受文字补充。"); return; }
    const epoch = threadEpoch.current, owner = currentDraftKey.current;
    try {
      const bridge = getNativeBridge();
      if (!bridge?.selectConversationFiles) throw new Error("当前入口没有本机文件选择能力，可在消息中明确引用文件路径。");
      const files = !threadId && bridge.selectDraftAttachments
        ? await bridge.selectDraftAttachments(kind, owner)
        : (await bridge.selectConversationFiles(kind)).map(path => ({ path, previewToken: undefined }));
      if (epoch !== threadEpoch.current || owner !== currentDraftKey.current) return;
      addAttachments(files.map(({ path, previewToken }) => ({
        path, name: path.split(/[\\/]/).at(-1) || path,
        type: kind === "files" && /\.(png|jpe?g|webp|gif)$/i.test(path) ? "localImage" as const : "mention" as const,
        ...(previewToken ? { previewGrant: { owner, token: previewToken } } : {}),
      })));
    } catch (cause) { setError(conversationError(cause)); }
  }
  async function attachPastedFiles(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = pastedFiles(event.clipboardData);
    if (!files.length) {
      if (draftScope === 'knowledge' && event.clipboardData.getData('text/plain')) {
        knowledgePaste.current = true;
        const { selectionStart, selectionEnd } = event.currentTarget;
        const source = draftSource.current;
        if (Number.isInteger(selectionStart) && Number.isInteger(selectionEnd)) draftSource.current = { text: source.text, mask: source.mask.slice(0, selectionStart) + '0'.repeat(Math.max(0, selectionEnd - selectionStart)) + source.mask.slice(selectionEnd) };
        else draftSource.current = { text: source.text, mask: '0'.repeat(source.text.length) };
      }
      return;
    }
    event.preventDefault();
    await attachIncomingFiles(files);
  }
  async function attachIncomingFiles(files: File[]) {
    if (controlledWorkflow) {
      if (controlledWorkflow.attachFiles) controlledWorkflow.attachFiles(files);
      else setError('请从当前制作入口添加素材。');
      return;
    }
    if (chatAnalysis) { setError("微信聊天分析仅接受文字补充。"); return; }
    if (preparation) { setError("只读准备会话请通过原资料入口选择内容。"); return; }
    if (pasteBusyRef.current) { setError("请等待上一批粘贴附件完成。"); return; }
    if (attachmentsRef.current.length + files.length > attachmentLimit) { setError(`一条消息最多可附加 ${attachmentLimit} 个文件。`); return; }
    const bridge = getNativeBridge();
    if (!bridge?.importClipboardAttachment && (!bridge?.clipboardFilePath || !bridge.saveClipboardFile)) { setError("当前入口无法粘贴文件或图片，请使用桌面版的「文件和图片」入口。"); return; }
    const epoch = threadEpoch.current, owner = currentDraftKey.current;
    const added: NonNullable<ConversationTurnInput["attachments"]> = [];
    pasteBusyRef.current = true; setPasteBusy(true); setError("");
    try {
      for (const file of files) {
        if (epoch !== threadEpoch.current || owner !== currentDraftKey.current) break;
        const attachment = bridge.importClipboardAttachment
          ? await bridge.importClipboardAttachment(file, threadId)
          : await pastedAttachment(file, { clipboardFilePath: bridge.clipboardFilePath!, saveClipboardFile: bridge.saveClipboardFile! });
        if (epoch !== threadEpoch.current || owner !== currentDraftKey.current) break;
        added.push(attachment);
      }
    } catch (cause) {
      if (epoch === threadEpoch.current) setError(`${added.length ? `已附加 ${added.length} 个文件，其余文件未附加。` : "未附加文件。"}${conversationError(cause)}`);
    }
    finally {
      if (epoch === threadEpoch.current && owner === currentDraftKey.current) {
        addAttachments(added);
      } else if (added.length) setNotice("会话已切换，刚才粘贴的附件未加入当前草稿，请返回原会话重新粘贴。");
      pasteBusyRef.current = false; setPasteBusy(false);
    }
  }
  async function attachVisual(dataUrl: string, kind: "sketch" | "snapshot", isActive: () => boolean) {
    if (chatAnalysis) throw new Error("微信聊天分析仅接受文字补充。");
    const epoch = threadEpoch.current, owner = currentDraftKey.current;
    if (preparation) throw new Error("只读准备会话保持原资料入口。");
    const bridge = getNativeBridge(); if (!bridge?.saveConversationImage) throw new Error("当前入口无法保存草图或快照，请使用桌面版。");
    if (epoch !== threadEpoch.current || owner !== currentDraftKey.current) return false;
    const draft = !threadId && bridge.saveDraftConversationImage
      ? await bridge.saveDraftConversationImage(dataUrl, kind, owner)
      : undefined;
    const file = draft !== undefined ? draft?.path : await bridge.saveConversationImage(dataUrl, kind);
    if (!file) return false;
    if (epoch !== threadEpoch.current || owner !== currentDraftKey.current || !isActive()) { setNotice("图片已保存，操作已取消或会话已切换，未自动附加。可在对应会话中选择该图片。"); return false; }
    return addAttachments([{ path: file, name: file.split(/[\\/]/).at(-1) || file, type: "localImage",
      ...(draft?.previewToken ? { previewGrant: { owner, token: draft.previewToken } } : {}) }]);
  }
  async function compactContext() {
    if (!threadId || running || working) return;
    const id = threadId, epoch = threadEpoch.current;
    setRuntime((state) => ({ ...state, compaction: "requested", compactionTurnId: "", busy: true }));
    try { await conversationApi.compact(id); }
    catch (cause) { if (epoch === threadEpoch.current) { setRuntime((state) => ({ ...state, compaction: "failed", busy: false })); setError(conversationError(cause)); } }
  }

  async function loadMore() {
    if (!recentCursor) return;
    try {
      const result = await conversationApi.list(undefined, recentCursor, false, { searchTerm, archived: false });
      setRecentThreads((current) => [...current, ...result.threads.filter((entry) => !current.some((old) => old.id === entry.id))]);
      setRecentCursor(result.nextCursor);
    } catch (cause) { setError(conversationError(cause)); }
  }

  async function loadDirectory(directory: string, cursor?: string) {
    const query = queryIdentity.current;
    setDirectoryPages((current) => ({ ...current, [directory]: { ...(current[directory] ?? emptyDirectoryPage()), loading: true, error: "" } }));
    try {
      const result = await conversationApi.list(directory, cursor, false, { searchTerm, archived: false, projectId: businessDirectory(directory)?.id });
      if (query !== queryIdentity.current) return;
      setDirectoryPages((current) => {
        const previous = cursor ? (current[directory]?.threads ?? []) : [];
        return { ...current, [directory]: {
          threads: [...previous, ...result.threads.filter((entry) => !previous.some((old) => old.id === entry.id))],
          nextCursor: result.nextCursor, loading: false, error: ""
        } };
      });
    } catch (cause) {
      setDirectoryPages((current) => ({ ...current, [directory]: { ...(current[directory] ?? emptyDirectoryPage()), loading: false, error: conversationError(cause) } }));
    }
  }

  function toggleDirectory(directory: string) {
    const willOpen = openDirectories[directory] === false;
    setOpenDirectories((current) => ({ ...current, [directory]: willOpen }));
    if (willOpen && !directoryPages[directory]) void loadDirectory(directory);
  }

  function selectDirectoryThread(directory: string, id: string) {
    if (cwd !== directory) applyCwd(directory, false);
    void chooseThread(id);
  }


  const displayedUserTurns = new Set<string>();
  const [historyEpoch, historyCursor] = eventAfterRef.current.split(":");
  const items = sessionMessages(threadId, turns, liveTimeline, activeTurn, Number(historyCursor ?? -1), historyEpoch).map(entry => {
    const intent = (collaboration.snapshot.display ?? collaboration.snapshot.intents)?.find(value => value.turnId === entry.turnId);
    if (intent && entry.item.type === "userMessage") {
      const first = !displayedUserTurns.has(entry.turnId);
      displayedUserTurns.add(entry.turnId);
      if (!first) return entry;
      const content = Array.isArray(entry.item.content) ? entry.item.content : [];
      return {...entry,item:{...entry.item,truncated:false,detailUrl:undefined,
        ...(typeof entry.item.text === "string" ? {text:intent.userText} : {}),
        content:[{type:"text",text:intent.userText},...content.filter(part => part && typeof part === "object" && part.type !== "text")]}};
    }
    return entry;
  });
  const taskTurnId = currentTaskTurnId(activeTurn, lastTurn?.id ?? "");
  taskTurnRef.current = taskTurnId;
  const previewPaths = [...new Set(items.flatMap(({ item }) => artifactPaths(item)))];
  const preparationDraft = preparation ? items.filter(({ item }) => item.type === "agentMessage").map(({ item }) => timelineItemText(item)).filter(Boolean).at(-1) : undefined;
  const allKnownThreads = sessionThreads([...threads, ...recentThreads, ...Object.values(directoryPages).flatMap((page) => page.threads)], threadId, items);
  const directories = [...new Set([
    ...recentThreads.map(listDirectory).filter((value): value is string => typeof value === "string" && isAbsoluteDirectory(value)),
    ...projects.filter((entry) => entry.status !== "missing").map((entry) => entry.path),
    ...workspaceDirectories.map((entry) => entry.cwd),
    ...Object.values(pinnedThreads).map((entry) => entry.cwd),
    ...(isAbsoluteDirectory(cwd) ? [cwd] : [])
  ])].filter((directory) => !hiddenDirectories.includes(directory));
  const directoryKey = directories.join("|");
  useEffect(() => { autoLoadedDirectories.current.clear(); }, [searchTerm]);
  useEffect(() => {
    if (!preferencesLoaded) return;
    for (const directory of directories) {
      if (openDirectories[directory] === false) continue;
      if (directoryPages[directory] || autoLoadedDirectories.current.has(directory)) continue;
      if (workspaceDirectories.some((entry) => entry.cwd === directory && entry.status !== "available")) continue;
      autoLoadedDirectories.current.add(directory);
      void loadDirectory(directory);
    }
  }, [directoryKey, openDirectories, directoryPages, preferencesLoaded, searchTerm]);
  const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
  const basenameCounts = new Map<string, number>();
  for (const directory of directories) basenameCounts.set(baseName(directory), (basenameCounts.get(baseName(directory)) ?? 0) + 1);
  const directoryLabel = (directory: string) => {
    const registered = projects.find((entry) => entry.path === directory && entry.status !== "missing");
    const name = registered?.name || workspaceDirectories.find((entry) => entry.cwd === directory)?.name || baseName(directory);
    return (basenameCounts.get(baseName(directory)) ?? 0) > 1
      ? `${name} · ${directory.split("/").filter(Boolean).at(-2) ?? "/"}` : name;
  };
  const skillQuery = slashStart === null ? "" : draft.slice(slashStart + 1).toLocaleLowerCase();
  const skillGroups = groupSkills(skills.filter(skill => skill.path && skill.enabled !== false
    && skill.name !== pinnedSkill?.name && (!skillQuery || (skill.name + " " + skill.description).toLocaleLowerCase().includes(skillQuery))), "");
  skillGroups.sort((a, b) => Number(!!a.sources[0]?.pluginId) - Number(!!b.sources[0]?.pluginId));
  const skillChoices = skillGroups.flatMap((group) => group.sources);
  const selectableSkillChoices = skillChoices.filter((skill) => skill.enabled !== false);
  const commands = [
    {id:'context',label:'上下文',description:'查看用量与上下文状态',disabled:!threadId,run:()=>mainRef.current?.querySelector<HTMLElement>('.conversation__context > summary')?.click()},
    {id:'compact',label:'压缩上下文',description:'整理后续任务所需的上下文',disabled:!threadId||running||working,run:()=>void compactContext()},
    {id:'project',label:'选择项目',description:'切换项目或选择新文件夹',disabled:!!preparation||embedded,run:()=>setDirectoryMenuOpen(true)},
    {id:'fork',label:'创建会话分支',description:'从当前会话开启另一条讨论',disabled:!threadId||running||working||!!preparation,run:()=>{setManageTarget(null);setManageAction('fork');setManageOpen(true);}}
  ].filter(command=>!command.disabled && !(isTauriRuntime() && command.id === "fork") && (!skillQuery||`${command.id} ${command.label}`.toLowerCase().includes(skillQuery)));
  const commandCount=commands.length;
  useEffect(() => {
    if (!skillMenuOpen) return;
    const menu = mainRef.current?.querySelector<HTMLElement>(".conversation__skill-menu");
    const row = menu?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!menu || !row) return;
    const box = menu.getBoundingClientRect(), item = row.getBoundingClientRect();
    if (item.bottom > box.bottom) menu.scrollTop += item.bottom - box.bottom;
    else if (item.top < box.top) menu.scrollTop -= box.top - item.top;
  }, [skillFocus, skillMenuOpen, skillQuery, skillsLoading]);
  const composerAttachments = activeTurn?.threadId === threadId && !activeTurn.turnId && activeTurn.attachments?.length
    ? attachments.filter(file => !activeTurn.attachments?.includes(file)) : attachments;
  const hasComposerInput = Boolean(draft.trim() || selectedSkills.length || composerAttachments.length || productTemplate);
  const ownActiveTurn = activeTurn?.threadId === threadId;
  const showComposerStop = (running || ownActiveTurn) && !hasComposerInput && !working;
  const sendLabel=stopPending?'正在停止…':showComposerStop?'暂停':working?'正在发送…':running||ownActiveTurn?({steer:'追加要求',queue:'加入队列',switch:'停止后继续'}[runningInputAction]):workflow&&!threadId?(workflow.kind==='visual'?'生成图片':'开始处理'):'发送';
  function stopCurrentTurn() {
    if (!threadId || independentExecutor || threadLoading) return;
    const id = threadId;
    const epoch = threadEpoch.current;
    const expectedTurnId = (activeTurn?.threadId === id ? activeTurn.turnId : undefined)
      || (session.ref.current.activeTurn?.threadId === id ? session.ref.current.activeTurn.turnId : undefined)
      || (runtime.threadId === id ? runtime.turnId : undefined)
      || undefined;
    session.dispatch({ type: "stop", threadId: id });
    void (controlledWorkflow?controlledWorkflow.stop():conversationApi.interrupt(id, expectedTurnId)).then(() => {
      if (epoch !== threadEpoch.current) return;
      if (freshThreadIds.current.has(id)) session.dispatch({ type: "stopAccepted", threadId: id });
      else void refresh(id);
    }).catch((cause: unknown) => { if (epoch !== threadEpoch.current) return; session.dispatch({ type: "stopFailed", threadId: id }); setError(conversationError(cause)); });
  }
  function chooseCommand(index:number){const command=commands[index];if(!command)return;setSkillMenuOpen(false);setSlashStart(null);if(slashStart!==null)setDraft(value=>value.slice(0,slashStart).trimEnd());command.run();}
  const skillSource = (skill: NativeSkill) => `${skill.scope ? ({ user: "用户", repo: "项目", system: "系统", admin: "管理员" })[skill.scope] : "来源未知"}${skill.pluginId ? ` · ${skill.pluginId}` : ""}`;
  const openConversationMenu = (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, id: string, directory: string, title: string, header = false) => {
    if (!id) return;
    event.preventDefault(); event.stopPropagation();
    const box = event.currentTarget.getBoundingClientRect();
    const x = "clientX" in event && event.type === "contextmenu" ? event.clientX : header ? box.right - 220 : box.left;
    const y = "clientY" in event && event.type === "contextmenu" ? event.clientY : box.bottom + 4;
    if (!header && event.type !== "click") event.currentTarget.querySelector<HTMLButtonElement>(".conversation__nav-thread-main")?.focus({ preventScroll: true });
    setConversationMenu({ id, cwd: directory, title, header, x, y, trigger: event.currentTarget });
  };
  const rowMenuKey = (event: KeyboardEvent<HTMLElement>, id: string, directory: string, title: string) => {
    if (event.key === "ContextMenu" || event.key === "F10" && event.shiftKey) openConversationMenu(event, id, directory, title);
  };
  const executorThreadIds = new Set(collaboration.snapshot.tasks.flatMap(task => task.executorThreadId ? [task.executorThreadId] : []));
  const isHiddenInternalThread = (id: string, title: string) =>
    id !== threadId && /^Use the native image gen/i.test(title.trim());
  const relatedTasks = (controllerId: string) => [...new Map(collaboration.snapshot.tasks
    .filter(task => task.controllerThreadId === controllerId && task.executorThreadId)
    .map(task => [task.executorThreadId, task])).values()];
  const nav = <aside className="conversation__nav conversation__nav--sample" aria-label="项目与会话">
    <form className="conversation__search" onSubmit={(event) => { event.preventDefault(); setDirectoryPages({}); setSearchTerm(searchInput.trim()); }}><input aria-label="搜索会话" placeholder="搜索会话…" value={searchInput} onChange={(event) => setSearchInput(event.target.value)} /><button type="submit" aria-label="搜索">⌕</button></form>
    <button className="conversation__new-chat" type="button" aria-label="新聊天" onClick={() => { void chooseThread(""); setThreadLoading(false); setThreadError(""); setOlderCursor(null); setOlderError(""); setDirectoryMenuOpen(false); }}><span aria-hidden="true">＋</span><span>新聊天</span></button>
    {preferencesError && <p className="conversation__load-state conversation__load-state--error" role="alert">{preferencesError}<button onClick={() => preferencesLoaded ? setPreferencesSaveRetry((value) => value + 1) : setPreferencesReload((value) => value + 1)}>重试</button></p>}
    <div className="conversation__nav-heading"><span>置顶</span></div>
    {Object.entries(pinnedThreads).filter(([id, pinned]) => {
      if (executorThreadIds.has(id)) return false;
      const entry = allKnownThreads.find((thread) => thread.id === id) ?? { id, preview: pinned.title };
      return !isHiddenInternalThread(id, originalThreadTitle(entry));
    }).map(([id, pinned]) => {
      const entry = allKnownThreads.find((thread) => thread.id === id) ?? { id, preview: pinned.title };
      const displayTitle = threadTitle(entry);
      return <div className="conversation__nav-thread" key={id} onContextMenu={(event) => openConversationMenu(event, id, pinned.cwd, originalThreadTitle(entry))} onKeyDown={(event) => rowMenuKey(event, id, pinned.cwd, originalThreadTitle(entry))}>
        <button className={`conversation__nav-thread-main${threadId === id ? " is-active" : ""}`} title={originalThreadTitle(entry)} onClick={() => selectDirectoryThread(pinned.cwd, id)}>{displayTitle}</button>
        <button type="button" className="conversation__nav-thread-options" aria-label={`更多操作 ${displayTitle}`} title="会话操作"
          onClick={event => openConversationMenu(event, id, pinned.cwd, originalThreadTitle(entry))}>⋯</button>
        {relatedTasks(id).map(task => <button key={task.taskId} className="conversation__collaboration-related" aria-label={`打开协作任务：${task.contract.name}`} onClick={() => selectDirectoryThread(task.cwd, task.executorThreadId!)}>↳ {task.contract.name}</button>)}
        <span className="conversation__pinned-indicator" aria-label="已置顶">◆</span>
      </div>;
    })}
    <div className="conversation__nav-heading"><span>项目</span></div>
    {threadsLoading && <p className="conversation__load-state" role="status">正在读取最近会话…</p>}
    {threadsError && <p className="conversation__load-state conversation__load-state--error" role="alert">会话读取失败：{threadsError}<button onClick={() => setReloadKey((value) => value + 1)}>重试</button></p>}
    {directories.map((directory) => {
      const unavailable = workspaceDirectories.find((entry) => entry.cwd === directory && entry.status !== "available");
      const page = directoryPages[directory];
      const directoryRecent = recentThreads.filter((entry) => listDirectory(entry) === directory);
      const baseThreads = page
        ? [...page.threads, ...directoryRecent.filter((entry) => !page.threads.some((loaded) => loaded.id === entry.id))]
        : directoryRecent;
      const visibleCandidates = sessionThreads([
        ...baseThreads, ...(!searchTerm ? threads.filter((entry) => listDirectory(entry) === directory) : [])
      ], threadId, items);
      const visible = sortSessionThreads(visibleCandidates.filter(entry => listDirectory(entry) === directory
        && !executorThreadIds.has(entry.id) && !pinnedThreads[entry.id]
        && !isHiddenInternalThread(entry.id, originalThreadTitle(entry))), sentAt);
      return <div className="conversation__nav-project" key={directory}>
        <button className={`conversation__nav-project-toggle${cwd === directory ? " is-current" : ""}`} disabled={!preferencesLoaded || Boolean(unavailable)} title={directory} aria-expanded={openDirectories[directory] !== false} onClick={() => { applyCwd(directory); toggleDirectory(directory); }}><span className="conversation__chevron" aria-hidden="true">{openDirectories[directory] !== false ? "⌄" : "›"}</span><svg className="conversation__project-folder" viewBox="0 0 24 24" aria-hidden="true"><path fill="#E4A62D" d="M2 6a2 2 0 0 1 2-2h5l2 2h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z"/><path fill="#F5C451" d="M2 10a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z"/></svg><span className="conversation__project-name">{directoryLabel(directory)}{unavailable ? " · 目录不可用" : ""}</span></button>
        {unavailable && <p className="conversation__load-state conversation__load-state--error">{unavailable.error || "目录不可用，请检查文件夹位置"}</p>}
        {!unavailable && openDirectories[directory] !== false && <div className="conversation__nav-project-threads">
          {visible.map((entry) => {
            const title = threadTitle(entry);
            const originalCwd = entry.cwd ?? directory;
            return <div className="conversation__nav-thread" key={entry.id} onContextMenu={(event) => openConversationMenu(event, entry.id, originalCwd, originalThreadTitle(entry))} onKeyDown={(event) => rowMenuKey(event, entry.id, originalCwd, originalThreadTitle(entry))}>
              <button className={`conversation__nav-thread-main${threadId === entry.id ? " is-active" : ""}`} title={originalThreadTitle(entry)} onClick={() => selectDirectoryThread(originalCwd, entry.id)}>{title}</button>
              <button type="button" className="conversation__nav-thread-options" aria-label={`更多操作 ${title}`} title="会话操作"
                onClick={event => openConversationMenu(event, entry.id, originalCwd, originalThreadTitle(entry))}>⋯</button>
              {relatedTasks(entry.id).map(task => <button key={task.taskId} className="conversation__collaboration-related" aria-label={`打开协作任务：${task.contract.name}`} onClick={() => selectDirectoryThread(task.cwd, task.executorThreadId!)}>↳ {task.contract.name}</button>)}
            </div>;
          })}
          {page?.loading && <p className="conversation__load-state" role="status">正在读取…</p>}
          {page?.error && <p className="conversation__load-state conversation__load-state--error" role="alert">{page.error}<button onClick={() => void loadDirectory(directory)}>重试</button></p>}
          {!page?.loading && !page?.error && visible.length === 0 && <p className="conversation__load-state">此目录暂无会话。</p>}
          {page?.nextCursor && <button className="conversation__more" onClick={() => void loadDirectory(directory, page.nextCursor!)}>加载更多</button>}
        </div>}
      </div>;
    })}
    {recentCursor && <button className="conversation__more" onClick={() => void loadMore()}>加载更多最近会话</button>}
  </aside>;

  const headerThread = allKnownThreads.find((entry) => entry.id === threadId) ?? { id: threadId };
  const contextActions: ContextMenuAction[] = conversationMenu ? [
    { id: "rename", label: "重命名" }, ...(!embedded ? [{ id: "pin", label: pinnedThreads[conversationMenu.id] ? "取消置顶" : "置顶", disabled: !preferencesLoaded }] : []),
    ...(!isTauriRuntime() ? [{ id: "fork", label: "创建分支", separatorBefore: true },
      ...(conversationMenu.header ? [{ id: "goal-set", label: "持续目标", disabled: !!preparation || running }, { id: "review", label: "代码审查", disabled: !!preparation || running }] : [])] : []),
    { id: "archive", label: "归档", separatorBefore: true }
  ].filter(action => (!chatAnalysis || conversationMenu.id !== threadId || action.id === "pin") && (!independentExecutor || conversationMenu.id !== threadId || !["fork", "goal-set", "review"].includes(action.id))) : [];
  const rightPanelOpen = previewOpen || subtaskView?.parentId === threadId;
  useEffect(() => {
    const node = messagesRef.current;
    if (!node) return;
    const update = () => { if (followMessages.current) node.scrollTop = node.scrollHeight; else setShowLatest(true); };
    const mutation = typeof MutationObserver === "undefined" ? null : new MutationObserver(update);
    mutation?.observe(node, { subtree: true, childList: true, characterData: true });
    return () => mutation?.disconnect();
  }, [threadId]);
  useLayoutEffect(() => {
    const anchor = olderPageAnchor.current;
    olderPageAnchor.current = null;
    const viewport = messagesRef.current;
    if (anchor && viewport?.contains(anchor.node) && !followMessages.current) {
      viewport.scrollTop += anchor.node.getBoundingClientRect().top - anchor.top;
      historyScrollTop.current = viewport.scrollTop;
    }
  }, [turns]);
  useEffect(() => { followMessages.current = true; historyScrollTop.current = messagesRef.current?.scrollTop ?? 0; setShowLatest(false); }, [threadId]);
  useEffect(() => { const node = messagesRef.current; if (node && followMessages.current) node.scrollTop = node.scrollHeight; else if (node && items.length) setShowLatest(true); }, [liveTimeline, turns, threadLoading]);
  const showArtifact = (path: string) => {
    if (!path) return;
    setInspectorTab("preview");
    if (!conversationMediaUrl(path)) { void showFile(path); return; }
    releasePreviewImage();
    ++previewRequest.current;
    setFilePreview(null);
    setManageOpen(false);
    setSubtaskView(null);
    setSelectedArtifact(path);
    setPreviewOpen(true);
  };
  async function showFile(path:string){
    if(!threadId)return;setInspectorTab("preview");const request=++previewRequest.current;releasePreviewImage();setManageOpen(false);setSubtaskView(null);setFilePreview({path,kind:"loading"});setPreviewOpen(true);
    try{
      const response=await fetch(`/api/conversations/${encodeURIComponent(threadId)}/file-preview?path=${encodeURIComponent(path)}`);
      if(!response.ok){const value=await response.json().catch(()=>null);throw new Error(value?.error||'文件无法预览，请稍后重试。');}
      const mime=response.headers.get('Content-Type')?.split(';')[0];
      if(['image/png','image/jpeg','image/webp','image/gif'].includes(mime??'')){
        const blob=await response.blob();if(request!==previewRequest.current)return;
        const url=URL.createObjectURL(blob);previewImage.current=url;setFilePreview({path,kind:"image",url});
      }else{
        const value=await response.json();
        if(request===previewRequest.current)setFilePreview(readFilePreview(path,value));
      }
    }catch(cause){if(request===previewRequest.current)setFilePreview({path,kind:"error",message:conversationError(cause)});}
  }
  const businessHistoryId = isTauriRuntime() && businessDirectory(cwd)?.id === selectedProjectId
    ? selectedProjectId : undefined;
  const productWorkspace = bootstrap?.businessWorkspaces?.products;
  const canContinueProduct = isTauriRuntime() && !embedded && !!threadId && threadLink?.threadId === threadId
    && !!productWorkspace && threadLink.projectId === productWorkspace.id && threadLink.cwd !== productWorkspace.path;
  async function continueProduct() {
    if (!canContinueProduct || !productWorkspace || sendLock.current) return;
    const epoch = threadEpoch.current;
    const key = `handoff:${threadId}`;
    if (productLaunch.current?.key !== key) productLaunch.current = { key, requestId: crypto.randomUUID() };
    sendLock.current = true;
    setWorking(true);
    setError("");
    try {
      const result = await xiaohongshuProductApi.startConversation(productWorkspace.id, "upload", productWorkspace.path, productLaunch.current.requestId, [], threadId);
      if (epoch === threadEpoch.current) {
        window.dispatchEvent(new CustomEvent(OPEN_LINKED_CONVERSATION, { detail: { threadId: result.thread.id, cwd: result.thread.cwd } }));
      }
    } catch (cause) { if (epoch === threadEpoch.current) setError(conversationError(cause)); }
    finally { sendLock.current = false; setWorking(false); }
  }
  async function openModuleHistory(thread: CodexThread) {
    const request = ++productHistoryRequest.current;
    if (thread.cwd === cwd) { await chooseThread(thread.id); return; }
    if (!businessHistoryId || !thread.cwd) return;
    const originalCwd = thread.cwd;
    try {
      const result = await conversationApi.readPage(thread.id, { activate: false });
      if (request !== productHistoryRequest.current) return;
      if (result.thread.id !== thread.id || result.thread.cwd !== originalCwd || result.link?.cwd !== originalCwd
        || result.link?.projectId !== businessHistoryId) throw new Error("无法核对旧会话的业务归属。");
      window.dispatchEvent(new CustomEvent(OPEN_LINKED_CONVERSATION, { detail: { threadId: thread.id, cwd: originalCwd } }));
    } catch (cause) { if (request === productHistoryRequest.current) setError(conversationError(cause)); }
  }
  const moduleActions = embedded && !controlledWorkflow ? <ModuleConversationHistory cwd={cwd} projectId={businessHistoryId} threadId={threadId} active={active} onSelect={thread => void openModuleHistory(thread)} onNew={() => { void chooseThread(""); setThreadLoading(false); setThreadError(""); }} /> : null;
  const pendingQuestion = !independentExecutor && approvals.find(approval => approval.method === "item/tool/requestUserInput" &&
    !collaboration.snapshot.questions.some(question => question.origin.requestId === approval.requestId && question.origin.connectionNonce === approval.connectionNonce));
  return <div className={`conversation${embedded ? " conversation--embedded" : ""}`} aria-hidden={!active}>
    {!embedded && nav}
    <section ref={mainRef} style={{ "--conversation-panel-width": `${visiblePanelWidth}px` } as CSSProperties} className={`conversation__main${rightPanelOpen ? " conversation__main--preview" : ""}${mainWidth >= 840 ? " conversation__main--split" : ""}`}
      onDragOver={event=>{if(Array.from(event.dataTransfer.types).includes('Files'))event.preventDefault();}}
      onDrop={event=>{const files=pastedFiles(event.dataTransfer);if(!files.length)return;event.preventDefault();void attachIncomingFiles(files);}}>
<header className={`conversation__header${threadId ? "" : " conversation__header--new"}`} onContextMenu={(event) => openConversationMenu(event, threadId, cwd, originalThreadTitle(headerThread), true)}><div className="conversation__header-title">{threadId && !embedded && directoryLabel(cwd) && <><span className="conversation__header-project" title={cwd}>{directoryLabel(cwd)}</span><span className="conversation__header-sep" aria-hidden="true">/</span></>}<strong title={threadId ? originalThreadTitle(headerThread) : undefined}>{threadId ? threadTitle(headerThread) : emptyTitle ?? "新会话"}</strong></div><button type="button" className="conversation__env-toggle" aria-pressed={environmentOpen} aria-label="环境信息" title="环境信息" onClick={() => { setEnvironmentOpen((open) => !open); if (!environmentOpen) void refreshEnvironment(); }}><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><path d="M5 7h14M5 12h14M5 17h14"/></svg></button><button className="conversation__preview-toggle" onClick={() => { setConversationMenu(null); setManageOpen(false); setSubtaskView(null); setEnvironmentOpen(false); if (!rightPanelOpen) setInspectorTab("preview"); setPreviewOpen(!rightPanelOpen); }} aria-pressed={rightPanelOpen} aria-label={rightPanelOpen ? "收起检查器" : "打开检查器"} title={rightPanelOpen ? "收起检查器" : "文件、任务和预览"}><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></svg></button><button type="button" className="conversation__menu-trigger" aria-label="当前会话的更多操作" aria-haspopup="menu" aria-expanded={!!conversationMenu?.header} disabled={!threadId} onClick={(event) => conversationMenu?.header ? setConversationMenu(null) : openConversationMenu(event, threadId, cwd, originalThreadTitle(headerThread), true)}>⋯</button>
      {environmentOpen && <WorkspaceEnvironment snapshot={environment} loading={environmentLoading} error={environmentError} notice={environmentNotice} busy={environmentBusy} records={items.length} sessionBusy={runtime.busy} sources={attachments.map((item) => item.name || item.path.split(/[\\/]/).at(-1) || "附件")} onClose={() => setEnvironmentOpen(false)} onRefresh={() => void refreshEnvironment()} onOpen={(target) => void runEnvironment("open", () => workspaceEnvironmentApi.open(cwd, target), "已打开")} onCommit={(message) => void runEnvironment("commit", () => workspaceEnvironmentApi.commit(cwd, message), "提交已创建")} onPush={() => void runEnvironment("push", () => workspaceEnvironmentApi.push(cwd), "推送已完成")} onSwitch={(branch) => void runEnvironment("switch", () => workspaceEnvironmentApi.switchBranch(cwd, branch), "已切换分支")} onCreateWorktree={(name) => void runEnvironment("worktree", () => workspaceEnvironmentApi.addWorktree(cwd, name), "工作树已创建")} onUseWorktree={(directory) => void runEnvironment("open-tree", async () => { await workspaceEnvironmentApi.registerDirectory(directory); applyCwd(directory); setEnvironmentOpen(false); }, "已打开工作树")} onRemoveWorktree={(directory, force) => runEnvironment("remove", () => workspaceEnvironmentApi.removeWorktree(cwd, directory, force), "工作树已移除")} onAddFiles={(files) => void attachIncomingFiles(files)} />}</header>
      {conversationMenu && <WorkbenchContextMenu anchor={{ x: conversationMenu.x, y: conversationMenu.y }} trigger={conversationMenu.trigger} actions={contextActions} onClose={() => setConversationMenu(null)} onSelect={(action) => {
        if (action === "pin") { setPinnedThreads((current) => { const next = { ...current }; if (next[conversationMenu.id]) delete next[conversationMenu.id]; else next[conversationMenu.id] = { cwd: conversationMenu.cwd, title: conversationMenu.title }; return next; }); return; }
        setManageTarget(conversationMenu.header ? null : { id: conversationMenu.id, cwd: conversationMenu.cwd }); setManageAction(action); setManageOpen(true);
      }} />}
      {(error || session.state.failure) && <div className="conversation__error" role="alert">{error || session.state.failure}<button onClick={() => { setError(""); session.dispatch({ type: "dismissFailure", threadId }); }}>关闭</button></div>}
      {notice && <div className="conversation__notice" role="status">{notice}<button onClick={() => setNotice("")}>关闭</button></div>}
      {canContinueProduct && <div className="conversation__notice"><span>用商品工具接续时，新会话会带入原会话近期对话。</span><button onClick={() => void continueProduct()} disabled={working || running || !!activeTurn}>接续商品会话</button></div>}
      {syncAudit?.threadId === threadId && syncAudit.turnId === lastTurn?.id && !activeTurn && syncAudit.checks.some(check => check.id === "write-closeout" && check.state !== "passed") && <div className="conversation__notice" role="status" aria-label="保存结果核对">本次保存记录需要核对，请查看任务结果。<button onClick={() => setSyncAudit(null)}>关闭</button></div>}
      {preparation && <div className="conversation__notice" aria-label="只读准备"><span>此会话仅做只读准备。</span></div>}
      {preparation?.ingest && !preparation.intake && onReviewKnowledgeIngest && <div className="conversation__notice">{preparation.ingest.projectId !== selectedProjectId ? <span>项目已切换，请回到原项目审阅沉淀建议。</span> : <button className="ghost-button" disabled={running || !!activeTurn || threadLoading || !lastTurn || lastTurn.status !== "completed"} onClick={() => onReviewKnowledgeIngest({ ...preparation.ingest!, threadId })}>审阅沉淀建议</button>}</div>}
      {syncPreparation && onContinueKnowledgeSave && <div className="conversation__notice"><button className="ghost-button" disabled={!captureKey} onClick={() => { setInspectorTab("preview"); setPreviewOpen(true); }}>审阅同步终稿</button></div>}
      {preparation?.intake && !preparation.ingest && onReviewKnowledgeIntake && <div className="conversation__notice">{preparation.intake.projectId !== selectedProjectId ? <span>项目已切换，请回到原项目审阅资料分流。</span> : <button className="ghost-button" disabled={running || !!activeTurn || threadLoading || !lastTurn || lastTurn.status !== "completed"} onClick={() => onReviewKnowledgeIntake({ ...preparation.intake!, threadId })}>审阅资料分流</button>}</div>}
      <div ref={messagesRef} className="conversation__messages" aria-live="polite" onScroll={event => scrollMessages(event.currentTarget)}>
        <div className="conversation__message-column">
        {threadLoading && <p className="conversation__load-state" role="status">正在读取会话…</p>}
        {threadError && <p className="conversation__load-state conversation__load-state--error" role="alert">会话读取失败：{threadError}<button onClick={() => void refresh(threadId)}>重试</button></p>}
        {olderCursor && <button className="conversation__timeline-more" disabled={olderLoading} onClick={() => void loadOlder()}>{olderLoading ? "正在读取更早记录…" : "读取更早记录"}</button>}
        {olderError && <p className="conversation__load-state conversation__load-state--error" role="alert">较早记录读取失败：{olderError}<button onClick={() => void loadOlder()}>重试</button></p>}
        {!items.length && !threadId && !controlledWorkflow?.results && emptyMessage && <div className="conversation__empty-message">{emptyTitle && <h2>{emptyTitle}</h2>}<p>{emptyMessage}</p></div>}{!items.length && !threadId && !controlledWorkflow?.results && !emptyMessage && (workflow ? <div className="conversation__empty"><h2 className={workflow?.kind === "visual" ? "conversation__empty-title--gradient" : undefined}>{workflow ? workflow.kind === "visual" ? "把材料变成成套图片" : "开始处理内容" : workspaceName}</h2><p>{workflow ? workflow.kind === "text" && workflow.tool === "youtube" ? "粘贴 YouTube 视频链接，提取字幕。此入口仅支持 YouTube。" : workflow.kind === "visual" ? "拖入 Word 或正文，说说张数、风格和要求。" : "添加内容或文件，说明处理要求。" : "选择项目，描述创作或处理要求。"}</p></div> : <div className="conversation__empty"><h2>{workspaceName || "开始新对话"}</h2><p>选择项目，描述创作或处理要求。</p></div>)}
        {turns.some((turn) => (turn.historyWarnings?.length ?? 0) > 0) && <p className="conversation__load-state" role="status">导入历史只展示公开文字，旧工具和图片记录尚未完整还原；过长文字会标为摘录。</p>}
        {!isTauriRuntime() && threadId && <AuxWorkerTaskPanel key={`aux:${threadId}`} threadId={threadId} turnId={lastTurn?.id ?? ""} turnStatus={lastTurn?.status} onHandoff={text => setDraft(current => current.trim() ? `${current.trimEnd()}\n\n${text}` : text)} />}
        <ConversationTimeline key={threadId} entries={controlledWorkflow?.formatEntries?controlledWorkflow.formatEntries(items):items} taskTurnId={taskTurnId} focusedEntryKey={taskDetailFocus.key} focusRequest={taskDetailFocus.request} afterTurn={workflow?.kind === "visual" ? (turnId) => {
          const generated = items.filter((entry) => entry.turnId === turnId && entry.item.type === "imageGeneration" && entry.item.status === "completed").filter((entry) => conversationMediaUrl(entry.item.mediaUrl) || artifactPaths(entry.item).some(isImage));
          if (!generated.length) return null;
          return <section className="conversation__result-images" key={turnId} aria-label="本轮成品图片">{generated.map((entry, index) => {
            const file = artifactPaths(entry.item).find(isImage), src = conversationMediaUrl(entry.item.mediaUrl);
            return <article key={entry.key}><button onClick={() => showArtifact(src || file || "")}>{src ? <img src={src} alt={`成品图片 ${index + 1}`} loading="lazy" /> : (file?.split("/").at(-1) || "查看图片")}</button><button disabled={!file} title={file ? "把此图附加到下一条消息" : "该记录没有可引用的本地文件"} onClick={() => { if (file) addAttachments([{ type: "localImage", path: file, name: file.split(/[\\/]/).at(-1) || "成品图片" }]); }}>选择此图继续修改</button></article>;
          })}</section>;
        } : undefined}
          onSubtask={(childId) => { setManageOpen(false); setSubtaskView({ parentId: threadId, childId }); setPreviewOpen(false); }}
          taskSummary={taskTurnId ? <ConversationTaskSummary entries={items} turnId={taskTurnId} livePlan={taskPlanView(liveTaskPlan, taskTurnId, eventAfterRef.current)} pendingConfirmations={approvals.length} getArtifactPaths={artifactPaths}
            onInspect={(entry) => setTaskDetailFocus((current) => ({ key: entry.key, request: current.request + 1 }))}
            onArtifact={showArtifact} /> : null}
          running={timelineRunning} runningStatus={status} sessionKey={threadId} localImageUrl={path => attachmentUrl({ path })}
          onRetryMissingReply={threadId && !running && !working && !activeTurn && !preparation ? () => void send("继续") : undefined}
          onArtifact={showArtifact} onFileLink={threadId ? path=>void showFile(path) : undefined} onLoadDetail={({ turnId, item }, offset) => {
          if (!item.id || !threadId) throw new Error("这条记录没有可读取的详情标识。");
          return conversationApi.readItemDetail(threadId, turnId, item.id, offset);
        }} />
        {followupSendingThread && followupSendingThread === threadId && <p className="conversation__process-waiting" role="status">发送中</p>}
        {isTauriRuntime() && active && !preparation && lastTurn?.id
          && threadLink?.threadId === threadId && threadLink.projectId && threadLink.projectId === productWorkspace?.id
          && <ConversationDirectoryUpload key={`${threadId}:${lastTurn.id}`} threadId={threadId} turnId={lastTurn.id} projectId={threadLink.projectId} locked={Boolean(running || activeTurn || lastTurn.status !== "completed")} />}
        {(!isTauriRuntime() || (threadLink?.threadId === threadId && 'rustPublishingTool' in threadLink && threadLink.rustPublishingTool === true))
          && !preparation && threadId && lastTurn?.status === "completed" && !running && !activeTurn &&
          <ConversationPublishingPreview key={`publishing:${threadId}:${lastTurn.id}`} threadId={threadId} />}
        {!preparation && threadId && !running && !activeTurn && <section aria-label="管线结果入口">{items.filter(({ item }) => item.id && (item.type === 'dynamicToolCall' && item.tool === 'echo_pipeline_preview' || item.type === 'commandExecution' && String(item.command ?? '').includes('bridge.py') && String(item.command ?? '').includes('--bound-context'))).map(entry => <button className="ghost-button" key={entry.key} onClick={() => { setPipelineNotice(''); setPipelineSource({ threadId, turnId: entry.turnId, itemId: String(entry.item.id) }); }}>审阅管线成品</button>)}</section>}
        {controlledWorkflow?.results}
        {pipelineSource && pipelineSource.threadId === threadId && <KnowledgePipelineReviewPanel source={pipelineSource} onClose={() => setPipelineSource(null)} onHandoff={value => {
          if (value.kind === 'topic') { if (!onReviewPipelineTopic) { setPipelineNotice('知识页导航入口不可用，请先保存当前工作再重试。'); return; } onReviewPipelineTopic(value); }
          else if (value.kind === 'knowledge') { if (!onContinueKnowledgeSave) { setPipelineNotice('知识页保存入口不可用，项目稿件已保留。'); return; } onContinueKnowledgeSave(value); }
          else setPipelineNotice('管线成品已保存到当前项目的文稿列表。');
          setPipelineSource(null);
        }} />}
        {pipelineNotice && <p role="status">{pipelineNotice}</p>}
        {larkMessages.map((message, index) => <LarkDocumentMessage key={message.request?.id ?? index} value={message} threadId={threadId ?? ""} />)}
        {researchAuthorizationMessage && <div className="conversation__notice" role="status" aria-label="内容雷达操作确认">{researchAuthorizationMessage}</div>}
        {approvals.filter(approval => approval.method !== "item/tool/requestUserInput").map((approval) => <ConversationApproval key={`${approval.connectionNonce}:${approval.requestId}`} approval={approval} onRespond={(input) => respond(approval, input)} />)}
        {collaborationSupported && threadId && !preparation && !chatAnalysis && !ordinaryHostTask && <ConversationCollaboration key={`collaboration:${threadId}`} active={active} threadId={threadId} snapshot={collaboration.snapshot} loading={collaboration.loading} error={collaboration.error} executor={independentExecutor} onCaptureOutcome={onCaptureOutcome} onRefresh={collaboration.refresh} onOpen={(id, directory) => selectDirectoryThread(directory, id)} />}
        {(timelineRunning ? !items.length : !!status) && <div className="conversation__running" role="status"><WorkbenchMark size={16} mood={timelineRunning ? "busy" : "still"} />{status || "正在处理"}</div>}
      </div>
      </div>
      {showLatest && <button className="conversation__latest" onClick={() => { const node = messagesRef.current; followMessages.current = true; setShowLatest(false); if (node) node.scrollTop = node.scrollHeight; }}>查看最新消息 ↓</button>}
      {controllerUnavailable && <p role="status">本会话已交出主控或交接仍待核实，请从协作卡片打开接续会话。</p>}
      {pendingQuestion && <ConversationQuestion key={`${threadId}:${pendingQuestion.connectionNonce}:${pendingQuestion.requestId}`}
        active={active} approval={pendingQuestion} onRespond={input => respond(pendingQuestion, input)} />}
      {isTauriRuntime() && active && !preparation && productWorkspace?.id
        && (threadLink?.projectId === productWorkspace.id || cwd === productWorkspace.path)
        && <ProductDirectoryUploadDock projectId={productWorkspace.id} />}
      {!independentExecutor && !controllerUnavailable && <div className="conversation__composer">
        <div className="conversation__workspace" ref={directoryAnchor}>
          {embedded ? <span className="conversation__workspace-label" title={cwd}>{directoryLabel(cwd)}</span>
            : <button type="button" className="conversation__cwd-trigger" title={cwd} aria-haspopup="menu" aria-expanded={directoryMenuOpen} disabled={!!preparation || !!chatAnalysis} onClick={() => { mainRef.current?.querySelectorAll(".conversation__composer details[open]").forEach(node => node.removeAttribute("open")); setDirectoryMenuOpen(!directoryMenuOpen); setSkillMenuOpen(false); setConversationMenu(null); }}><span aria-hidden="true">▱</span><span>{directoryLabel(cwd) || "选择项目"}</span><span aria-hidden="true">⌄</span></button>}
          {!embedded && <small className="conversation__cwd-status">{threadId ? "当前会话目录" : "新聊天保存到此项目"}</small>}
          {moduleActions}
        {directoryMenuOpen && !chatAnalysis && !embedded && <div className="conversation__cwd-menu" role="group" aria-label="切换工作目录" onKeyDown={(event) => { if (event.key === "Escape") setDirectoryMenuOpen(false); }}>
          {directories.map((directory) => {
            const unavailable = workspaceDirectories.find((entry) => entry.cwd === directory && entry.status !== "available");
            return <button key={directory} title={unavailable?.error || directory} disabled={Boolean(unavailable)} className={cwd === directory ? "is-current" : ""} onClick={() => applyCwd(directory)}>{directoryLabel(directory)}{unavailable ? " · 目录不可用" : ""}</button>;
          })}
          {onAddWorkspaceDirectory && <button type="button" disabled={directoryPicking} onClick={() => void pickWorkspaceDirectory()}>{directoryPicking ? "正在选择…" : "选择新文件夹…"}</button>}
          <div className="conversation__cwd-entry"><input ref={cwdInputRef} aria-label="本机目录绝对路径" defaultValue={cwd} onKeyDown={(event) => { if (event.key === "Enter") applyCwd(event.currentTarget.value.trim()); }} spellCheck={false} placeholder="输入本机目录绝对路径" /><button onClick={() => applyCwd(cwdInputRef.current?.value.trim() ?? "")}>切换</button></div>
        </div>}

        </div>
        {lastExecution && <small className="conversation__execution-config">本轮已发送：{lastExecution.model} · {lastExecution.effort}{lastExecution.approvalMode && ` · ${{ request: "请求批准", auto: "帮我批准", full: "完全访问权限" }[lastExecution.approvalMode]}`}{lastExecution.permissions && ` · ${({ ":workspace": "当前项目", ":read-only": "只读", ":danger-full-access": "完全访问" } as Record<string, string>)[lastExecution.permissions] ?? lastExecution.permissions}`}</small>}
        {pasteBusy && <p role="status">正在附加剪贴板文件…</p>}
        {composerAttachments.length > 0 && <div className="conversation__skill-chips">{composerAttachments.map((file) => <span className="conversation__skill-chip" key={file.path}>{file.type === "localImage" ? <button type="button" className="conversation__attachment-preview" aria-label={`预览附件${file.name}`} onClick={() => { const images = composerAttachments.filter(value => value.type === "localImage").map(value => ({ src: attachmentUrl(value), name: value.name })); setAttachmentPreview({ images, index: images.findIndex(value => value.src === attachmentUrl(file)) }); }}><img src={attachmentUrl(file)} alt="" />{file.name}</button> : file.name}<button aria-label={`移除附件${file.name}`} onClick={() => removeAttachment(file.path)}>×</button></span>)}</div>}
        {queuedMessage && <div className="conversation__queued"><span>待发送：{queuedMessage.text.slice(0, 120)}</span><button type="button" className="ghost-button" onClick={() => { void conversationApi.cancelQueue(threadId).then(() => { setDraft(queuedMessage.text); setAttachments(queuedMessage.attachments ?? []); setQueuedMessage(null); }).catch((cause) => setError(conversationError(cause))); }}>取消并编辑</button></div>}
        {skillSelectionNotice && <p role="status">{skillSelectionNotice}</p>}
        {selectedSkills.length > 0 && <div className="conversation__skill-chips">{selectedSkills.map((selected) => <span className="conversation__skill-chip" key={`${selected.name}:${selected.path}`} title={selected.path}>{selected.name}<small> · {selected.path}</small><button aria-label={`移除技能${selected.name}`} title="移除技能" onClick={() => setSelectedSkills((current) => current.filter((item) => item.name !== selected.name || item.path !== selected.path))}>×</button></span>)}</div>}
        {selectedSkills.length > 0 && <div aria-label="所选技能运行条件">{selectedSkills.map((selected) => {
          const skill = skills.find((item) => item.name === selected.name && item.path === selected.path);
          return <div key={`${selected.name}:${selected.path}`}><strong>{selected.name}</strong>{skillsError
            ? <p>技能清单读取失败，运行条件未确认。请重新打开技能列表并重试。</p>
            : skillsPending ? <p>运行条件尚未确认，请等待本次清单读取。</p>
            : skill?.dependencies?.tools.length ? skill.dependencies.tools.map((dependency, index) => <p key={index}>{dependency.value}：{skill.dependencyChecks?.[index]?.reason ?? "依赖声明，尚未核验"}</p>)
            : <p>未声明运行依赖；技能整体可用性尚未核验。</p>}</div>;
        })}</div>}
        {isTauriRuntime() && !preparation && !controlledWorkflow && !controllerContinuation && !chatAnalysis && !independentExecutor
          && !running && !activeTurn && !draft.trim() && lastTurn?.status === "completed" && lastTurn.items?.some(item => item.type === "plan")
          && <button className="ghost-button" type="button" disabled={working || threadLoading} onMouseDown={event => event.preventDefault()}
            onClick={() => void send({text:"按刚才确认的计划执行。",mode:"default"})}>确认并执行计划</button>}
        {skillMenuOpen && !chatAnalysis && <div className="conversation__skill-menu" role="listbox" aria-label="选择操作或技能">
          {commands.length>0&&<div role="group" aria-label="会话操作"><p>会话操作</p>{commands.map((command,index)=><button type="button" key={command.id} role="option" aria-selected={skillFocus===index} className={skillFocus===index?'is-focused':''} onMouseDown={event=>event.preventDefault()} onClick={()=>chooseCommand(index)}><span>{command.label}</span><small>{command.description}</small></button>)}</div>}
          {skillsLoading && <p role="status">正在读取技能…</p>}
          {skillsError && <p role="alert">技能读取失败：{skillsError}<button onClick={() => setSkillReloadKey((value) => value + 1)}>重试</button></p>}
          {skillReadErrors.map((entry, index) => <p role="alert" key={`${entry.path}:${index}`}>技能读取失败：{entry.path} — {entry.message}</p>)}
          {skillGroups.map((group) => <div role="group" aria-label={group.name} key={group.key}>
            {group.sources.map((skill, index) => <button type="button" key={`${skill.name}:${skill.path}:${index}`} role="option" disabled={skillsPending || Boolean(skillsError)} aria-selected={selectableSkillChoices[skillFocus - commandCount] === skill} className={selectableSkillChoices[skillFocus - commandCount] === skill ? "is-focused" : ""} title={`${skill.name}\n${skill.path}`} onMouseDown={(event) => event.preventDefault()} onClick={() => chooseSkill(skill)}><span>{skill.name.split(":").at(-1)}</span><small>{group.conflictNames.length || group.sources.length > 1 ? skillSource(skill) : skill.description}</small></button>)}
          </div>)}
          {!skillsLoading && !skillsError && !skillReadErrors.length && !skillChoices.length && <p>没有匹配的技能，仍可直接发送文字。</p>}
        </div>}
        {controlledWorkflow?.attachmentPreview}
        {controlledWorkflow?.attachFiles && <input ref={controlledFilePicker} hidden type="file" multiple accept=".png,.jpg,.jpeg,.webp,.mp4,.mov,.webm,.m4v" onChange={event => { const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ''; if (files.length) controlledWorkflow.attachFiles?.(files); }} />}
        {productTemplate && <div className="conversation__template-binding" role="status"><span>使用 {productTemplates.length} 组模板：{productTemplates.map(template => `「${template.name}」`).join("、")}</span><button type="button" aria-label="移除商品模板" onClick={onClearProductTemplate}>×</button></div>}
        {messageReference && <div className="conversation__knowledge-reference"><div><span>引用 · {messageReference.title}</span><button type="button" aria-label="移除知识库引用" onClick={onClearMessageReference}>×</button></div><blockquote>{messageReference.text}</blockquote></div>}
        <textarea ref={composerTextarea} value={draft} onChange={(event) => updateDraft(event.target.value)} onPaste={(event) => { void attachPastedFiles(event); }} onCompositionStart={() => { composingRef.current = true; }} onCompositionEnd={() => { composingRef.current = false; }} onKeyDown={(event) => {
          if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (skillMenuOpen && !chatAnalysis) {
            if (event.key === "Escape") { event.preventDefault(); setSkillMenuOpen(false); return; }
            if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setSkillFocus((current) => Math.max(0, Math.min(commandCount + selectableSkillChoices.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)))); return; }
            if (event.key === "Enter" && !event.shiftKey && commandCount+selectableSkillChoices.length>0) { event.preventDefault(); if(skillFocus<commandCount)chooseCommand(skillFocus);else if(selectableSkillChoices[skillFocus-commandCount]?.path)chooseSkill(selectableSkillChoices[skillFocus-commandCount]);return; }
          }
          if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void submitInput(); }
        }} placeholder={chatAnalysis ? "确认聊天中的本人身份，或继续补充分析要求…" : composerPlaceholder ?? (preparation ? "继续补充资料或确认整理方向…" : workflow?.kind === "visual" ? `添加内容或文件，描述${workflow.title}的主题和制作要求…` : workflow?.kind === "text" && workflow.tool === "youtube" ? "粘贴 YouTube 视频链接，提取字幕…" : workflow?.kind === "text" ? "添加内容，描述处理要求…" : "输入消息，或输入 / 选择操作与技能…")} rows={2} />
{visualInput && <ConversationVisualInput key={`${draftKey}:${visualInput}`} kind={visualInput} onClose={() => setVisualInput(null)} onAttach={attachVisual} />}
<div className="conversation__composer-footer conversation__composer-footer--sample">
<ConversationControlBar value={controls} approvalLocked={approvalLocked} onChange={(value) => setControlsByThread((old) => ({ ...old, [draftKey]: value }))} runtime={runtime} busy={running || working || !!activeTurn} providerLocked={Boolean(threadId)} locked={!!preparation || !!chatAnalysis || !!controllerContinuation||!!controlledWorkflow} onCompact={() => void compactContext()} onManage={() => { setManageTarget(null); setManageAction("rename"); setSubtaskView(null); setPreviewOpen(false); setManageOpen(true); }} addActions={controlledWorkflow?.attachFiles ? <button type="button" disabled={controlledWorkflow.disabled} onClick={() => controlledFilePicker.current?.click()}><ComposerMenuIcon kind="file"/><span>截图或录屏</span><small>录屏提取一帧作为参考</small></button> : controlledWorkflow||chatAnalysis?null:<>
  <button aria-label="文件和图片" disabled={!!preparation || pasteBusy} onClick={() => void chooseAttachments("files")}><ComposerMenuIcon kind="file"/><span>文件和图片</span><small>添加参考资料</small></button>
  <button aria-label="参考文件夹" disabled={!!preparation || pasteBusy} onClick={() => void chooseAttachments("folders")}><ComposerMenuIcon kind="folder"/><span>参考文件夹</span><small>引用文件夹中的资料</small></button>
  {!embedded && onPrepareKnowledge && <><button aria-label="整理资料" disabled={!project || !!preparation || running} onClick={event => { event.currentTarget.closest("details")?.removeAttribute("open"); onPrepareKnowledge("intake"); }}><ComposerMenuIcon kind="draft"/><span>整理资料</span></button><button aria-label="处理收件箱" disabled={!project || !!preparation || running} onClick={event => { event.currentTarget.closest("details")?.removeAttribute("open"); onPrepareKnowledge("ingest"); }}><ComposerMenuIcon kind="inbox"/><span>处理收件箱</span></button></>}
  {project && <button aria-label="引用项目正文" onClick={() => setSelectedSource(`${project.path}/content/normalized.md`)}><ComposerMenuIcon kind="quote"/><span>引用项目正文</span></button>}
  <button aria-label="绘制草图" disabled={!!preparation} onClick={() => setVisualInput("sketch")}><ComposerMenuIcon kind="sketch"/><span>绘图</span><small>绘制草图</small></button>
  <button aria-label="附加应用快照" disabled={!!preparation} onClick={() => setVisualInput("snapshot")}><ComposerMenuIcon kind="snapshot"/><span>应用快照</span><small>选择窗口并预览</small></button>
  {!isTauriRuntime() && <button aria-label="持续目标" disabled={!threadId || !!preparation || running} title="选择空闲会话后设置持续目标" onClick={() => { setManageTarget(null); setManageAction("goal-set"); setManageOpen(true); }}><ComposerMenuIcon kind="goal"/><span>目标</span><small>设置要持续推进的目标</small></button>}
  <button aria-label="选择技能" disabled={!!preparation} onClick={()=>{setSkillsRequested(true);setSkillMenuOpen(true);setSlashStart(null);}}><ComposerMenuIcon kind="skill"/><span>技能</span><small>选择已接入的技能</small></button>
</>} sendAction={<>{(running || ownActiveTurn) && hasComposerInput && <WorkbenchSelect label="运行中输入方式" value={runningInputAction} onChange={(value) => setInputAction(value as typeof inputAction)} options={researchAuthorizationPending ? [{ value: "queue", label: "排队下一轮" }, { value: "switch", label: "停止后换模型继续" }] : [{ value: "steer", label: "追加当前要求" }, { value: "queue", label: "排队下一轮" }, { value: "switch", label: "停止后换模型继续" }]} />}<button className="conversation__send" disabled={showComposerStop ? working || stopPending || !threadId || (ownActiveTurn && !activeTurn.turnId && !runtime.turnId) : controlledWorkflow?.disabled || pasteBusy || !hasComposerInput || (selectedSkills.length > 0 && (skillsPending || Boolean(skillsError))) || working || stopPending || (ownActiveTurn && !activeTurn.turnId && !runtime.turnId)} onClick={() => showComposerStop ? stopCurrentTurn() : void submitInput()} aria-label={sendLabel} title={showComposerStop ? sendLabel : `${sendLabel} · Enter 发送，Shift+Enter 换行`}><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{showComposerStop ? <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" /> : <path d="M12 19V5m-6 6 6-6 6 6"/>}</svg></button></>} />
</div>
      </div>}
{manageOpen && !independentExecutor && <WorkbenchModal compact label={({ rename: "重命名会话", fork: "创建会话分支", archive: "归档会话", restore: "恢复会话", "goal-set": "持续目标", review: "代码审查" } as Record<string, string>)[manageAction] ?? "会话操作"} onClose={() => setManageOpen(false)}><ConversationNativePanel key={`${manageTarget?.id ?? threadId}:${manageAction}`} initialAction={manageAction} onlyActions={[manageAction]} reviewOnly={manageAction === "review"} threadId={manageTarget?.id ?? threadId} onClose={() => setManageOpen(false)} onThread={(id) => { if (manageTarget) selectDirectoryThread(manageTarget.cwd, id); else void chooseThread(id); }} onRefresh={(action) => { const targetId = manageTarget?.id ?? threadId; if (action === "delete" || action === "archive") { setThreads((old) => old.filter((entry) => entry.id !== targetId)); setRecentThreads((old) => old.filter((entry) => entry.id !== targetId)); setPinnedThreads((old) => { const next = { ...old }; delete next[targetId]; return next; }); if (targetId === threadId) void chooseThread(""); } else if (targetId === threadId) void refresh(threadId, action === "revert"); setDirectoryPages({}); setReloadKey((value) => value + 1); setManageOpen(false); }} onReview={async (target) => { const result = await conversationApi.review(threadId, target); setRuntime((state) => ({ ...state, busy: state.turnId === result.turn.id ? state.busy : true, turnId: result.turn.id })); void refresh(threadId); }} /></WorkbenchModal>}
{subtaskView?.parentId === threadId ? <ConversationSubtaskViewer key={`${threadId}:${subtaskView.childId}`} childId={subtaskView.childId} parentId={threadId} width={visiblePanelWidth} maxWidth={panelMax} onResize={setPanelWidth} parentCwd={preparation ? undefined : cwd} onOpen={preparation ? undefined : (id) => void chooseThread(id)} onClose={() => setSubtaskView(null)} /> : previewOpen && inspectorTab !== "preview" ? <ConversationInspector tab={inspectorTab} onTab={(tab) => { setInspectorTab(tab); if (tab === "files") void refreshEnvironment(); }} onClose={() => setPreviewOpen(false)} files={(environment?.files ?? []).map((file) => ({ ...file, path: file.path.startsWith("/") ? file.path : `${cwd.replace(/\/$/, "")}/${file.path}` }))} onOpenFile={(file) => { setInspectorTab("preview"); if (!threadId) { setPreviewOpen(true); setFilePreview({ path: file, kind: "error", message: "先打开一个会话，再预览这个文件。" }); return; } void showFile(file); }} task={taskTurnId ? <ConversationTaskSummary entries={items} turnId={taskTurnId} livePlan={taskPlanView(liveTaskPlan, taskTurnId, eventAfterRef.current)} pendingConfirmations={approvals.length} getArtifactPaths={artifactPaths} onInspect={(entry) => setTaskDetailFocus((current) => ({ key: entry.key, request: current.request + 1 }))} onArtifact={showArtifact} /> : null} busy={runtime.busy} /> : previewOpen && <aside className="conversation__preview"><header><strong>{preparation ? "草稿预览" : "结果预览"}</strong><InspectorTabs tab="preview" onTab={(tab) => { setInspectorTab(tab); if (tab === "files") void refreshEnvironment(); }} /><button onClick={() => setPreviewOpen(false)}>关闭</button></header>{preparation ? <><div className="conversation__item-text">{capture || syncPreparation ? captureDraft?.key === captureKey ? captureDraft.text : captureKey ? "正在读取完整稿…" : "最新回合完成后，完整稿会显示在这里。" : preparationDraft || "发送整理意图后，草稿会显示在这里。"}</div>{syncPreparation && <section aria-label="同步稿件保存">
  <button className="ghost-button" disabled={captureSaving || working || !captureTarget || !captureDraft || captureDraft.key !== captureKey || !onContinueKnowledgeSave} onClick={() => void saveCaptureDraft()}>保存同步稿并返回预览</button>
  {captureError && <p role="alert">{captureError}</p>}
</section>}{capture && <>{maintenanceNotice && <p role="alert">{maintenanceNotice}</p>}{maintenanceSuggestion?.key === captureViewKey && onReviewKnowledgeMaintenance && <button className="ghost-button" disabled={working || !captureDraft || captureDraft.key !== captureKey} onClick={() => { const value = maintenanceSuggestion; setMaintenanceSuggestion(null); onReviewKnowledgeMaintenance({ requestId: value.preview.previewId, projectId: selectedProjectId, workflow: value.workflow, preview: value.preview }); }}>{maintenanceSuggestion.workflow === "publication" ? "查看归档建议" : "查看资料更新建议"}</button>}<section aria-label="项目文稿保存"><section aria-label="捕获计划">
<label className="field-label">记录类型<WorkbenchSelect label="知识记录类型" value={captureType} onChange={value => { captureFieldsEdited.current = true; setCaptureType(value); }} disabled={captureSaving} options={[["idea","想法"],["topic","选题"],["product-research","商品资料"],["project","项目记录"],["method","方法论"],["insight","认知"],["decision","决策"],["standard-doc","独立规范"],["plan","方案"],["review","复盘"],["operation","工作学习记录"],["article","文章草稿"]].map(([value,label]) => ({ value, label }))} /></label>
<label className="field-label">标题<input type="text" className="field-input" aria-label="知识记录标题" value={captureTitle} maxLength={120} disabled={captureSaving} onChange={event => { captureFieldsEdited.current = true; setCaptureTitle(event.target.value); }} /></label>
{captureType === "plan" && <label className="field-label">方案分类<WorkbenchSelect label="知识方案分类" value={captureCategory} onChange={value => { captureFieldsEdited.current = true; setCaptureCategory(value); }} disabled={captureSaving} options={[["engineering_project","工程项目"],["content_product","内容产品"],["content_archive","内容档案"],["idea_or_decision","暂缓决策"],["historical_archive","历史归档"]].map(([value,label]) => ({ value, label }))} /></label>}
<p className="muted">更新既有页可直接沿用手动保存。新页面可先确认分类与关联；正文保持完整。</p>
{captureSuggestionNotice && <p className="muted" role="status">{captureSuggestionNotice}</p>}
<p>核心概念（可修改）</p>
{captureConcepts.map((concept, index) => <div key={index}><label className="field-label">概念名称<input type="text" className="field-input" aria-label={`概念名称 ${index + 1}`} value={concept.name} maxLength={80} disabled={captureSaving} onChange={event => (captureFieldsEdited.current = true, setCaptureConcepts(old => old.map((value, position) => position === index ? { ...value, name: event.target.value } : value)))} /></label><label className="field-label">简短理由<input type="text" className="field-input" aria-label={`概念理由 ${index + 1}`} value={concept.reason} maxLength={240} disabled={captureSaving} onChange={event => (captureFieldsEdited.current = true, setCaptureConcepts(old => old.map((value, position) => position === index ? { ...value, reason: event.target.value } : value)))} /></label><button className="ghost-button" disabled={captureSaving} onClick={() => (captureFieldsEdited.current = true, setCaptureConcepts(old => old.filter((_value, position) => position !== index)))}>移除该概念</button></div>)}
<button className="ghost-button" disabled={captureSaving || captureConcepts.length >= 8} onClick={() => (captureFieldsEdited.current = true, setCaptureConcepts(old => [...old, { name: "", reason: "" }]))}>补充概念</button>
<button className="ghost-button" disabled={captureSaving} onClick={() => void captureFolder()}>选择关联候选页（可选）</button>
{captureRoots.length > 0 && <label className="field-label">参考目录<WorkbenchSelect label="关联页授权目录" value={captureRoots.find(dir => dir === "." || captureDirectory === dir || captureDirectory.startsWith(dir + "/")) ?? ""} disabled={captureSaving} onChange={value => void captureFolder(value)} options={captureRoots.map(value => ({ value, label: value === "." ? "知识库根目录" : value }))} /></label>}
{captureDirectory && <p>{captureDirectory}</p>}
{captureDirectory && !captureRoots.includes(captureDirectory) && <button className="ghost-button" disabled={captureSaving} onClick={() => void captureFolder(captureDirectory.includes("/") ? captureDirectory.slice(0, captureDirectory.lastIndexOf("/")) : ".")}>返回上级目录</button>}
{captureEntries.map(entry => entry.type === "directory" ? <button className="ghost-button" key={entry.path} disabled={captureSaving} onClick={() => void captureFolder(entry.path)}>{entry.name}</button> : <label className="field-label checkbox-field" key={entry.path}><input type="checkbox" disabled={captureSaving || (!captureCandidates.includes(entry.path) && captureCandidates.length >= 8)} checked={captureCandidates.includes(entry.path)} onChange={event => setCaptureCandidates(old => event.target.checked ? [...old, entry.path] : old.filter(value => value !== entry.path))} />{entry.name}</label>)}
<p>关联范围：{captureCandidates.length ? captureCandidates.join("、") : "未选择候选页，不读取库内页面"}。</p>
<button className="ghost-button" disabled={captureSaving || working || !captureDraft || !captureTarget || !captureTitle.trim()} onClick={() => void prepareCapturePlan()}>生成分类与关联预览</button>
{capturePlan?.key === captureViewKey && <><p>分类：{CAPTURE_TYPE_LABELS[capturePlan.preview.plan.record_type] ?? "知识记录"}；建议目录：{capturePlan.preview.plan.target_dir}</p><p className="muted">{capturePlan.preview.source === "确认概念" ? "概念已按确认清单整理；仅参考所选页面。保存位置仍需确认。" : "概念按正文关键词整理，可能不够准确；仅参考所选页面。保存位置仍需确认。"}</p>{capturePlan.preview.plan.concepts.map(concept => <p key={concept.name}>{concept.name}：{concept.reason.replace("[降级]", "").trim()}</p>)}{capturePlan.preview.plan.related_pages.length ? capturePlan.preview.plan.related_pages.map(page => <p key={page.path}>{page.path}：{page.reason}</p>) : <p>未找到明确关联页。</p>}<p>概念可在上方修改后重新预览；正文需要调整时可回到会话补充。确认后进入完整草稿预览。</p></>}
</section><p>保存到项目：{captureTarget?.name || "请先选择目标项目"}</p><p className="muted">保存后继续选择知识库去向，本步只保存项目文稿。</p><button className="ghost-button" disabled={captureSaving || working || !captureTarget || !captureDraft || captureDraft.key !== captureKey || !onContinueKnowledgeSave} onClick={() => void saveCaptureDraft()}>{captureSaving ? "正在保存…" : capturePlan?.key === captureViewKey ? "确认计划，生成草稿并继续" : "保存为项目文稿并继续"}</button>{captureError && <p role="alert">{captureError}</p>}</section></>}</> : <>{filePreview ? <ConversationFilePreview file={filePreview} open={path => void showFile(path)} imageFailed={() => { releasePreviewImage(); setFilePreview({ path: filePreview.path, kind: "error", message: "图片无法解码，请在本机查看。" }); }} /> : selectedArtifact ? <img src={selectedArtifact} alt="会话结果" /> : <p>选择会话中的结果文件查看。</p>}{previewPaths.map((path) => <button key={path} onClick={() => showArtifact(path)}>{path.split("/").at(-1)}</button>)}</>}</aside>}
      {attachmentPreview && <ImagePreview images={attachmentPreview.images} initialIndex={attachmentPreview.index} onClose={() => setAttachmentPreview(null)} />}
    </section>
  </div>;
}
