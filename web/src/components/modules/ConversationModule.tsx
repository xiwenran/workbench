import { useEffect, useRef, useState } from "react";
import type { CodexThread, CodexTurn, ConversationApprovalInput, ConversationEvent, ConversationLink, ConversationTurnInput, NativeSkill } from "@core/conversation-types.js";
import type { BootstrapState, WorkspaceDirectory } from "../../shared/contracts.js";
import { conversationApi, type ConversationPreferences, type KnowledgePreparationHandoff } from "../../lib/conversation-api.js";
import { groupSkills } from "../../lib/skill-groups.js";
import { projectContentApi, type ProjectContentItem } from "../../lib/project-content-api.js";
import { toFileUrl } from "../../lib/helpers.js";
import { ConversationTimeline } from "../ConversationTimeline.js";
import { ConversationSubtaskViewer } from "../ConversationSubtaskViewer.js";
import { ConversationTaskSummary, conversationMediaUrl, currentTaskTurnId, newestTaskPlan, taskPlanView } from "../ConversationTaskSummary.js";
import { WorkbenchModal } from "../WorkbenchModal.js";
import { conversationWorkflowContext, type ConversationWorkflow } from "@core/conversation-workflow.js";
import { ConversationApproval, type ApprovalRequest } from "../ConversationApproval.js";
import { ConversationControlBar } from "../ConversationControlBar.js";
import { ConversationNativePanel } from "../ConversationNativePanel.js";
import { emptyRuntime, runtimeEvent, type ConversationControls } from "../../lib/conversation-controls.js";
import { getNativeBridge } from "../../lib/native-bridge.js";
import { ConversationVisualInput } from "../ConversationVisualInput.js";
import { applyTimelineEvent, emptyLiveTimeline, retainLiveChecks, timelineItemText } from "../../lib/conversation-timeline.js";
import { mergeThreadMetadata, sessionMessages, sessionThreads, sessionTitle, turnIsTerminal, useConversationSession, type PendingTurn } from "../../lib/conversation-session-state.js";
import type { TimelineItem } from "../../lib/conversation-timeline.js";

type Item = { id?: string; type: string; [key: string]: unknown };
const EMPTY_CONTROLS: ConversationControls = {};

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
    return `${String(item.tool ?? "图言工具")} · ${result?.summary ?? (item.success === false ? "执行失败" : "执行中")}`;
  }
  if (item.type === "commandExecution") return String(item.command ?? item.cmd ?? "执行命令");
  if (item.type === "fileChange") return "修改文件";
  return contentText(item.text ?? item.content ?? item.message ?? item.output ?? item.result);
}

function isImage(path: string): boolean { return /\.(png|jpe?g|webp|gif|svg)$/i.test(path); }
function isAbsoluteDirectory(path: string): boolean { return /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(path); }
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

export function ConversationModule({ bootstrap, workspaceDirectories = [], selectedProjectId, initialSourcePath = "", skillConfigurationRevision = 0, preparationHandoff, onPreparationConsumed, onActivate, onSelectProject, onContinueKnowledgeSave, onReviewKnowledgeIngest, onReviewKnowledgeIntake, embedded = false, workflow, active = true, openThreadRequest, onThreadRequestConsumed, onThreadChange, draftHandoff, onDraftHandoffConsumed }: {
  bootstrap: BootstrapState | null;
  embedded?: boolean;
  workflow?: ConversationWorkflow;
  active?: boolean;
  openThreadRequest?: { requestId: string; threadId: string; cwd: string } | null;
  onThreadRequestConsumed?: () => void;
  onThreadChange?: (threadId: string) => void;
  draftHandoff?: { requestId: string; cwd: string; text: string; attachments: NonNullable<ConversationTurnInput["attachments"]> } | null;
  onDraftHandoffConsumed?: () => void;
  workspaceDirectories?: WorkspaceDirectory[];
  selectedProjectId: string;
  initialSourcePath?: string;
  skillConfigurationRevision?: number;
  preparationHandoff?: KnowledgePreparationHandoff | null;
  onPreparationConsumed?: (requestId: string) => void;
  onActivate?: () => void;
  onSelectProject?: (projectId: string) => void;
  onContinueKnowledgeSave?: (value: import("../KnowledgeSavePanel.js").KnowledgeSaveHandoff) => void;
  onReviewKnowledgeIngest?: (value: import("../KnowledgeIngestPanel.js").KnowledgeIngestHandoff) => void;
  onReviewKnowledgeIntake?: (value: import("../KnowledgeIntakePanel.js").KnowledgeIntakeHandoff) => void;
}) {
  const projects = bootstrap?.projects ?? [];
  const [savedKnowledgeDraft, setSavedKnowledgeDraft] = useState<(import("../KnowledgeSavePanel.js").KnowledgeSaveHandoff & { threadId: string }) | null>(null);
  const [cwd, setCwd] = useState(() => (embedded ? bootstrap?.projects.find((project) => project.id === selectedProjectId && project.status !== "missing")?.path : "") || bootstrap?.settings.projectRoot || "");
  const [linkedProjectId, setLinkedProjectId] = useState<string | null>(null);
  const project = projects.find((entry) => entry.id === linkedProjectId && entry.status !== "missing")
    ?? projects.find((entry) => entry.path === cwd && entry.status !== "missing");
  const [threads, setThreads] = useState<CodexThread[]>([]);
  const [threadsLoading, setThreadsLoading] = useState(false);
  const [threadsError, setThreadsError] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [searchTerm, setSearchTerm] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const queryIdentity = useRef("");
  queryIdentity.current = `${searchTerm}:${showArchived}`;
  const [recentThreads, setRecentThreads] = useState<CodexThread[]>([]);
  const [recentCursor, setRecentCursor] = useState<string | null>(null);
  const [scanMode, setScanMode] = useState(false);
  const [scanBusy, setScanBusy] = useState(false);
  const [directoryPages, setDirectoryPages] = useState<Record<string, DirectoryPage>>({});
  const [openDirectories, setOpenDirectories] = useState<Record<string, boolean>>({});
  const [pinnedThreads, setPinnedThreads] = useState<Record<string, { cwd: string; title: string }>>({});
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
  const preparation = threadLink?.threadId === threadId ? threadLink.preparation : undefined;
  const saveProject = preparation ? projects.find((entry) => entry.id === selectedProjectId && entry.status !== "missing") : project;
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
  const [draft, setDraft] = useState("");
  const [controlsByThread, setControlsByThread] = useState<Record<string, ConversationControls>>({});
  const [attachments, setAttachments] = useState<NonNullable<ConversationTurnInput["attachments"]>>([]);
  const [runtime, setRuntime] = useState(() => emptyRuntime());
  const [manageOpen, setManageOpen] = useState(false);
  const [inputAction, setInputAction] = useState<"steer" | "queue" | "switch">("steer");
  const [queuedMessage, setQueuedMessage] = useState<ConversationTurnInput | null>(null);
  const [lastExecution, setLastExecution] = useState<NonNullable<import("@core/conversation-types.js").ConversationTurnResult["execution"]> | null>(null);
  const [clientStateLoaded, setClientStateLoaded] = useState(false);
  const draftCache = useRef<Record<string, { draft: string; controls?: ConversationControls; attachments?: NonNullable<ConversationTurnInput["attachments"]> }>>({});
  const draftKey = threadId || `new:${workflow ? workflow.kind + ":" + workflow.tool + ":" : ""}${cwd}`;
  const [draftOwner, setDraftOwner] = useState(draftKey);
  const currentDraftKey = useRef(draftKey);
  currentDraftKey.current = draftKey;
  const controls = controlsByThread[draftKey] ?? EMPTY_CONTROLS;
  const [directoryMenuOpen, setDirectoryMenuOpen] = useState(false);
  const [visualInput, setVisualInput] = useState<"sketch" | "snapshot" | null>(null);
  const [manageAction, setManageAction] = useState("rename");
  const [manageTarget, setManageTarget] = useState<{ id: string; cwd: string } | null>(null);
  const [skillMenuOpen, setSkillMenuOpen] = useState(false);
  const [slashStart, setSlashStart] = useState<number | null>(null);
  const [skillFocus, setSkillFocus] = useState(0);
  const [selectedSource, setSelectedSource] = useState(initialSourcePath);
  const [projectContents, setProjectContents] = useState<ProjectContentItem[]>([]);
  const [savingItem, setSavingItem] = useState("");
  const [savingItemData, setSavingItemData] = useState<TimelineItem | null>(null);
  const [saveTitle, setSaveTitle] = useState("");
  const [saveBusy, setSaveBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [skills, setSkills] = useState<NativeSkill[]>([]);
  const [selectedSkills, setSelectedSkills] = useState<Array<{ name: string; path: string }>>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [subtaskView, setSubtaskView] = useState<{ parentId: string; childId: string } | null>(null);
  useEffect(() => { setSubtaskView(null); }, [threadId]);
  const [selectedArtifact, setSelectedArtifact] = useState("");
  const [taskDetailFocus, setTaskDetailFocus] = useState({ key: "", request: 0 });
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const sendLock = useRef(false);
  const sentWorkflowByThread = useRef<Record<string, string>>({});
  const pendingSaves = useRef<Record<string, string>>({});
  const saveLock = useRef(false);
  const readSeq = useRef(0);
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

  useEffect(() => {
    let active = true;
    void conversationApi.clientState().then((state) => {
      if (!active) return;
      draftCache.current = state;
      setControlsByThread(Object.fromEntries(Object.entries(state).filter(([, value]) => value.controls).map(([id, value]) => [id, value.controls!])));
      const initial = state[currentDraftKey.current];
      if (initial) { setDraft((current) => current || initial.draft); setAttachments(initial.attachments ?? []); }
      setClientStateLoaded(true);
    }).catch((cause) => { if (active) setError(`草稿恢复失败：${conversationError(cause)}`); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!clientStateLoaded || draftOwner !== draftKey) return;
    const value = { draft, controls, attachments };
    draftCache.current[draftKey] = value;
    const timer = setTimeout(() => { void conversationApi.saveClientState(draftKey, value).catch((cause) => setError(`草稿未保存：${conversationError(cause)}`)); }, 400);
    return () => clearTimeout(timer);
  }, [draftKey, draftOwner, draft, controls, attachments, clientStateLoaded]);
  useEffect(() => {
    if (!clientStateLoaded || draftOwner === draftKey) return;
    const previous = draftCache.current[draftOwner];
    if (previous) void conversationApi.saveClientState(draftOwner, previous).catch((cause) => setError(`草稿未保存：${conversationError(cause)}`));
    setDraft(draftCache.current[draftKey]?.draft ?? "");
    setAttachments(draftCache.current[draftKey]?.attachments ?? []);
    setSelectedSkills([]);
    setSelectedSource("");
    setDraftOwner(draftKey);
  }, [draftKey, draftOwner, clientStateLoaded]);
  useEffect(() => {
    setRuntime(emptyRuntime(threadId)); setLastExecution(null); setQueuedMessage(null); setVisualInput(null);
    let active = true;
    if (threadId) void conversationApi.queued(threadId).then((result) => { if (active) setQueuedMessage(result.queued?.input ?? null); }).catch((cause) => { if (active) setError(`待发送消息读取失败：${conversationError(cause)}`); });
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
    const targetKey = `new:${workflow ? workflow.kind + ":" + workflow.tool + ":" : ""}${draftHandoff.cwd}`;
    setDraftOwner(targetKey);
    setDraft(draftHandoff.text);
    setAttachments(draftHandoff.attachments);
    onDraftHandoffConsumed?.();
  }, [draftHandoff, clientStateLoaded]);
  useEffect(() => {
    if (!openThreadRequest || handledOpenRequests.current.has(openThreadRequest.requestId)) return;
    handledOpenRequests.current.add(openThreadRequest.requestId);
    applyCwd(openThreadRequest.cwd);
    void chooseThread(openThreadRequest.threadId);
    onThreadRequestConsumed?.();
  }, [openThreadRequest]);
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
    if (!project) { setProjectContents([]); setSelectedSource(""); return; }
    setSelectedSource(initialSourcePath.startsWith(`${project.path}/`) ? initialSourcePath : "");
    let active = true;
    void projectContentApi.list(project.id).then((result) => {
      if (active) setProjectContents(result.filter((item) => item.status === "confirmed"));
    }).catch((cause: unknown) => { if (active) setError(`内容库加载失败：${cause instanceof Error ? cause.message : String(cause)}`); });
    return () => { active = false; };
  }, [project?.id, initialSourcePath]);

  useEffect(() => {
    let active = true;
    setPreferencesLoaded(false);
    void conversationApi.preferences().then((value) => {
      if (!active) return;
      setPinnedThreads(Object.fromEntries(value.pinnedThreads.map(({ id, title, cwd }) => [id, { title, cwd }])));
      setOpenDirectories(Object.fromEntries(value.collapsedCwds.map((directory) => [directory, false])));
      setPreferencesError("");
      setPreferencesLoaded(true);
    }).catch((cause: unknown) => { if (active) setPreferencesError(`侧栏偏好读取失败：${conversationError(cause)}`); });
    return () => { active = false; };
  }, [preferencesReload]);

  useEffect(() => {
    if (!preferencesLoaded) return;
    const value: ConversationPreferences = {
      pinnedThreads: Object.entries(pinnedThreads).map(([id, item]) => ({ id, title: item.title.slice(0, 160), cwd: item.cwd })),
      collapsedCwds: Object.entries(openDirectories).filter(([, open]) => !open).map(([directory]) => directory)
    };
    preferencesQueue.current = preferencesQueue.current.catch(() => undefined).then(() => conversationApi.savePreferences(value))
      .then(() => setPreferencesError(""))
      .catch((cause: unknown) => setPreferencesError(`侧栏偏好保存失败：${conversationError(cause)}`));
  }, [preferencesLoaded, pinnedThreads, openDirectories, preferencesSaveRetry]);

  useEffect(() => {
    let active = true;
    setThreadsLoading(true);
    setScanMode(false);
    void conversationApi.list(undefined, undefined, false, { searchTerm, archived: showArchived }).then((result) => {
      if (active) { setRecentThreads(result.threads); setRecentCursor(result.nextCursor); setThreadsError(""); }
    }).catch((cause: unknown) => { if (active) setThreadsError(conversationError(cause)); })
      .finally(() => { if (active) setThreadsLoading(false); });
    return () => { active = false; };
  }, [reloadKey, searchTerm, showArchived]);

  function applyCwd(next: string) {
    if (!isAbsoluteDirectory(next)) { setError("工作目录请输入绝对路径。"); return; }
    const unavailable = workspaceDirectories.find((entry) => entry.cwd === next && entry.status !== "available");
    if (unavailable) { setError(unavailable.error || "目录不可用，请检查文件夹位置。"); return; }
    setVisualInput(null);
    setDirectoryMenuOpen(false);
    const matchingProject = projects.find((entry) => entry.path === next && entry.status !== "missing");
    if (matchingProject && matchingProject.id !== selectedProjectId) onSelectProject?.(matchingProject.id);
    if (next === cwd) return;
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
    setSavingItem("");
    setSavingItemData(null);
    setSkillsRequested(false);
    setSelectedSkills([]);
    setSkillSelectionNotice("");
    setSkills([]);
    setSkillsError("");
    setSkillReadErrors([]);
    setSkillMenuOpen(false);
    setSlashStart(null);
  }

  function updateDraft(value: string) {
    setDraft(value);
    if (preparation) return;
    const match = /(?:^|\s)\/([^\s/]*)$/.exec(value);
    if (!match) { setSkillMenuOpen(false); setSlashStart(null); return; }
    setSlashStart(value.length - match[1].length - 1);
    setSkillFocus(0);
    setSkillMenuOpen(true);
    setSkillsRequested(true);
  }

  function chooseSkill(selected: NativeSkill) {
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
    void conversationApi.skills(cwd, skillReloadKey > 0 || skillConfigurationRevision > 0).then((available) => {
      if (seq !== listSeq.current) return;
      setSkills(available.skills);
      setSkillReadErrors(available.errors);
      setSelectedSkills((current) => current.filter((selected) => available.skills.some((skill) => skill.name === selected.name && skill.path === selected.path && skill.enabled !== false)));
      setLoadedSkillRevision(skillConfigurationRevision);
    }).catch((cause: unknown) => {
      if (seq === listSeq.current) setSkillsError(conversationError(cause));
    }).finally(() => { if (seq === listSeq.current) setSkillsLoading(false); });
    return () => { ++listSeq.current; };
  }, [cwd, skillReloadKey, skillsRequested, skillConfigurationRevision]);

  async function refresh(id = threadId, replace = false): Promise<boolean> {
    if (!id) return false;
    const seq = ++readSeq.current;
    readAbort.current?.abort();
    const controller = new AbortController();
    readAbort.current = controller;
    setThreadLoading(true);
    setThreadError("");
    try {
      const result = await conversationApi.readPage(id, { signal: controller.signal });
      if (seq !== readSeq.current) return false;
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
        ? current : retainLiveChecks(current, result.eventEpoch, result.eventCursor));
      setLinkedProjectId(result.link?.projectId ?? null);
      setThreadLink(result.link ?? null);
      setThreads((current) => {
        const previous = current.find((entry) => entry.id === id);
        return [mergeThreadMetadata(previous, result.thread),
        ...current.filter((entry) => entry.id !== id)];
      });
      session.dispatch({ type: "read", threadId: id, turns: result.turns });
      if (result.turns.at(-1) && turnIsTerminal(result.turns.at(-1)!)) setRuntime((state) => state.turnId === result.turns.at(-1)!.id ? { ...state, busy: false } : state);
      if (typeof result.thread.model === "string" && typeof result.thread.reasoningEffort === "string") setControlsByThread((current) => current[id] ? current : { ...current, [id]: { model: result.thread.model as string, effort: result.thread.reasoningEffort as string } });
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
    if (!threadId || !olderCursor || olderLoading) return;
    const id = threadId;
    const cursor = olderCursor;
    const epoch = threadEpoch.current;
    const controller = new AbortController();
    olderAbort.current = controller;
    setOlderLoading(true);
    setOlderError("");
    try {
      const result = await conversationApi.readPage(id, { cursor, signal: controller.signal });
      if (epoch !== threadEpoch.current) return;
      setTurns((current) => {
        const known = new Set(current.map((turn) => turn.id));
        return [...result.turns.filter((turn) => !known.has(turn.id)), ...current];
      });
      setOlderCursor(result.nextCursor);
    } catch (cause) {
      if (epoch === threadEpoch.current && !controller.signal.aborted) setOlderError(conversationError(cause));
    } finally {
      if (epoch === threadEpoch.current) setOlderLoading(false);
    }
  }

  useEffect(() => {
    if (!threadId) return;
    let disposed = false;
    let close: () => void = () => undefined;
    const onEvent = (event: ConversationEvent) => {
      const params = event.params;
      if (disposed || (typeof params.threadId === "string" && params.threadId !== threadId)) return;
      setRuntime((state) => runtimeEvent(state, event));
      if (event.method === "conversation/queueStarted") { setQueuedMessage(null); if (params.execution) setLastExecution(params.execution as { model: string; effort: string }); void refresh(threadId); }
      if (event.method === "conversation/queueFailed") { setQueuedMessage(params.input as ConversationTurnInput); setError(`待发送消息未执行：${String(params.message)}`); }
      const incomingEpoch = event.epoch ?? event.eventId?.split(":")[0] ?? "";
      if (eventEpochRef.current && incomingEpoch && incomingEpoch !== eventEpochRef.current) void refresh(threadId);
      if (incomingEpoch) eventEpochRef.current = incomingEpoch;
      if (event.method === "conversation/eventsGap" || event.method === "history/gap") { void refresh(threadId); return; }
      const metadata = params.thread as CodexThread | undefined;
      if (metadata?.id === threadId && (typeof metadata.name === "string" || typeof metadata.preview === "string")) {
        setThreads((current) => [mergeThreadMetadata(current.find((thread) => thread.id === threadId), metadata), ...current.filter((thread) => thread.id !== threadId)]);
      }
      if (event.method === "serverRequest/resolved") {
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
      }
    };
    void (async () => {
      if (!freshThreadIds.current.has(threadId)) await refresh(threadId, true);
      if (disposed) return;
      close = conversationApi.events(threadId, onEvent, () => { if (!disposed) session.dispatch({ type: "disconnected", threadId }); }, eventAfterRef.current || undefined);
    })();
    return () => { disposed = true; close(); ++readSeq.current; readAbort.current?.abort(); olderAbort.current?.abort(); setApprovals([]); };
  }, [threadId]);

  async function chooseThread(id: string) {
    setVisualInput(null);
    if (id !== threadId) {
      if (clientStateLoaded && draftOwner === draftKey) {
        const value = { draft, controls, attachments };
        draftCache.current[draftOwner] = value;
        void conversationApi.saveClientState(draftOwner, value).catch((cause) => setError(`草稿未保存：${conversationError(cause)}`));
      }
      setDraft(draftCache.current[id]?.draft ?? ""); setAttachments(draftCache.current[id]?.attachments ?? []);
      if (id) setDraftOwner(id);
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
      setThreadLoading(true);
      setThreadError("");
      setOlderCursor(null);
      setOlderLoading(false);
      setOlderError("");
      setSelectedArtifact("");
      setSavingItem("");
      setSavingItemData(null);
    }
    setThreadId(id);
    session.dispatch({ type: "select", threadId: id });
    if (id !== threadId) setLinkedProjectId(null);
    if (id === threadId && !freshThreadIds.current.has(id)) void refresh(id);
    onActivate?.();
    setApprovals([]);
    setLiveTimeline(emptyLiveTimeline());
  }

  function workflowInput(text: string) {
    if (!workflow || preparation) return { text, attachments };
    if (threadId && sentWorkflowByThread.current[threadId] === JSON.stringify(workflow)) return { text, attachments };
    const context = conversationWorkflowContext(workflow, Boolean(threadId));
    return { text: `${text}\n\n本轮内容要求与参考：\n${context.text}`, attachments: [...attachments, ...context.referenceFiles.filter((file) => !attachments.some((entry) => entry.path === file.path))] };
  }

  async function send(override?: ConversationTurnInput) {
    const draftSnapshot = draft;
    const text = override?.text ?? (draft.trim() || selectedSkills.map((skill) => `$${skill.name}`).join(" ") || (attachments.length ? "请查看所附文件。" : ""));
    if (!text || sendLock.current || working || running || session.ref.current.activeTurn?.threadId === threadId) return;
    if (selectedSkills.length && (skillsPending || skillsError || selectedSkills.some((selected) => !skills.some((skill) => skill.name === selected.name && skill.path === selected.path && skill.enabled !== false)))) {
      setError("所选技能未在本次清单中可用，请刷新后重新选择。"); return;
    }
    if (!isAbsoluteDirectory(cwd)) { setError("工作目录请输入绝对路径。"); return; }
    const unavailable = workspaceDirectories.find((entry) => entry.cwd === cwd && entry.status !== "available");
    if (unavailable) { setError(unavailable.error || "目录不可用，请检查文件夹位置。"); return; }
    sendLock.current = true;
    setWorking(true);
    setError("");
    const epoch = threadEpoch.current;
    let pending: PendingTurn | undefined;
    try {
      let id = threadId;
      if (!id) {
        const associatedProject = projects.find((entry) => entry.path === cwd && entry.status !== "missing");
        const result = await conversationApi.start({ cwd, ...(associatedProject ? { projectId: associatedProject.id } : {}) });
        if (epoch !== threadEpoch.current) return;
        setLinkedProjectId(associatedProject?.id ?? null);
        id = result.thread.id;
        setControlsByThread((current) => ({ ...current, [id]: { ...controls } }));
        freshThreadIds.current.add(id);
        setDraftOwner(id);
        setThreadId(id);
        setThreads((current) => [result.thread, ...current]);
      }
      pending = { threadId: id, text };
      session.dispatch({ type: "begin", pending });
      const sourceHint = selectedSource && !preparation ? `\n\n参考本地文件：${selectedSource}。请按需要读取，不修改原文。` : "";
      const started = await conversationApi.send(id, {
        ...controls,
        ...workflowInput(text + sourceHint),
        skillPaths: selectedSkills.map(({ name, path }) => ({ name, path })),
        ...override
      });
      if (epoch !== threadEpoch.current) return;
      session.dispatch({ type: "started", threadId: id, pending, turnId: started.turnId });
      if (workflow) sentWorkflowByThread.current[id] = JSON.stringify(workflow);
      if (!threadId) {
        const value = { draft: "", controls, attachments: [] };
        draftCache.current[draftKey] = value;
        void conversationApi.saveClientState(draftKey, value).catch((cause) => setError(`草稿未保存：${conversationError(cause)}`));
      }
      if (!session.ref.current.activeTurn) freshThreadIds.current.delete(id);
      if (started.execution) setLastExecution(started.execution);
      setDraft((current) => current === draftSnapshot ? "" : current);
      setAttachments([]);
      setSkillSelectionNotice("");
      setSelectedSource("");
    } catch (cause) {
      if (epoch !== threadEpoch.current) return;
      setError(conversationError(cause));
      if (pending) session.dispatch({ type: "sendFailed", threadId: pending.threadId, pending });
    } finally {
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
    if (!running && session.ref.current.activeTurn?.threadId !== threadId) { await send(); return; }
    const id = threadId;
    const turnId = session.ref.current.activeTurn?.turnId || runtime.turnId || lastTurn?.id;
    const text = draft.trim() || selectedSkills.map((skill) => `$${skill.name}`).join(" ") || (attachments.length ? "请查看所附文件。" : "");
    if (!id || !turnId || !text || working || sendLock.current || stopPending) return;
    if (selectedSkills.length && (skillsPending || skillsError || selectedSkills.some((selected) => !skills.some((skill) => skill.name === selected.name && skill.path === selected.path && skill.enabled !== false)))) {
      setError("所选技能未在本次清单中可用，请刷新后重新选择。"); return;
    }
    const snapshot = draft, epoch = threadEpoch.current;
    const input: ConversationTurnInput = { ...controls, ...workflowInput(text + (selectedSource && !preparation ? `\n\n参考本地文件：${selectedSource}` : "")), skillPaths: selectedSkills };
    setWorking(true); setError("");
    try {
      if (inputAction === "steer") await conversationApi.steer(id, { expectedTurnId: turnId, text: input.text, skillPaths: input.skillPaths, attachments: input.attachments });
      else {
        await conversationApi.queue(id, turnId, input);
        if (epoch === threadEpoch.current) setQueuedMessage(input);
        if (inputAction === "switch") {
          try { await conversationApi.interrupt(id, turnId); }
          catch (cause) { await conversationApi.cancelQueue(id); throw cause; }
        }
      }
      if (epoch !== threadEpoch.current) return;
      setDraft((current) => current === snapshot ? "" : current); setAttachments([]);
      if (workflow) sentWorkflowByThread.current[id] = JSON.stringify(workflow);
      setNotice(inputAction === "steer" ? "要求已追加到当前回合。" : "消息已排队，原生前轮结束后执行。");
    } catch (cause) { if (epoch === threadEpoch.current) setError(conversationError(cause)); }
    finally { setWorking(false); }
  }
  async function chooseAttachments(kind: "files" | "folders" = "files") {
    const epoch = threadEpoch.current;
    try {
      const bridge = getNativeBridge();
      if (!bridge?.selectConversationFiles) throw new Error("当前入口没有本机文件选择能力，可在消息中明确引用文件路径。");
      const files = await bridge.selectConversationFiles(kind);
      if (epoch !== threadEpoch.current) return;
      setAttachments((old) => [...old, ...files.filter((file) => !old.some((entry) => entry.path === file)).map((file) => ({ path: file, name: file.split(/[\\/]/).at(-1) || file, type: kind === "files" && /\.(png|jpe?g|webp|gif)$/i.test(file) ? "localImage" as const : "mention" as const }))]);
    } catch (cause) { setError(conversationError(cause)); }
  }
  async function attachVisual(dataUrl: string, kind: "sketch" | "snapshot", isActive: () => boolean) {
    const epoch = threadEpoch.current;
    if (preparation) throw new Error("只读准备会话保持原资料入口。");
    const bridge = getNativeBridge(); if (!bridge?.saveConversationImage) throw new Error("当前入口无法保存草图或快照，请使用桌面版。");
    const file = await bridge.saveConversationImage(dataUrl, kind);
    if (!file) return false;
    if (epoch !== threadEpoch.current || !isActive()) { setNotice("图片已保存，操作已取消或会话已切换，未自动附加。可在对应会话中选择该图片。"); return false; }
    setAttachments((old) => [...old, { path: file, name: file.split(/[\\/]/).at(-1) || file, type: "localImage" }]);
    return true;
  }
  async function compactContext() {
    if (!threadId || running || working) return;
    const id = threadId, epoch = threadEpoch.current;
    setRuntime((state) => ({ ...state, compaction: "requested", busy: true }));
    try { await conversationApi.compact(id); }
    catch (cause) { if (epoch === threadEpoch.current) { setRuntime((state) => ({ ...state, compaction: "failed", busy: false })); setError(conversationError(cause)); } }
  }

  async function loadMore() {
    if (!recentCursor) return;
    try {
      const result = await conversationApi.list(undefined, recentCursor, scanMode, { searchTerm, archived: showArchived });
      setRecentThreads((current) => [...current, ...result.threads.filter((entry) => !current.some((old) => old.id === entry.id))]);
      setRecentCursor(result.nextCursor);
    } catch (cause) { setError(conversationError(cause)); }
  }

  async function scanOlderThreads() {
    if (scanBusy) return;
    setScanBusy(true);
    try {
      const result = await conversationApi.list(undefined, undefined, true, { searchTerm, archived: showArchived });
      setRecentThreads(result.threads);
      setRecentCursor(result.nextCursor);
      setScanMode(true);
      setThreadsError("");
    } catch (cause) { setThreadsError(conversationError(cause)); }
    finally { setScanBusy(false); }
  }

  async function loadDirectory(directory: string, cursor?: string) {
    const query = queryIdentity.current;
    setDirectoryPages((current) => ({ ...current, [directory]: { ...(current[directory] ?? emptyDirectoryPage()), loading: true, error: "" } }));
    try {
      const result = await conversationApi.list(directory, cursor, false, { searchTerm, archived: showArchived });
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
    if (cwd !== directory) applyCwd(directory);
    void chooseThread(id);
  }

  async function saveResult(item: Item, turnId: string, knowledgePreview = false) {
    if (saveBusy || saveLock.current) return;
    if (preparation?.intake) { setError("请先审阅资料分流报告，再明确保存报告中的草稿。"); return; }
    if (!saveProject) { setError("请先在图言选择一个项目，才能保存文字。"); return; }
    const text = timelineItemText(item).trim();
    if (!text || !saveTitle.trim()) { setError("请填写成品标题。"); return; }
    const saveEpoch = threadEpoch.current;
    saveLock.current = true; setSaveBusy(true);
    try {
      const sourceKey = `${saveProject.id}:${threadId}:${turnId}:${item.id ?? ""}`;
      if (!pendingSaves.current[sourceKey]) {
        const saved = await projectContentApi.save(saveProject.id, {
          title: saveTitle.trim(), text,
          source: { threadId, turnId, ...(item.id ? { itemId: item.id } : {}) }
        });
        pendingSaves.current[sourceKey] = saved.id;
      }
      const confirmed = preparation || knowledgePreview
        ? (await projectContentApi.get(saveProject.id, pendingSaves.current[sourceKey]!)).item
        : await projectContentApi.confirm(saveProject.id, pendingSaves.current[sourceKey]!);
      delete pendingSaves.current[sourceKey];
      if (saveEpoch !== threadEpoch.current) return;
      if (knowledgePreview) onContinueKnowledgeSave?.({ requestId: crypto.randomUUID(), projectId: saveProject.id, contentId: confirmed.id, createdAt: Date.now() });
      setProjectContents((current) => [confirmed, ...current]);
      setSavingItem("");
      setSavingItemData(null);
      setSaveTitle("");
      setNotice(preparation || knowledgePreview ? "草稿已准备，知识库写入仍需预览并确认。" : "已保存到成品库");
      setSavedKnowledgeDraft(preparation ? { requestId: crypto.randomUUID(), projectId: saveProject.id, contentId: confirmed.id, createdAt: Date.now(), threadId } : null);
    } catch (cause) { setError(conversationError(cause)); }
    finally { saveLock.current = false; setSaveBusy(false); }
  }

  const items = sessionMessages(threadId, turns, liveTimeline, activeTurn, Number(eventAfterRef.current.split(":").at(-1) ?? -1));
  const taskTurnId = currentTaskTurnId(activeTurn, lastTurn?.id ?? "");
  taskTurnRef.current = taskTurnId;
  const previewPaths = [...new Set(items.flatMap(({ item }) => artifactPaths(item)))];
  const preparationDraft = preparation ? items.filter(({ item }) => item.type === "agentMessage").map(({ item }) => timelineItemText(item)).filter(Boolean).at(-1) : undefined;
  const existingPaths = projectContents.map((item) => item.path);
  const canPreview = (path: string) => [cwd, project?.path].some((root) => root && path.startsWith(`${root.replace(/\/$/, "")}/`));
  const allKnownThreads = sessionThreads([...threads, ...recentThreads, ...Object.values(directoryPages).flatMap((page) => page.threads)], threadId, items);
  const directories = [...new Set([
    ...recentThreads.map((entry) => entry.cwd).filter((value): value is string => typeof value === "string" && isAbsoluteDirectory(value)),
    ...projects.filter((entry) => entry.status !== "missing").map((entry) => entry.path),
    ...workspaceDirectories.map((entry) => entry.cwd),
    ...Object.values(pinnedThreads).map((entry) => entry.cwd),
    ...(isAbsoluteDirectory(cwd) ? [cwd] : [])
  ])];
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
  const skillGroups = groupSkills(skills.filter((skill) => skill.path), skillQuery);
  const skillChoices = skillGroups.flatMap((group) => group.sources);
  const selectableSkillChoices = skillChoices.filter((skill) => skill.enabled !== false);
  const skillSource = (skill: NativeSkill) => `${skill.scope ? ({ user: "用户", repo: "项目", system: "系统", admin: "管理员" })[skill.scope] : "来源未知"}${skill.pluginId ? ` · ${skill.pluginId}` : ""}`;
  const rowActions = (id: string, directory: string) => <details className="conversation__thread-actions"><summary aria-label="会话操作">⋯</summary><div>{[{ id: "rename", label: "重命名" }, { id: "fork", label: "创建分支" }, { id: showArchived ? "restore" : "archive", label: showArchived ? "恢复" : "归档" }].map((action) => <button key={action.id} onClick={(event) => { event.currentTarget.closest("details")?.removeAttribute("open"); setManageTarget({ id, cwd: directory }); setManageAction(action.id); setManageOpen(true); }}>{action.label}</button>)}</div></details>;
  const nav = <aside className="conversation__nav" aria-label="项目与会话">
    <form className="conversation__search" onSubmit={(event) => { event.preventDefault(); setDirectoryPages({}); setSearchTerm(searchInput.trim()); }}><input aria-label="搜索会话" placeholder="搜索会话…" value={searchInput} onChange={(event) => setSearchInput(event.target.value)} /><button type="submit" aria-label="搜索">⌕</button></form>
    <button className="conversation__archive-toggle" onClick={() => { setDirectoryPages({}); setShowArchived((value) => !value); }}>{showArchived ? "返回当前会话" : "查看归档记录"}</button>
    {preferencesError && <p className="conversation__load-state conversation__load-state--error" role="alert">{preferencesError}<button onClick={() => preferencesLoaded ? setPreferencesSaveRetry((value) => value + 1) : setPreferencesReload((value) => value + 1)}>重试</button></p>}
    <div className="conversation__nav-heading"><span>置顶会话</span><button title="新建会话" aria-label="新建会话" onClick={() => { ++readSeq.current; ++threadEpoch.current; eventEpochRef.current = ""; eventAfterRef.current = ""; readAbort.current?.abort(); olderAbort.current?.abort(); setThreadId(""); session.dispatch({ type: "select", threadId: "" }); setTurns([]); setLiveTimeline(emptyLiveTimeline()); setThreadLoading(false); setThreadError(""); setOlderCursor(null); setOlderError(""); setSavingItem(""); setSavingItemData(null); onActivate?.(); }}>＋</button></div>
    {Object.entries(pinnedThreads).map(([id, pinned]) => {
      const entry = allKnownThreads.find((thread) => thread.id === id) ?? { id, preview: pinned.title };
      const displayTitle = threadTitle(entry);
      return <div className="conversation__nav-thread" key={id}>
        <button className={`conversation__nav-thread-main${threadId === id ? " is-active" : ""}`} title={originalThreadTitle(entry)} onClick={() => selectDirectoryThread(pinned.cwd, id)}>{displayTitle}</button>
        <button className="conversation__pin is-pinned" disabled={!preferencesLoaded} aria-label={`取消置顶${displayTitle}`} title="取消置顶" onClick={() => setPinnedThreads((current) => { const next = { ...current }; delete next[id]; return next; })}>◆</button>
        {rowActions(id, pinned.cwd)}
      </div>;
    })}
    <div className="conversation__nav-heading"><span>项目</span></div>
    {threadsLoading && <p className="conversation__load-state" role="status">正在读取最近会话…</p>}
    {threadsError && <p className="conversation__load-state conversation__load-state--error" role="alert">会话读取失败：{threadsError}<button onClick={() => setReloadKey((value) => value + 1)}>重试</button></p>}
    {directories.map((directory) => {
      const unavailable = workspaceDirectories.find((entry) => entry.cwd === directory && entry.status !== "available");
      const page = directoryPages[directory];
      const baseThreads = page?.threads ?? recentThreads.filter((entry) => entry.cwd === directory);
      const visible = [
        ...(!searchTerm && !showArchived ? threads.filter((entry) => entry.cwd === directory) : []),
        ...baseThreads.filter((entry) => searchTerm || showArchived || !threads.some((newer) => newer.id === entry.id))
      ];
      return <div className="conversation__nav-project" key={directory}>
        <button className={`conversation__nav-project-toggle${cwd === directory ? " is-current" : ""}`} disabled={!preferencesLoaded || Boolean(unavailable)} title={directory} aria-expanded={openDirectories[directory] !== false} onClick={() => { applyCwd(directory); toggleDirectory(directory); }}><span className="conversation__chevron">{openDirectories[directory] !== false ? "⌄" : "›"}</span><span className="conversation__project-name">{directoryLabel(directory)}{unavailable ? " · 目录不可用" : ""}</span></button>
        {unavailable && <p className="conversation__load-state conversation__load-state--error">{unavailable.error || "目录不可用，请检查文件夹位置"}</p>}
        {!unavailable && openDirectories[directory] !== false && <div className="conversation__nav-project-threads">
          {visible.map((entry) => {
            const title = threadTitle(entry);
            return <div className="conversation__nav-thread" key={entry.id}>
              <button className={`conversation__nav-thread-main${threadId === entry.id ? " is-active" : ""}`} title={originalThreadTitle(entry)} onClick={() => selectDirectoryThread(directory, entry.id)}>{title}</button>
              <button className={`conversation__pin${pinnedThreads[entry.id] ? " is-pinned" : ""}`} disabled={!preferencesLoaded} aria-label={`${pinnedThreads[entry.id] ? "取消置顶" : "置顶"}${title}`} title={pinnedThreads[entry.id] ? "取消置顶" : "置顶"} onClick={() => setPinnedThreads((current) => {
                const next = { ...current };
                if (next[entry.id]) delete next[entry.id]; else next[entry.id] = { cwd: directory, title: originalThreadTitle(entry) };
                return next;
              })}>◇</button>
              {rowActions(entry.id, directory)}
            </div>;
          })}
          {page?.loading && <p className="conversation__load-state" role="status">正在读取…</p>}
          {page?.error && <p className="conversation__load-state conversation__load-state--error" role="alert">{page.error}<button onClick={() => void loadDirectory(directory)}>重试</button></p>}
          {!page?.loading && !page?.error && visible.length === 0 && <p className="conversation__load-state">此目录暂无已加载会话。</p>}
          {!page && <button className="conversation__more" onClick={() => void loadDirectory(directory)}>加载此目录会话</button>}
          {page?.nextCursor && <button className="conversation__more" onClick={() => void loadDirectory(directory, page.nextCursor!)}>加载更多</button>}
        </div>}
      </div>;
    })}
    {recentCursor && <button className="conversation__more" onClick={() => void loadMore()}>加载更多最近会话</button>}
    <button className="conversation__scan" disabled={scanBusy} onClick={() => void scanOlderThreads()}>{scanBusy ? "正在补齐旧会话…" : "补齐旧会话（较慢）"}</button>
  </aside>;

  const headerThread = allKnownThreads.find((entry) => entry.id === threadId) ?? { id: threadId };
  const rightPanelOpen = previewOpen || subtaskView?.parentId === threadId;
  const showArtifact = (path: string) => { setManageOpen(false); setSubtaskView(null); setSelectedArtifact(path); setPreviewOpen(true); };
  return <div className={`conversation${embedded ? " conversation--embedded" : ""}`} aria-hidden={!active}>
    {!embedded && nav}
    <section className={`conversation__main${rightPanelOpen ? " conversation__main--preview" : ""}`}>
<header className="conversation__header"><div className="conversation__header-title"><strong title={threadId ? originalThreadTitle(headerThread) : undefined}>{threadId ? threadTitle(headerThread) : "开始创作"}</strong></div><button className="conversation__preview-toggle" onClick={() => { setManageOpen(false); setSubtaskView(null); setPreviewOpen(!rightPanelOpen); }} aria-pressed={rightPanelOpen} aria-label={rightPanelOpen ? "收起预览" : "打开预览"} title={rightPanelOpen ? "收起预览" : "打开预览"}><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></svg></button><details className="conversation__thread-actions"><summary aria-label="当前会话的更多操作">⋯</summary><div>{[{id:"rename",label:"重命名"},{id:"fork",label:"创建分支"},{id:"archive",label:"归档"},{id:"goal-set",label:"持续目标"},{id:"review",label:"代码审查"}].map((action)=><button key={action.id} disabled={!threadId} onClick={(event)=>{event.currentTarget.closest("details")?.removeAttribute("open");setManageTarget(null);setManageAction(action.id);setManageOpen(true);}}>{action.label}</button>)}</div></details></header>
      {(error || session.state.failure) && <div className="conversation__error" role="alert">{error || session.state.failure}<button onClick={() => { setError(""); session.dispatch({ type: "dismissFailure", threadId }); }}>关闭</button></div>}
      {notice && <div className="conversation__notice" role="status">{notice}<button onClick={() => setNotice("")}>关闭</button></div>}
      {preparation && <div className="conversation__notice" aria-label="只读准备"><span title={preparation.rule.path}>只读准备 · 草稿尚未入库 · 流程来源：{preparation.rule.name}</span></div>}
      {preparation?.ingest && !preparation.intake && onReviewKnowledgeIngest && <div className="conversation__notice">{preparation.ingest.projectId !== selectedProjectId ? <span>项目已切换，请回到原项目审阅沉淀建议。</span> : <button className="ghost-button" disabled={running || !!activeTurn || threadLoading || !lastTurn || lastTurn.status !== "completed"} onClick={() => onReviewKnowledgeIngest({ ...preparation.ingest!, threadId })}>审阅沉淀建议</button>}</div>}
      {preparation?.intake && !preparation.ingest && onReviewKnowledgeIntake && <div className="conversation__notice">{preparation.intake.projectId !== selectedProjectId ? <span>项目已切换，请回到原项目审阅资料分流。</span> : <button className="ghost-button" disabled={running || !!activeTurn || threadLoading || !lastTurn || lastTurn.status !== "completed"} onClick={() => onReviewKnowledgeIntake({ ...preparation.intake!, threadId })}>审阅资料分流</button>}</div>}
      {savedKnowledgeDraft && onContinueKnowledgeSave && preparation && !preparation.intake && savedKnowledgeDraft.threadId === threadId && <div className="conversation__notice">
        {savedKnowledgeDraft.projectId !== selectedProjectId ? <span>项目已切换，请回到原项目继续保存知识页。</span> : <button className="ghost-button" onClick={() => {
          if (Date.now() - savedKnowledgeDraft.createdAt > 10 * 60 * 1000) { setNotice("草稿交接已过期，请到知识管理重新选择草稿。"); setSavedKnowledgeDraft(null); return; }
          onContinueKnowledgeSave(savedKnowledgeDraft); setSavedKnowledgeDraft(null);
        }}>继续保存到知识库</button>}
      </div>}
      <div className="conversation__messages" aria-live="polite">
        {threadLoading && <p className="conversation__load-state" role="status">正在读取会话…</p>}
        {threadError && <p className="conversation__load-state conversation__load-state--error" role="alert">会话读取失败：{threadError}<button onClick={() => void refresh(threadId)}>重试</button></p>}
        {olderCursor && <button className="conversation__timeline-more" disabled={olderLoading} onClick={() => void loadOlder()}>{olderLoading ? "正在读取更早记录…" : "读取更早记录"}</button>}
        {olderError && <p className="conversation__load-state conversation__load-state--error" role="alert">较早记录读取失败：{olderError}<button onClick={() => void loadOlder()}>重试</button></p>}
        {!items.length && !threadId && <div className="conversation__empty"><span aria-hidden="true">✦</span><h2>{workflow ? workflow.kind === "visual" ? "开始制作图片" : "开始处理内容" : "从一句话开始"}</h2><p>{workflow ? "添加内容或文件，描述处理要求。" : "选择项目，描述创作或处理要求。"}</p></div>}
        {turns.some((turn) => (turn.historyWarnings?.length ?? 0) > 0) && <p className="conversation__load-state" role="status">导入历史只展示公开文字，旧工具和图片记录尚未完整还原；过长文字会标为摘录。</p>}
        <ConversationTimeline key={threadId} entries={items} taskTurnId={taskTurnId} focusedEntryKey={taskDetailFocus.key} focusRequest={taskDetailFocus.request} afterTurn={workflow?.kind === "visual" ? (turnId) => {
          const generated = items.filter((entry) => entry.turnId === turnId && entry.item.type === "imageGeneration" && entry.item.status === "completed").filter((entry) => conversationMediaUrl(entry.item.mediaUrl) || artifactPaths(entry.item).some(isImage));
          if (!generated.length) return null;
          return <section className="conversation__result-images" key={turnId} aria-label="本轮成品图片">{generated.map((entry, index) => {
            const file = artifactPaths(entry.item).find(isImage), src = conversationMediaUrl(entry.item.mediaUrl) || (file ? toFileUrl(file) : "");
            return <article key={entry.key}><button onClick={() => showArtifact(src || file || "")}><img src={src} alt={`成品图片 ${index + 1}`} loading="lazy" /></button><button disabled={!file} title={file ? "把此图附加到下一条消息" : "该记录没有可引用的本地文件"} onClick={() => { if (file) setAttachments((old) => old.some((attachment) => attachment.path === file) ? old : [...old, { type: "localImage", path: file, name: file.split(/[\\/]/).at(-1) || "成品图片" }]); }}>选择此图继续修改</button></article>;
          })}</section>;
        } : undefined}
          onSubtask={(childId) => { setManageOpen(false); setSubtaskView({ parentId: threadId, childId }); setPreviewOpen(false); }}
          taskSummary={taskTurnId ? <ConversationTaskSummary entries={items} turnId={taskTurnId} livePlan={taskPlanView(liveTaskPlan, taskTurnId, eventAfterRef.current)} pendingConfirmations={approvals.length} getArtifactPaths={artifactPaths}
            onInspect={(entry) => setTaskDetailFocus((current) => ({ key: entry.key, request: current.request + 1 }))}
            onArtifact={showArtifact} /> : null}
          onArtifact={showArtifact} onLoadDetail={({ turnId, item }, offset) => {
          if (!item.id || !threadId) throw new Error("这条记录没有可读取的详情标识。");
          return conversationApi.readItemDetail(threadId, turnId, item.id, offset);
        }} onSaveAgent={saveProject && !preparation?.intake ? ({ item, turnId, key }) => {
          if (projectContents.some((entry) => entry.source?.threadId === threadId && entry.source.turnId === turnId && entry.source.itemId === item.id)) return;
          setSavingItem(key);
          setSavingItemData(item);
          setSaveTitle(timelineItemText(item).split("\n")[0]?.slice(0, 30) || "文字成品");
        } : undefined} />
        {savingItem && !preparation?.intake && items.filter((entry) => entry.key === savingItem).map(({ item, turnId, key }) => <div className="conversation__save" key={key}>
          {preparation && <section aria-label="项目草稿保存预览" style={{ flexBasis: "100%", minWidth: 0 }}><p>保存到项目「{saveProject?.name}」；知识库尚未写入。</p><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{timelineItemText(savingItemData ?? item).trim()}</pre></section>}
          <input value={saveTitle} onChange={(event) => setSaveTitle(event.target.value)} placeholder={preparation ? "草稿标题" : "成品标题"} aria-label={preparation ? "草稿标题" : "成品标题"} />
          {onContinueKnowledgeSave && <button disabled={saveBusy} onClick={() => void saveResult(savingItemData ?? item, turnId, true)}>预览存入知识库</button>}<button disabled={saveBusy} onClick={() => void saveResult(savingItemData ?? item, turnId)}>{saveBusy ? "保存中…" : preparation ? "确认保存为项目草稿" : "确认保存为成品"}</button><button disabled={saveBusy} onClick={() => { setSavingItem(""); setSavingItemData(null); }}>取消</button>
        </div>)}
        {approvals.map((approval) => <ConversationApproval key={`${approval.connectionNonce}:${approval.requestId}`} approval={approval} onRespond={(input) => respond(approval, input)} />)}
        {(running || status || activeTurn?.threadId === threadId) && <div className="conversation__running">{status || "正在处理"}<button disabled={working || stopPending || (activeTurn?.threadId === threadId && !activeTurn.turnId)} onClick={() => {
          if (!threadId) return;
          const id = threadId;
          const epoch = threadEpoch.current;
          session.dispatch({ type: "stop", threadId: id });
          void conversationApi.interrupt(id).then(() => {
            if (epoch !== threadEpoch.current) return;
            if (freshThreadIds.current.has(id)) session.dispatch({ type: "stopAccepted", threadId: id });
            else void refresh(id);
          }).catch((cause: unknown) => { if (epoch !== threadEpoch.current) return; session.dispatch({ type: "stopFailed", threadId: id }); setError(conversationError(cause)); });
        }}>停止</button></div>}
      </div>
      <div className="conversation__composer">
        {directoryMenuOpen && <div className="conversation__cwd-menu" role="group" aria-label="切换工作目录" onKeyDown={(event) => { if (event.key === "Escape") setDirectoryMenuOpen(false); }}>
          {directories.map((directory) => {
            const unavailable = workspaceDirectories.find((entry) => entry.cwd === directory && entry.status !== "available");
            return <button key={directory} title={unavailable?.error || directory} disabled={Boolean(unavailable)} className={cwd === directory ? "is-current" : ""} onClick={() => applyCwd(directory)}>{directoryLabel(directory)}{unavailable ? " · 目录不可用" : ""}</button>;
          })}
          <div className="conversation__cwd-entry"><input ref={cwdInputRef} aria-label="本机目录绝对路径" defaultValue={cwd} onKeyDown={(event) => { if (event.key === "Enter") applyCwd(event.currentTarget.value.trim()); }} spellCheck={false} placeholder="输入本机目录绝对路径" /><button onClick={() => applyCwd(cwdInputRef.current?.value.trim() ?? "")}>切换</button></div>
        </div>}

        <ConversationControlBar value={controls} onChange={(value) => setControlsByThread((old) => ({ ...old, [draftKey]: value }))} runtime={runtime} busy={running || working || !!activeTurn} locked={!!preparation} onCompact={() => void compactContext()} onManage={() => { setManageAction("rename"); setSubtaskView(null); setPreviewOpen(false); setManageOpen(true); }} />
        {lastExecution && <small className="conversation__execution-config">本轮已发送：{lastExecution.model} · {lastExecution.effort}{lastExecution.approvalMode && ` · ${{ request: "请求批准", auto: "帮我批准", full: "完全访问权限" }[lastExecution.approvalMode]}`}{lastExecution.permissions && ` · ${({ ":workspace": "当前项目", ":read-only": "只读", ":danger-full-access": "完全访问" } as Record<string, string>)[lastExecution.permissions] ?? lastExecution.permissions}`}</small>}
        {attachments.length > 0 && <div className="conversation__skill-chips">{attachments.map((file) => <span className="conversation__skill-chip" key={file.path}>{file.name}<button aria-label={`移除附件${file.name}`} onClick={() => setAttachments((old) => old.filter((entry) => entry.path !== file.path))}>×</button></span>)}</div>}
        {queuedMessage && <div className="conversation__queued"><span>待发送：{queuedMessage.text.slice(0, 120)}</span><button onClick={() => { void conversationApi.cancelQueue(threadId).then(() => { setDraft(queuedMessage.text); setAttachments(queuedMessage.attachments ?? []); setQueuedMessage(null); }).catch((cause) => setError(conversationError(cause))); }}>取消并编辑</button></div>}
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
        {skillMenuOpen && <div className="conversation__skill-menu" role="listbox" aria-label="选择技能">
          {skillsLoading && <p role="status">正在读取技能…</p>}
          {skillsError && <p role="alert">技能读取失败：{skillsError}<button onClick={() => setSkillReloadKey((value) => value + 1)}>重试</button></p>}
          {skillReadErrors.map((entry, index) => <p role="alert" key={`${entry.path}:${index}`}>技能读取失败：{entry.path} — {entry.message}</p>)}
          {skillGroups.map((group) => <div role="group" aria-label={group.name} key={group.key}>
            <p>{group.name}{group.note ? ` · ${group.note}` : ""}</p>
            {group.conflictNames.length > 0 && <p>同名来源冲突：{group.conflictNames.join("、")}。每回合请选择一个来源；选择其他来源会替换当前选择。</p>}
            {group.sources.map((skill, index) => <button key={`${skill.name}:${skill.path}:${index}`} role="option" disabled={skill.enabled === false || skillsPending || Boolean(skillsError)} aria-selected={selectableSkillChoices[skillFocus] === skill} className={selectableSkillChoices[skillFocus] === skill ? "is-focused" : ""} title={skill.path} onMouseDown={(event) => event.preventDefault()} onClick={() => chooseSkill(skill)}><span>{skill.name}{skill.enabled === false ? " · 已停用" : skill.enabled !== true ? " · 启用状态未知" : ""}</span><small>{skillSource(skill)} · {skill.path}</small></button>)}
          </div>)}
          {!skillsLoading && !skillsError && !skillReadErrors.length && !skillChoices.length && <p>没有匹配的技能，仍可直接发送文字。</p>}
        </div>}
        <textarea value={draft} onChange={(event) => updateDraft(event.target.value)} onCompositionStart={() => { composingRef.current = true; }} onCompositionEnd={() => { composingRef.current = false; }} onKeyDown={(event) => {
          if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (skillMenuOpen) {
            if (event.key === "Escape") { event.preventDefault(); setSkillMenuOpen(false); return; }
            if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setSkillFocus((current) => Math.max(0, Math.min(selectableSkillChoices.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)))); return; }
            if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); if (selectableSkillChoices[skillFocus]?.path) chooseSkill(selectableSkillChoices[skillFocus]); return; }
          }
          if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void submitInput(); }
        }} placeholder={preparation ? "继续补充资料或确认整理方向…" : workflow?.kind === "visual" ? "例如：把这份 Word 生成 2 张小红书卡片…" : workflow?.kind === "text" ? "添加内容，描述处理要求…" : "描述要做什么，输入 / 选择技能…"} rows={3} />
{visualInput && <ConversationVisualInput key={`${draftKey}:${visualInput}`} kind={visualInput} onClose={() => setVisualInput(null)} onAttach={attachVisual} />}
<div className="conversation__composer-footer"><details className="conversation__input-menu"><summary>＋ 添加</summary><div>
  <button disabled={!!preparation} onClick={() => void chooseAttachments("files")}>文件和图片</button>
  <button disabled={!!preparation} onClick={() => void chooseAttachments("folders")}>参考文件夹</button>
  {!embedded && <button onClick={() => setDirectoryMenuOpen(true)}>切换工作目录</button>}
  {project && <button onClick={() => setSelectedSource(`${project.path}/content/normalized.md`)}>引用项目正文</button>}
  <button disabled={!!preparation} onClick={() => setVisualInput("sketch")}>绘制草图</button>
  <button disabled={!!preparation} onClick={() => setVisualInput("snapshot")}>附加应用快照</button>
  <button disabled={!threadId || !!preparation || running} title="选择空闲会话后设置持续目标" onClick={() => { setManageAction("goal-set"); setManageOpen(true); }}>持续目标</button>
  <button disabled title="当前版本未提供录制技能">录制技能（暂不支持）</button>
</div></details>{(running || !!activeTurn) && <select aria-label="运行中输入方式" value={inputAction} onChange={(event) => setInputAction(event.target.value as typeof inputAction)}><option value="steer">追加当前要求</option><option value="queue">排队下一轮</option><option value="switch">停止后换模型继续</option></select>}<small>Enter 发送 · Shift+Enter 换行</small><button className="conversation__send" disabled={(!draft.trim() && selectedSkills.length === 0 && attachments.length === 0) || (selectedSkills.length > 0 && (skillsPending || Boolean(skillsError))) || working || stopPending || (activeTurn?.threadId === threadId && !activeTurn.turnId && !runtime.turnId)} onClick={() => void submitInput()} aria-label="发送" title="发送">{workflow ? (threadId ? "发送消息" : workflow.kind === "visual" ? "生成图片" : "开始处理") : <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5m0 0-6 6m6-6 6 6"/></svg>}</button></div>
      </div>
{manageOpen && <WorkbenchModal compact label={({ rename: "重命名会话", fork: "创建会话分支", archive: "归档会话", restore: "恢复会话", "goal-set": "持续目标", review: "代码审查" } as Record<string, string>)[manageAction] ?? "会话操作"} onClose={() => setManageOpen(false)}><ConversationNativePanel key={`${manageTarget?.id ?? threadId}:${manageAction}`} initialAction={manageAction} onlyActions={[manageAction]} reviewOnly={manageAction === "review"} threadId={manageTarget?.id ?? threadId} onClose={() => setManageOpen(false)} onThread={(id) => { if (manageTarget) selectDirectoryThread(manageTarget.cwd, id); else void chooseThread(id); }} onRefresh={(action) => { const targetId = manageTarget?.id ?? threadId; if (action === "delete" || action === "archive") { setThreads((old) => old.filter((entry) => entry.id !== targetId)); setRecentThreads((old) => old.filter((entry) => entry.id !== targetId)); setPinnedThreads((old) => { const next = { ...old }; delete next[targetId]; return next; }); if (targetId === threadId) void chooseThread(""); } else if (targetId === threadId) void refresh(threadId, action === "revert"); setDirectoryPages({}); setReloadKey((value) => value + 1); setManageOpen(false); }} onReview={async (target) => { const result = await conversationApi.review(threadId, target); setRuntime((state) => ({ ...state, busy: state.turnId === result.turn.id ? state.busy : true, turnId: result.turn.id })); void refresh(threadId); }} /></WorkbenchModal>}
{subtaskView?.parentId === threadId ? <ConversationSubtaskViewer key={`${threadId}:${subtaskView.childId}`} childId={subtaskView.childId} parentId={threadId} parentCwd={preparation ? undefined : cwd} onOpen={preparation ? undefined : (id) => void chooseThread(id)} onClose={() => setSubtaskView(null)} /> : previewOpen && <aside className="conversation__preview"><header><strong>{preparation ? "草稿预览" : "结果预览"}</strong><button onClick={() => setPreviewOpen(false)}>关闭</button></header>{preparation ? <div className="conversation__item-text">{preparationDraft || "发送整理意图后，草稿会显示在这里。"}</div> : <>{selectedArtifact ? <>{conversationMediaUrl(selectedArtifact) ? <img src={selectedArtifact} alt="会话结果" /> : isImage(selectedArtifact) && canPreview(selectedArtifact) ? <img src={toFileUrl(selectedArtifact)} alt="会话结果" /> : <p>{selectedArtifact}</p>}</> : <p>选择会话中的结果文件查看。</p>}{previewPaths.map((path) => <button key={path} onClick={() => setSelectedArtifact(path)}>{path.split("/").at(-1)}</button>)}</>}</aside>}
    </section>
  </div>;
}
