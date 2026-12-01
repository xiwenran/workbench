import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { switchWithTransition } from "./lib/motion.js";
import { businessWorkspaceContext, keepBusinessWorkspace } from './lib/business-workspace-context.js';
import type { KnowledgeSaveHandoff } from "./components/KnowledgeSavePanel.js";
import { KnowledgeCapturePanel } from "./components/KnowledgeCapturePanel.js";
import type { KnowledgeIngestHandoff } from "./components/KnowledgeIngestPanel.js";
import type { KnowledgeIntakeHandoff } from "./components/KnowledgeIntakePanel.js";

import type {
  AppSettings,
  ImageProviderSecretConfig,
  ProviderSecretConfig
} from "@core/types.js";
import { SIDEBAR_MODULES, type SidebarModule } from "@core/sidebar-navigation.js";
import type { BootstrapState, ProjectGroup, WorkspaceDirectory } from "./shared/contracts.js";
import type { VisualArtifactGroup } from "@core/artifact-store.js";
import type { SettingsSection } from "./lib/helpers.js";
import {
  defaultImageProviderLabel,
  defaultProviderLabel,
  humanizeErrorMessage
} from "./lib/helpers.js";
import {
  buildImageProviderPreset,
  buildProviderPreset,
  defaultSettingsDraft,
  EMPTY_SETTINGS,
  imageProviderTemplate,
  initialImageProviderId,
  initialProviderId,
  providerTemplate
} from "./lib/presets.js";
import { getWorkbenchApi, waitForWorkbenchApi } from "./lib/workbench-api.js";
import { conversationApi, OPEN_LINKED_CONVERSATION } from "./lib/conversation-api.js";
import { projectContentApi, type OpenedHistoryDraft } from "./lib/project-content-api.js";
import { isTauriRuntime } from "./lib/tauri-bridge.js";
import { useCodexAccount } from "./lib/use-codex-account.js";
import { aiProviderApi } from './lib/ai-provider-client.js';
import type { AiProvidersSnapshot } from '@core/ai-provider-types.js';
import { validPreference } from "./lib/codex-account-api.js";
import { SettingsModule } from "./components/modules/SettingsModule.js";
import { WechatChatImportNotice } from './components/WechatChatImportNotice.js';
import { RongjingModule } from "./components/modules/RongjingModule.js";
import { ZhifaModule } from "./components/modules/ZhifaModule.js";
import { ImportModule } from "./components/modules/ImportModule.js";
import { CONTENT_CREATION_TOOLS } from "./components/modules/ContentCreationModule.js";
import { HistoryModule } from "./components/modules/HistoryModule.js";
import { PublishToolsModule, type PublishPlatform } from "./components/modules/PublishToolsModule.js";
import { AiImageModule } from "./components/modules/AiImageModule.js";
import { ConversationModule } from "./components/modules/ConversationModule.js";
import { KnowledgeContentModule } from "./components/modules/KnowledgeContentModule.js";
import { NativeWorkflowModule, type WorkflowHistoryHandoff } from "./components/modules/NativeWorkflowModule.js";
import { SkillsModule } from "./components/modules/SkillsModule.js";
import "./animation-effects.css";
import type { KnowledgePreparationHandoff } from "./lib/conversation-api.js";
import { WorkbenchModal } from "./components/WorkbenchModal.js";
import { ConversationRecovery } from "./components/ConversationRecovery.js";
import { RuntimeComponentsProvider } from "./components/RuntimeComponents.js";
import "./components/RuntimeComponents.css";
import { KnowledgeIntakePanel } from "./components/KnowledgeIntakePanel.js";
import { KnowledgeIngestPanel } from "./components/KnowledgeIngestPanel.js";
import { KnowledgeSavePanel } from "./components/KnowledgeSavePanel.js";
import { KnowledgePublicationPanel } from "./components/KnowledgePublicationPanel.js";
import { KnowledgeProfilePanel } from "./components/KnowledgeProfilePanel.js";
import type { KnowledgeMaintenanceHandoff } from "./lib/conversation-api.js";
import { ModuleIcon } from "./components/ModuleIcon.js";
import { SocialResearchModule } from "./components/modules/SocialResearchModule.js";
import { XiaohongshuProductModule } from "./components/modules/XiaohongshuProductModule.js";
import { MobileDouyinModule } from './components/modules/MobileDouyinModule.js';
import { VideoModule } from './components/modules/VideoModule.js';
import './components/modules/video.css';
import "./components/xiaohongshu-product.css";
import "./components/social-research.css";
import "./conversation.css";
import "./components/ConversationTimeline.css";
import "./history.css";
import "./settings.css";
import "./components/rongjing.css";
import "./components/zhifa.css";
import './components/publishing-workspace.css';
import type { VisualHistoryItem } from "./components/VisualArtifactsPanel.js";
import {
  createDraftImageProviderId,
  createDraftProviderId
} from "./lib/studio-copy.js";

// ── 导航类型 ────────────────────────────────────────────────────

const SIDEBAR_GROUPS = [
  [["content-creation", "visual"], ["video", "video"], ["rongjing", "collage"]],
  [["zhifa", "clock"], ["mobile-douyin", "phone"]],
  [["products", "products"], ["research", "research"]],
  [["knowledge", "knowledge"], ["history", "history"], ["skills", "skills"]]
] as const satisfies ReadonlyArray<ReadonlyArray<readonly [SidebarModule, Parameters<typeof ModuleIcon>[0]["kind"]]>>;
const MODULE_ORDER: string[] = ["conversation", ...SIDEBAR_GROUPS.flatMap(group => group.map(([id]) => id)), "settings"];

type AppModule =
  | "video"
  | "mobile-douyin"
  | "research"
  | "products"
  | "rongjing"
  | "zhifa"
  | "settings"
  | "conversation"
  | "skills"
  | "knowledge"
  | "ingest"             // 内容导入（补齐 P4-5 误删的入口）
  | "content-creation"   // 内容做图（新）
  | "history"            // 历史记录（新，P4-6 第二单）
  | "ai-image"           // AI 出图
  | "publish-tools";     // 发布（占位）

type VisualKind = "cover" | "infographic" | "xhs" | "illustrator" | "comic" | "slides";

// ── 导航配置 ────────────────────────────────────────────────────

export function App() {
  const [bootstrap, setBootstrap] = useState<BootstrapState | null>(null);
  const [workspaceDirectories, setWorkspaceDirectories] = useState<WorkspaceDirectory[]>([]);
  const managedCodex = bootstrap?.managedCodex === true;
  const codexAccount = useCodexAccount(managedCodex);
  const [aiProviders,setAiProviders]=useState<AiProvidersSnapshot|null>(null);
  const [aiProvidersDisconnected,setAiProvidersDisconnected]=useState(false);
  useEffect(()=>{if(!managedCodex)return;let active=true;const receive=(snapshot:AiProvidersSnapshot)=>{if(active){setAiProviders(snapshot);setAiProvidersDisconnected(false);}};void aiProviderApi.status().then(receive).catch(()=>{if(active)setAiProvidersDisconnected(true);});const stop=typeof EventSource==='undefined'?()=>{}:aiProviderApi.subscribe(receive,()=>{if(active)setAiProvidersDisconnected(true);});return()=>{active=false;stop();};},[managedCodex]);
  const [groups, setGroups] = useState<ProjectGroup[]>([]);
  const [settingsDraft, setSettingsDraft] = useState<AppSettings>(
    defaultSettingsDraft(EMPTY_SETTINGS, "")
  );
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [selectedCwd, setSelectedCwd] = useState("");
  const business = useMemo(() => ({
    creation: businessWorkspaceContext(bootstrap, 'creation'),
    research: businessWorkspaceContext(bootstrap, 'research'),
    feedback: businessWorkspaceContext(bootstrap, 'feedback'),
    rongjing: businessWorkspaceContext(bootstrap, 'rongjing'),
    publishing: businessWorkspaceContext(bootstrap, 'publishing'),
    video: businessWorkspaceContext(bootstrap, 'video'),
    products: businessWorkspaceContext(bootstrap, 'products'),
    mobile: businessWorkspaceContext(bootstrap, 'mobile'),
    knowledge: businessWorkspaceContext(bootstrap, 'knowledge')
  }), [bootstrap]);
  const onConversationCwdChange = useCallback((cwd: string) => {
    setSelectedCwd(cwd);
    setSelectedProjectId([...(bootstrap?.projects ?? []), ...Object.values(bootstrap?.businessWorkspaces ?? {})].find((project) => project.path === cwd && project.status !== "missing")?.id ?? "");
  }, [bootstrap?.projects, bootstrap?.businessWorkspaces]);
  const [activeModule, setActiveModuleState] = useState<AppModule>("conversation");
  const activeModuleRef = useRef(activeModule);
  activeModuleRef.current = activeModule;
  // 模块切换按导航上下顺序决定动效方向：往下的模块从下方进入，往上的从上方进入。
  const setActiveModule = useCallback((next: AppModule) => {
    const current = activeModuleRef.current;
    if (next === current) return;
    switchWithTransition(() => setActiveModuleState(next), MODULE_ORDER.indexOf(next) >= MODULE_ORDER.indexOf(current) ? 1 : -1);
  }, []);
  const [researchVisited, setResearchVisited] = useState(false);
  const [knowledgeVisited, setKnowledgeVisited] = useState(false);
  useEffect(() => { if (activeModule === 'knowledge') setKnowledgeVisited(true); }, [activeModule]);
  const [visualToolsExpanded, setVisualToolsExpanded] = useState(false);
  const [integrationSettingsRequested, setIntegrationSettingsRequested] = useState<"rongjing" | "zhifa" | "products" | 'publishing' | undefined>();
  const [visitedIntegrations, setVisitedIntegrations] = useState<{ rongjing?: boolean; zhifa?: boolean; products?: boolean }>({});
  const [sidebarPending, setSidebarPending] = useState<{ module: SidebarModule; visible: boolean } | null>(null);
  const sidebarSaving = useRef(false);
  const [sidebarError, setSidebarError] = useState("");
  const hiddenSidebarModules = new Set(bootstrap?.settings.hiddenSidebarModules);
  if (sidebarPending) {
    if (sidebarPending.visible) hiddenSidebarModules.delete(sidebarPending.module);
    else hiddenSidebarModules.add(sidebarPending.module);
  }
  async function handleSidebarVisibility(module: SidebarModule, visible: boolean) {
    if (sidebarSaving.current) return;
    sidebarSaving.current = true;
    setSidebarPending({ module, visible });
    setSidebarError("");
    try {
      const { hiddenSidebarModules } = await getWorkbenchApi().setSidebarVisibility(module, visible);
      setBootstrap(current => current && { ...current, settings: { ...current.settings, hiddenSidebarModules } });
    } catch (cause) {
      setSidebarError(`侧栏导航未保存。${humanizeErrorMessage(cause instanceof Error ? cause.message : String(cause))}`);
    } finally {
      sidebarSaving.current = false;
      setSidebarPending(null);
    }
  }
  const [mobileDouyinVisited,setMobileDouyinVisited]=useState(false);
  const [videoVisited, setVideoVisited] = useState(false);
  function openIntegration(kind: "rongjing" | "zhifa" | "products") {
    setVisitedIntegrations(current => ({ ...current, [kind]: true }));
    setActiveModule(kind);
  }
  const sidebarActions: Record<SidebarModule, () => void> = {
    "content-creation": () => {
      setVisualToolsExpanded(activeModule !== "content-creation" || !visualToolsExpanded);
      setActiveModule("content-creation");
    },
    video: () => { setVideoVisited(true); setActiveModule("video"); },
    rongjing: () => openIntegration("rongjing"),
    zhifa: () => openIntegration("zhifa"),
    "mobile-douyin": () => { setMobileDouyinVisited(true); setActiveModule("mobile-douyin"); },
    products: () => openIntegration("products"),
    research: () => { setResearchVisited(true); setActiveModule("research"); },
    knowledge: () => setActiveModule("knowledge"),
    history: () => setActiveModule("history"),
    skills: () => setActiveModule("skills")
  };
  const [conversationSourcePath, setConversationSourcePath] = useState("");
  const [sourceInsertRequest, setSourceInsertRequest] = useState<{ requestId: string; text: string; threadId: string; cwd: string } | null>(null);
  const [openConversation, setOpenConversation] = useState<{ requestId: string; threadId: string; cwd: string; draftState?: OpenedHistoryDraft["draftState"] } | null>(null);
  useEffect(() => {
    const open = (event: Event) => {
      const detail = (event as CustomEvent<{ threadId: string; cwd: string }>).detail;
      if (typeof detail?.threadId !== "string" || typeof detail.cwd !== "string") return;
      setOpenConversation({ requestId: crypto.randomUUID(), threadId: detail.threadId, cwd: detail.cwd });
      setActiveModule("conversation");
    };
    window.addEventListener(OPEN_LINKED_CONVERSATION, open);
    return () => window.removeEventListener(OPEN_LINKED_CONVERSATION, open);
  }, [setActiveModule]);
  const [workflowHistory, setWorkflowHistory] = useState<WorkflowHistoryHandoff | null>(null);
  const [knowledgeDialog, setKnowledgeDialog] = useState<"capture" | "intake" | "ingest" | "save" | "publication" | "profile" | null>(null);
  const [outcomeCapture, setOutcomeCapture] = useState<import("@core/conversation-outcome.js").ConversationOutcome | null>(null);
  const [knowledgeCaptureSeed, setKnowledgeCaptureSeed] = useState<{ id: string; text: string; cwd: string } | null>(null);
  function handleKnowledgeRequest(request: import('./lib/knowledge-chat-request.js').KnowledgeChatRequest) {
    if (request.kind === 'capture') {
      setOutcomeCapture(null);
      openCapture(request.text, request.cwd);
    } else if (request.kind === 'publication' || request.kind === 'profile') {
      if (isTauriRuntime()) throw new Error(`${request.kind === 'publication' ? '已发布文章归档' : '项目总览维护'}尚未接入 Mac 版。`);
      setKnowledgeMaintenanceHandoff(null);
      setKnowledgeDialog(request.kind);
    }
  }
  function openCapture(text = "", cwd = "") {
    setKnowledgeIntakeHandoff(null);
    setKnowledgeCaptureSeed(text ? { id: crypto.randomUUID(), text, cwd } : null);
    setKnowledgeDialog(isTauriRuntime() ? 'intake' : 'capture');
  }
  const [knowledgeSettingsRequested, setKnowledgeSettingsRequested] = useState(false);
  const [knowledgePreparation, setKnowledgePreparation] = useState<KnowledgePreparationHandoff | null>(null);
  const [knowledgeMaintenanceHandoff, setKnowledgeMaintenanceHandoff] = useState<KnowledgeMaintenanceHandoff | null>(null);
  const [pipelineKnowledgeDraft, setPipelineKnowledgeDraft] = useState<Extract<import('@core/echo-pipeline-review.js').PipelineReviewHandoff, { kind: 'topic' }> | null>(null);
  const [knowledgeSaveHandoff, setKnowledgeSaveHandoff] = useState<KnowledgeSaveHandoff | null>(null);
  const [knowledgeIngestHandoff, setKnowledgeIngestHandoff] = useState<KnowledgeIngestHandoff | null>(null);
  const [knowledgeIntakeHandoff, setKnowledgeIntakeHandoff] = useState<KnowledgeIntakeHandoff | null>(null);
  const [skillConfigurationRevision, setSkillConfigurationRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busyLabel, setBusyLabel] = useState("");
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const toastTimerRef = useRef<number | null>(null);

  async function prepareSourceHandoff(input: { root: string; prompt: string; planId: string }) {
    const listed = await conversationApi.list(input.root);
    const thread = listed.threads.find(value => value.cwd === input.root);
    if (!thread) throw new Error('来源项目还没有已有会话。请先在 AI 对话中打开该项目和会话，再回来交接。');
    const requestId = crypto.randomUUID();
    setOpenConversation({ requestId, threadId: thread.id, cwd: input.root });
    setSourceInsertRequest({ requestId, threadId: thread.id, cwd: input.root, text: input.prompt });
    setActiveModule('conversation');
  }
  function showToast(msg: string) {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast("");
      toastTimerRef.current = null;
    }, 2400);
  }

  // Content
  const [newProjectName, setNewProjectName] = useState("新内容项目");

  // Normalize / translate / format
  const [normalizedPreview, setNormalizedPreview] = useState("");
  const [normalizedProjectId, setNormalizedProjectId] = useState("");
  const [translationProviderId, setTranslationProviderId] = useState("");

  // Visual
  const [visualPromptPreview, setVisualPromptPreview] = useState("");
  const [visualPreviewPath, setVisualPreviewPath] = useState("");
  const [visualKind, setVisualKind] = useState<VisualKind>("xhs");
  function selectVisualTool(nextTool: VisualKind) {
    if (nextTool !== visualKind || workflowHistory) {
      pinnedHistory.current = null;
      setRestoredSourceText(null);
      setHistoryNotice("");
      setHistoryRecordId("");
      setHistoryPptxPath("");
      setWorkflowHistory(null);
      setVisualKind(nextTool);
    }
  }
  const [publishPlatform, setPublishPlatform] = useState<PublishPlatform>("xiaohongshu");
  const [visualProviderId, setVisualProviderId] = useState("");
  const [visualImagePath, setVisualImagePath] = useState("");
  const [visualImagePaths, setVisualImagePaths] = useState<string[]>([]);
  const [sourceMode, setSourceMode] = useState<"project" | "paste">("project");
  const [pasteText, setPasteText] = useState("");
  const [restoredSourceText, setRestoredSourceText] = useState<string | null>(null);
  const [historyNotice, setHistoryNotice] = useState("");
  const [historyRecordId, setHistoryRecordId] = useState("");
  const [historyExtraRequirements, setHistoryExtraRequirements] = useState("");
  const [historyPptxPath, setHistoryPptxPath] = useState("");
  const previewRequestId = useRef(0);
  const pinnedHistory = useRef<{ projectId: string; skillName: string } | null>(null);
  const currentVisualSelection = useRef({ projectId: selectedProjectId, kind: visualKind });
  currentVisualSelection.current = { projectId: selectedProjectId, kind: visualKind };
  const [visualHistory, setVisualHistory] = useState<VisualHistoryItem[]>([]);
  const [activeHistoryTimestamp, setActiveHistoryTimestamp] = useState<number | null>(null);
  const [catalogDimensions, setCatalogDimensions] = useState<
    Record<string, Record<string, string>>
  >(() => {
    try {
      const raw = localStorage.getItem("catalogDimensions");
      return raw ? (JSON.parse(raw) as Record<string, Record<string, string>>) : {};
    } catch {
      return {};
    }
  });
  const [catalogAspectRatios, setCatalogAspectRatios] = useState<Record<string, string>>(
    () => {
      try {
        const raw = localStorage.getItem("catalogAspectRatios");
        return raw ? (JSON.parse(raw) as Record<string, string>) : {};
      } catch {
        return {};
      }
    }
  );

  useEffect(() => {
    try {
      localStorage.setItem("catalogDimensions", JSON.stringify(catalogDimensions));
    } catch {
      // ignore quota / serialization errors
    }
  }, [catalogDimensions]);

  useEffect(() => {
    try {
      localStorage.setItem("catalogAspectRatios", JSON.stringify(catalogAspectRatios));
    } catch {
      // ignore
    }
  }, [catalogAspectRatios]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  function setCatalogDimension(skillName: string, key: string, value: string) {
    setCatalogDimensions((current) => ({
      ...current,
      [skillName]: {
        ...(current[skillName] ?? {}),
        [key]: value
      }
    }));
  }

  function setCatalogDimensionsBulk(skillName: string, dimensions: Record<string, string>) {
    setCatalogDimensions((current) => ({
      ...current,
      [skillName]: { ...dimensions }
    }));
  }

  function setCatalogAspectRatio(skillName: string, value: string) {
    setCatalogAspectRatios((current) => ({
      ...current,
      [skillName]: value
    }));
  }

  function clearCatalogDimensions(skillName: string) {
    setCatalogDimensions((current) => {
      const next = { ...current };
      delete next[skillName];
      return next;
    });
  }

  function selectVisualProject(id: string) {
    pinnedHistory.current = null;
    setRestoredSourceText(null);
    setHistoryNotice("");
    setHistoryRecordId("");
    setHistoryPptxPath("");
    setSelectedProjectId(id);
  }

  function openVisualHistory(item: VisualArtifactGroup & { projectId?: string }) {
    const projectId = item.projectId ?? item.edit?.projectId;
    const kind = CONTENT_CREATION_TOOLS.find((tool) => tool.skillName === item.skillName)?.kind;
    if (!kind) return;
    const historyProject = [...(bootstrap?.projects ?? []), ...Object.values(bootstrap?.businessWorkspaces ?? {})].find((project) => project.id === projectId && project.status !== "missing");
    if (!historyProject) { setError("原项目不可用，请先恢复项目目录。"); return; }
    const creationDirectory = business.creation.bootstrap?.settings.projectRoot;
    if (!creationDirectory) { setError("内容创作保存位置尚未准备，请刷新工作台。"); return; }
    setWorkflowHistory({ requestId: crypto.randomUUID(), tool: kind, cwd: creationDirectory,
      text: [item.edit?.sourceText, item.edit?.extraRequirements, "继续编辑所附历史成品；在消息中补充具体修改要求。"].filter(Boolean).join("\n\n"),
      dimensions: item.edit?.dimensions, aspectRatio: item.edit?.aspectRatio,
      attachments: [...item.imagePaths.map((path) => ({ type: "localImage" as const, path, name: path.split(/[\\/]/).at(-1) || "历史图片" })), ...item.pptxPaths.map((path) => ({ type: "mention" as const, path, name: path.split(/[\\/]/).at(-1) || "历史幻灯片" }))] });
    ++previewRequestId.current;
    pinnedHistory.current = { projectId, skillName: item.skillName };
    setVisualKind(kind);
    setActiveModule("content-creation");
    setVisualImagePaths(item.imagePaths);
    setVisualImagePath(item.imagePaths[0] ?? "");
    setVisualPromptPreview("");
    setHistoryRecordId(item.id);
    setHistoryPptxPath(item.pptxPaths[0] ?? "");
    if (item.edit) {
      setCatalogDimensionsBulk(item.skillName, item.edit.dimensions);
      setCatalogAspectRatio(item.skillName, item.edit.aspectRatio);
      setSourceMode(item.edit.sourceMode);
      setRestoredSourceText(item.edit.sourceMode === "project" ? item.edit.sourceText : null);
      setPasteText(item.edit.sourceMode === "paste" ? item.edit.sourceText : "");
      setHistoryNotice("");
      setHistoryExtraRequirements(item.edit.extraRequirements);
    } else {
      clearCatalogDimensions(item.skillName);
      setRestoredSourceText(null);
      setPasteText("");
      setSourceMode("project");
      setHistoryNotice("这条旧记录未保存原内容和参数，请重新选择内容与样式后再生成。");
      setHistoryExtraRequirements("");
    }
  }

  // Settings
  const [activeSettingsSection, setActiveSettingsSection] = useState<SettingsSection>("workspace");
  const [preparationRequest, setPreparationRequest] = useState<string>();
  const [settingsTestPrompt, setSettingsTestPrompt] = useState(
    "A warm editorial-style cover image for a Chinese content creator workspace, clean typography, soft natural lighting."
  );
  const [settingsTestImagePath, setSettingsTestImagePath] = useState("");

  async function refreshBootstrap(preferredProjectId?: string) {
    const workbenchApi = await waitForWorkbenchApi();
    const [next, directories] = await Promise.all([workbenchApi.bootstrap(), workbenchApi.listWorkspaceDirectories()]);
    setBootstrap(next);
    setWorkspaceDirectories(directories);
    setGroups(next.groups ?? []);
    setSettingsDraft(defaultSettingsDraft(next.settings, next.settings.projectRoot || ""));
    setTranslationProviderId((current) => current || initialProviderId(next.settings));
    setVisualProviderId((current) => current || initialImageProviderId(next.settings));
    setSelectedProjectId((current) => {
      const valid = next.projects.filter((project) => project.status !== "missing");
      if (!preferredProjectId && !current && selectedCwd && !valid.some((project) => project.path === selectedCwd)) return "";
      return valid.find((project) => project.id === preferredProjectId)?.id
        ?? valid.find((project) => project.id === current)?.id
        ?? valid.find((project) => project.path === next.settings.projectRoot)?.id
        ?? valid[0]?.id ?? "";
    });
    return next;
  }

  function updateBootstrapProjects(
    updater: (projects: BootstrapState["projects"]) => BootstrapState["projects"]
  ) {
    setBootstrap((current) => {
      if (!current) {
        return current;
      }
      return {
        ...current,
        projects: updater(current.projects)
      };
    });
  }

  async function hydrateProjectPreview(projectId: string, bootstrap_: BootstrapState | null) {
    const requestId = ++previewRequestId.current;
    const keepHistory = pinnedHistory.current?.projectId === projectId &&
      pinnedHistory.current.skillName === CONTENT_CREATION_TOOLS.find((tool) => tool.kind === visualKind)?.skillName;
    if (!keepHistory) {
      setVisualImagePath("");
      setVisualImagePaths([]);
    }
    setNormalizedProjectId("");
    if (!keepHistory) {
      setVisualHistory([]);
      setActiveHistoryTimestamp(null);
    }

    const projects = bootstrap_?.projects ?? [];
    const project = projects.find((p) => p.id === projectId) ?? null;
    if (!project) {
      setNormalizedPreview("");
      setVisualPromptPreview("");
      setVisualPreviewPath("");
      return;
    }

    const readIfExists = async (filePath: string) => {
      try {
        return await getWorkbenchApi().readTextFile(filePath);
      } catch {
        return "";
      }
    };

    const normalized = await readIfExists(`${project.path}/content/normalized.md`);
    if (requestId !== previewRequestId.current) return;
    const prompt = await readIfExists(`${project.path}/visual/${visualKind}/prompt.txt`);
    if (requestId !== previewRequestId.current) return;
    setNormalizedPreview(normalized);
    setNormalizedProjectId(projectId);
    if (!keepHistory) setVisualPromptPreview(prompt);
    if (keepHistory) return;

    try {
      const skillName = CONTENT_CREATION_TOOLS.find((tool) => tool.kind === visualKind)?.skillName;
      const artifacts = await getWorkbenchApi().listProjectArtifacts(projectId);
      if (requestId !== previewRequestId.current) return;
      const latest = artifacts.find((item) => item.kind === "visual" && item.skillName === skillName && item.imagePaths.length);
      if (latest?.kind === "visual") {
        setVisualImagePaths(latest.imagePaths);
        setVisualImagePath(latest.imagePaths[0] ?? "");
        const latestPrompt = latest.promptPaths[0] ? await readIfExists(latest.promptPaths[0]) : "";
        if (requestId !== previewRequestId.current) return;
        setVisualPromptPreview(latestPrompt);
        return;
      }
    } catch (cause) {
      setError(humanizeErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    }

    const visualPath = `${project.path}/visual/${visualKind}/preview.svg`;
    const generatedPngPath = `${project.path}/visual/${visualKind}/generated.png`;
    const generatedSvgPath = `${project.path}/visual/${visualKind}/generated.svg`;

    try {
      await getWorkbenchApi().readTextFile(visualPath);
      if (requestId === previewRequestId.current) setVisualPreviewPath(visualPath);
    } catch {
      if (requestId === previewRequestId.current) setVisualPreviewPath("");
    }

    try {
      await getWorkbenchApi().readTextFile(generatedPngPath);
      if (requestId === previewRequestId.current) setVisualImagePath(generatedPngPath);
    } catch {
      try {
        await getWorkbenchApi().readTextFile(generatedSvgPath);
        if (requestId === previewRequestId.current) setVisualImagePath(generatedSvgPath);
      } catch {
        if (requestId === previewRequestId.current) setVisualImagePath("");
      }
    }
  }

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        setLoading(true);
        const next = await refreshBootstrap();
        if (!active) return;
        if (!next.settings.projectRoot) {
          setActiveModule("settings");
        }
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        setError(humanizeErrorMessage(message));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (activeModule !== "content-creation") return;
    void hydrateProjectPreview(selectedProjectId, bootstrap);
    return () => { ++previewRequestId.current; };
  }, [activeModule, selectedProjectId, visualKind, bootstrap]);

  async function withBusy<T>(label: string, action: () => Promise<T>) {
    try {
      setBusyLabel(label);
      setError("");
      return await action();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(humanizeErrorMessage(message));
      throw cause;
    } finally {
      setBusyLabel("");
    }
  }

  async function handleSaveSettings() {
    await withBusy("正在保存设置", async () => {
      const sanitized: AppSettings = {
        projectRoot: settingsDraft.projectRoot.trim(),
        providers: settingsDraft.providers
          .filter(
            (p) =>
              p.kind === "claude-cli" ||
              p.kind === "codex-cli" ||
              (p.apiKey ?? "").trim() ||
              p.model?.trim() ||
              p.endpoint?.trim()
          )
          .map((p, i) => ({
            ...p,
            id: p.id.trim() || `provider-${i + 1}`,
            label: defaultProviderLabel(p, i)
          })),
        imageProviders: settingsDraft.imageProviders
          .filter(
            (p) =>
              p.kind === "codex-cli" ||
              (p.apiKey ?? "").trim() ||
              p.model?.trim() ||
              p.endpoint?.trim()
          )
          .map((p, i) => ({
            ...p,
            id: p.id.trim() || `image-provider-${i + 1}`,
            label: defaultImageProviderLabel(p, i)
          })),
        defaultImageProviderId: settingsDraft.defaultImageProviderId,
        visualPresetPrefs: settingsDraft.visualPresetPrefs,
        extensions: settingsDraft.extensions.filter((e) => e.url.trim()),
        skillsRepoUrl: settingsDraft.skillsRepoUrl,
        autoPublish: settingsDraft.autoPublish
      };

      if (sanitized.defaultImageProviderId &&
          !sanitized.imageProviders.some((provider) => provider.id === sanitized.defaultImageProviderId)) {
        setError("默认出图连接未保存在连接列表中，请重新选择默认连接。");
        return;
      }

      await getWorkbenchApi().saveSettings(sanitized);
      const next = await refreshBootstrap(selectedProjectId);
      setTranslationProviderId(initialProviderId(next.settings));
      setVisualProviderId(initialImageProviderId(next.settings));
      if (next.settings.projectRoot.trim()) {
        setActiveModule("content-creation");
      }
      showToast("设置已保存");
    });
  }

  async function handleCreateProject() {
    await withBusy("正在创建内容", async () => {
      const project = await getWorkbenchApi().createProject({
        name: newProjectName,
        primaryLanguage: "zh-CN"
      });
      await refreshBootstrap(project.id);
      setSelectedProjectId(project.id);
      try { await setConversationDirectoryHidden(project.path, false); }
      catch (error) { setError(`项目已创建，但会话目录显示状态未更新：${humanizeErrorMessage(error instanceof Error ? error.message : String(error))}`); }
      showToast(`「${newProjectName}」已创建`);
    });
  }

  async function handleCreateGroup(name: string) {
    const nextName = name.trim();
    if (!nextName) return;
    await withBusy("正在创建分类", async () => {
      const group = await getWorkbenchApi().createProjectGroup({ name: nextName });
      setGroups((current) => [...current, group]);
      showToast(`分类「${nextName}」已创建`);
    });
  }

  async function handleRenameGroup(id: string, name: string) {
    const nextName = name.trim();
    if (!nextName) return;
    await withBusy("正在重命名分类", async () => {
      await getWorkbenchApi().renameProjectGroup({ id, name: nextName });
      setGroups((current) =>
        current.map((group) => (group.id === id ? { ...group, name: nextName } : group))
      );
      showToast("分类已重命名");
    });
  }

  async function handleDeleteGroup(id: string) {
    await withBusy("正在删除分类", async () => {
      await getWorkbenchApi().deleteProjectGroup({ id });
      setGroups((current) => current.filter((group) => group.id !== id));
      updateBootstrapProjects((projects) =>
        projects.map((project) =>
          project.groupId === id ? { ...project, groupId: null } : project
        )
      );
      showToast("分类已删除");
    });
  }

  async function handleMoveToGroup(projectId: string, groupId: string | null) {
    await withBusy("正在移动项目", async () => {
      await getWorkbenchApi().moveProjectToGroup({ projectId, groupId });
      updateBootstrapProjects((projects) =>
        projects.map((project) =>
          project.id === projectId ? { ...project, groupId } : project
        )
      );
      showToast(groupId ? "项目已移动到分类" : "项目已移到未分类");
    });
  }

  async function handlePickProjectDirectory() {
    const picked = await getWorkbenchApi().pickProjectDirectory();
    if (!picked) return;
    setSettingsDraft((current) => ({ ...current, projectRoot: picked.path }));
  }

  async function addPickedWorkspaceDirectory(): Promise<string | null> {
    const picked = await getWorkbenchApi().pickProjectDirectory();
    if (!picked) return null;
    setWorkspaceDirectories(await getWorkbenchApi().addWorkspaceDirectory({ cwd: picked.path }));
    await setConversationDirectoryHidden(picked.path, false);
    showToast("文件夹已登记，可在会话中选择工作目录");
    return picked.path;
  }

  async function handleAddWorkspaceDirectory() {
    await withBusy("正在添加已有文件夹", addPickedWorkspaceDirectory);
  }

  async function handleRemoveWorkspaceDirectory(cwd: string) {
    await withBusy("正在移出目录登记", async () => {
      if (workspaceDirectories.some((directory) => directory.cwd === cwd)) {
        setWorkspaceDirectories(await getWorkbenchApi().removeWorkspaceDirectory({ cwd }));
      }
      await setConversationDirectoryHidden(cwd, true);
      showToast("已移出列表，本地文件夹保留");
    });
  }

  function openProjectFolder(cwd: string) {
    setOpenConversation({ requestId: crypto.randomUUID(), threadId: "", cwd });
    setActiveModule("conversation");
  }

  function handleSelectProjectFolder(projectId: string) {
    const project = bootstrap?.projects.find((entry) => entry.id === projectId && entry.status !== "missing");
    if (!project) return;
    setSelectedProjectId(projectId);
    setSelectedCwd(project.path);
    openProjectFolder(project.path);
  }

  function handleSelectWorkspaceFolder(cwd: string) {
    if (workspaceDirectories.some((entry) => entry.cwd === cwd && entry.status !== "available")) return;
    setSelectedProjectId("");
    setSelectedCwd(cwd);
    openProjectFolder(cwd);
  }

  async function handleRevealWorkspaceFolder(cwd: string) {
    await withBusy("正在打开项目位置", async () => {
      await getWorkbenchApi().revealPath(cwd);
      showToast("已打开项目位置");
    });
  }

  async function setConversationDirectoryHidden(cwd: string, hidden: boolean) {
    const current = await conversationApi.preferences();
    const hiddenCwds = hidden ? [...new Set([...(current.hiddenCwds ?? []), cwd])] : (current.hiddenCwds ?? []).filter((entry) => entry !== cwd);
    await conversationApi.savePreferences({ ...current, hiddenCwds });
    window.dispatchEvent(new Event("workbench:conversation-directories-changed"));
  }

  async function handleRevealProject(projectId: string) {
    const project = bootstrap?.projects.find((item) => item.id === projectId);
    if (!project) return;
    await withBusy("正在打开项目位置", async () => {
      await getWorkbenchApi().revealPath(project.path);
      showToast("已打开项目位置");
    });
  }

  async function handleRemoveProject(projectId: string) {
    const currentProjects = bootstrap?.projects ?? [];
    const removedPath = currentProjects.find((project) => project.id === projectId)?.path;
    const remainingProjects = currentProjects.filter((project) => project.id !== projectId);
    const nextSelectedProjectId =
      projectId === selectedProjectId ? (remainingProjects[0]?.id ?? "") : selectedProjectId;

    await withBusy("正在移除项目", async () => {
      const result = await getWorkbenchApi().removeProject({ projectId });
      const next = await refreshBootstrap(nextSelectedProjectId);
      if (nextSelectedProjectId === "") {
        await hydrateProjectPreview("", next);
      }
      if (removedPath) try { await setConversationDirectoryHidden(removedPath, true); }
      catch (error) { setError(`项目已移出，但会话目录显示状态未更新：${humanizeErrorMessage(error instanceof Error ? error.message : String(error))}`); }
      showToast(`「${result.removedProject.name}」已从列表移除`);
    });
  }

  async function handleDeleteProject(projectId: string) {
    const currentProjects = bootstrap?.projects ?? [];
    const removedPath = currentProjects.find((project) => project.id === projectId)?.path;
    const remainingProjects = currentProjects.filter((project) => project.id !== projectId);
    const nextSelectedProjectId =
      projectId === selectedProjectId ? (remainingProjects[0]?.id ?? "") : selectedProjectId;

    await withBusy("正在删除项目", async () => {
      const result = await getWorkbenchApi().deleteProject({ projectId });
      const next = await refreshBootstrap(nextSelectedProjectId);
      if (nextSelectedProjectId === "") {
        await hydrateProjectPreview("", next);
      }
      if (removedPath) try { await setConversationDirectoryHidden(removedPath, true); }
      catch (error) { setError(`项目已移到废纸篓，但会话目录显示状态未更新：${humanizeErrorMessage(error instanceof Error ? error.message : String(error))}`); }
      showToast(`「${result.deletedProject.name}」已删除，文件夹已移到废纸篓`);
    });
  }

  function applyProviderPreset(
    template: "openai-compatible" | "claude-cli" | "codex-cli" | "volcano-ark"
  ) {
    let nextProvider: ProviderSecretConfig;
    if (template === "claude-cli") {
      nextProvider = {
        id: createDraftProviderId(),
        kind: "claude-cli",
        label: "Claude 本机订阅",
        model: "sonnet",
      };
    } else if (template === "codex-cli") {
      nextProvider = {
        id: createDraftProviderId(),
        kind: "codex-cli",
        label: "Codex 本机订阅",
        model: "",
      };
    } else {
      nextProvider = {
        ...buildProviderPreset(template, 0),
        id: createDraftProviderId()
      };
    }
    setSettingsDraft((current) => {
      const nextProviders = [...current.providers];
      nextProviders[0] = nextProvider;
      return { ...current, providers: nextProviders };
    });
    setTranslationProviderId(nextProvider.id);
    setActiveSettingsSection("llm");
  }

  function applyImageProviderPreset(
    template: "openai-compatible" | "volcano-ark" | "codex-cli"
  ) {
    const nextProvider: ImageProviderSecretConfig =
      template === "codex-cli"
        ? {
            id: createDraftImageProviderId(),
            kind: "codex-cli",
            label: "Codex 本机订阅",
            model: ""
          }
        : {
            ...buildImageProviderPreset(template, 0),
            id: createDraftImageProviderId()
          };
    setSettingsDraft((current) => {
      const nextProviders = [...current.imageProviders];
      nextProviders[0] = nextProvider;
      return { ...current, imageProviders: nextProviders };
    });
    setVisualProviderId(nextProvider.id);
    setActiveSettingsSection("image");
  }

  async function handleCompressImage() {
    if (!visualImagePath) return;
    await withBusy("正在压缩图片...", async () => {
      const result = await getWorkbenchApi().compressImage({ imagePath: visualImagePath });
      const saved = Math.round((1 - result.compressedSize / result.originalSize) * 100);
      setVisualImagePath(result.outputPath);
      showToast(`压缩完成，节省 ${saved}%`);
    });
  }

  async function handleGenerateSettingsTestImage() {
    const providerId = visualProviderId || settingsDraft.imageProviders[0]?.id;
    if (!providerId) {
      setError("请先连接一个出图服务。");
      return;
    }
    const result = await withBusy("正在生成测试图", () =>
      getWorkbenchApi().generateTestImage({ providerId, prompt: settingsTestPrompt })
    );
    setSettingsTestImagePath(result.outputPath);
  }

  function updateProvider(index: number, patch: Partial<ProviderSecretConfig>) {
    setSettingsDraft((current) => ({
      ...current,
      providers: current.providers.map((p, i) => (i === index ? { ...p, ...patch } : p))
    }));
  }

  function updateImageProvider(index: number, patch: Partial<ImageProviderSecretConfig>) {
    setSettingsDraft((current) => ({
      ...current,
      imageProviders: current.imageProviders.map((p, i) => (i === index ? { ...p, ...patch } : p))
    }));
  }

  function removeProvider(index: number) {
    setSettingsDraft((current) => ({
      ...current,
      providers: current.providers.filter((_, i) => i !== index)
    }));
  }

  function removeImageProvider(index: number) {
    setSettingsDraft((current) => {
      const removed = current.imageProviders[index];
      const imageProviders = current.imageProviders.filter((_, i) => i !== index);
      return {
        ...current,
        imageProviders,
        defaultImageProviderId: removed?.id === current.defaultImageProviderId
          ? imageProviders[0]?.id : current.defaultImageProviderId
      };
    });
  }

  const usesLocalCodex = !managedCodex && Boolean(bootstrap?.settings.providers.some((provider) => provider.kind === "codex-cli") ||
    bootstrap?.settings.imageProviders.some((provider) => provider.kind === "codex-cli"));
  const defaultDeepSeek=aiProviders?.defaultProvider==='deepseek';
  const remoteTextReady = managedCodex ? defaultDeepSeek ? !aiProvidersDisconnected && aiProviders.providers.find(p=>p.id==='deepseek')?.state==='ready' : codexAccount.status?.state === "ready" && !codexAccount.disconnected && validPreference(codexAccount.status) : Boolean(bootstrap?.environment.providers.items.some((provider) => provider.kind !== "codex-cli" && provider.hasCredential));
  const remoteImageReady = managedCodex ? codexAccount.status?.imageGeneration === "available" && codexAccount.status.state === "ready" && !codexAccount.disconnected : Boolean(bootstrap?.environment.imageProviders.items.some((provider) => provider.kind !== "codex-cli" && provider.hasCredential));
  const accountPending = managedCodex && !defaultDeepSeek && codexAccount.status === null && !codexAccount.disconnected;
  const accountNeedsLogin = codexAccount.status?.state === "signed-out" || codexAccount.status?.state === "logging-in";

  // splash screen
  if (loading) {
    return (
      <div className="splash-screen">
        <div className="splash-card">
          <img className="splash-logo" src="/branding/app-icon.png" alt="工作台" />
          <h1 className="splash-title">工作台</h1>
          <div className="splash-loader">
            <span /><span /><span />
          </div>
        </div>
      </div>
    );
  }

  if (!bootstrap) {
    return <div className="splash-screen"><div className="splash-card">
      <img className="splash-logo" src="/branding/app-icon.png" alt="工作台" />
      <h1 className="splash-title">工作台暂时无法连接</h1>
      <p role="alert">{error || "启动信息未加载，请确认工作台后台已启动。"}</p>
      <button onClick={() => {
        setLoading(true);
        setError("");
        void refreshBootstrap().catch((cause: unknown) => {
          setError(humanizeErrorMessage(cause instanceof Error ? cause.message : String(cause)));
        }).finally(() => setLoading(false));
      }}>重试连接</button>
    </div></div>;
  }

  // ── 渲染 ────────────────────────────────────────────────────────

  return (
    <RuntimeComponentsProvider onOpenSettings={() => { setPreparationRequest(crypto.randomUUID()); setActiveSettingsSection("workspace"); setActiveModule("settings"); }}><div className="app-shell-v2">
      {/* ── 左侧导航 ── */}
      <nav className="nav-rail">
        <div className="nav-rail__toolbar"><strong>工作台</strong></div>
        {/* 功能分组 */}
        <div className="nav-rail__groups">
          <p className="nav-rail__section-label">功能</p>

          <div className="nav-rail__group">
          {/* 会话是默认工作入口；导入仍可从内容做图进入。 */}
          <button
            className={`nav-rail__group-btn${activeModule === "conversation" ? " is-active" : ""}`}
            onClick={() => { setConversationSourcePath(""); setActiveModule("conversation"); }}
          >
            <ModuleIcon kind="conversation" />
            <span className="nav-rail__group-label">AI 对话</span>
          </button>
          </div>

          {SIDEBAR_GROUPS.map(group => {
            const visible = group.filter(([id]) => !hiddenSidebarModules.has(id));
            if (!visible.length) return null;
            return <div key={group[0][0]} className="nav-rail__group">
              {visible.map(([id, icon]) => {
                const className = `nav-rail__group-btn${activeModule === id ? " is-active" : ""}`;
                if (id === "content-creation") {
                  const expanded = activeModule === id && visualToolsExpanded;
                  return <div key={id} className="cc-sidebar__section">
                    <button type="button" className={className} aria-expanded={expanded} aria-controls="visual-tool-navigation" onClick={sidebarActions[id]}>
                      <ModuleIcon kind={icon} /><span className="nav-rail__group-label">{SIDEBAR_MODULES[id]}</span><span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
                    </button>
                    {expanded && <div id="visual-tool-navigation" className="cc-sidebar__tools" role="group" aria-label="图类选择">
                      {CONTENT_CREATION_TOOLS.map(option => <button key={option.kind} type="button" className={`cc-tool-card${visualKind === option.kind ? " is-active" : ""}`} aria-pressed={visualKind === option.kind} onClick={() => selectVisualTool(option.kind)}><span className="cc-tool-card__name">{option.name}</span></button>)}
                    </div>}
                  </div>;
                }
                return <button key={id} type="button" className={className} onClick={sidebarActions[id]}>
                  <ModuleIcon kind={icon} /><span className="nav-rail__group-label">{SIDEBAR_MODULES[id]}</span>
                </button>;
              })}
            </div>;
          })}

        </div>

        {/* 底部：连接状态 + 设置 */}
        <div className="nav-rail__footer">
          <div
            className="nav-rail__connection-dots"
            title={managedCodex ? `账号${remoteTextReady ? "已连接" : "尚未连接"}；图片生成${remoteImageReady ? "可用" : "尚未验证"}` : "显示已保存的 AI 服务配置；实际可用性以运行结果为准。"}
          >
            <span
              className={`nav-rail__dot${remoteTextReady || remoteImageReady ? " is-on" : ""}`}
              aria-hidden="true"
            />
            <span className="nav-rail__dot-label">
              {managedCodex ? remoteTextReady ? "AI 已连接" : accountPending ? "正在连接…" : "AI 未连接" : remoteTextReady || remoteImageReady ? "AI 已配置" : usesLocalCodex ? "使用本机 Codex" : "AI 未配置"}
            </span>
          </div>
          <button
            className={`nav-rail__group-btn nav-rail__settings-btn${activeModule === "settings" ? " is-active" : ""}`}
            onClick={() => { setIntegrationSettingsRequested(undefined); setKnowledgeSettingsRequested(false); setActiveModule("settings"); }}
            title="设置"
          >
            <ModuleIcon kind="settings" />
            <span className="nav-rail__group-label">设置</span>
          </button>
        </div>
      </nav>

      {knowledgeDialog && <WorkbenchModal label={knowledgeDialog === "capture" ? "记录信息" : knowledgeDialog === "save" ? "保存到知识库" : "审阅知识整理建议"} onClose={() => { setKnowledgeDialog(null); setKnowledgeMaintenanceHandoff(null); setKnowledgeCaptureSeed(null); }}>
        {knowledgeDialog === "capture" && <KnowledgeCapturePanel key={knowledgeCaptureSeed?.id ?? outcomeCapture?.id ?? "manual"} initialText={knowledgeCaptureSeed?.text ?? outcomeCapture?.markdown} initialSource={knowledgeCaptureSeed ? '知识库阅读会话；引用选文仅作资料' : outcomeCapture ? `任务 ${outcomeCapture.taskId}，执行轮次 ${outcomeCapture.generation}，成品 ${outcomeCapture.contentId}` : undefined} initialCwd={knowledgeCaptureSeed?.cwd ?? outcomeCapture?.cwd} directories={[...new Set([...workspaceDirectories.map(value => value.cwd), ...(bootstrap?.projects.filter(value => value.status !== "missing").map(value => value.path) ?? []), ...(knowledgeCaptureSeed ? [knowledgeCaptureSeed.cwd] : [])])]} onPreparation={value => { setKnowledgePreparation(value); setKnowledgeDialog(null); setKnowledgeCaptureSeed(null); setActiveModule("conversation"); }} />}
        {knowledgeDialog === "intake" && <KnowledgeIntakePanel key={knowledgeCaptureSeed?.id ?? "intake"} initialText={knowledgeCaptureSeed?.text} projectId={(knowledgeIntakeHandoff?.projectId ?? business.knowledge.projectId)} cwd={[...(bootstrap?.projects ?? []), ...Object.values(bootstrap?.businessWorkspaces ?? {})].find((project) => project.id === (knowledgeIntakeHandoff?.projectId ?? business.knowledge.projectId))?.path ?? ""} handoff={knowledgeIntakeHandoff} onHandoffConsumed={() => setKnowledgeIntakeHandoff(null)} onPreparation={value => { setKnowledgePreparation(value); setKnowledgeCaptureSeed(null); setKnowledgeDialog(null); setActiveModule("conversation"); }} onContinueSave={(value) => { setKnowledgeSaveHandoff(value); setKnowledgeDialog("save"); }} />}
        {knowledgeDialog === "ingest" && <KnowledgeIngestPanel projectId={(knowledgeIngestHandoff?.projectId ?? business.knowledge.projectId)} cwd={[...(bootstrap?.projects ?? []), ...Object.values(bootstrap?.businessWorkspaces ?? {})].find((project) => project.id === (knowledgeIngestHandoff?.projectId ?? business.knowledge.projectId))?.path ?? ""} handoff={knowledgeIngestHandoff} onHandoffConsumed={() => setKnowledgeIngestHandoff(null)} onPreparation={value => { setKnowledgePreparation(value); setKnowledgeDialog(null); setActiveModule("conversation"); }} />}
        {knowledgeDialog === "publication" && <KnowledgePublicationPanel projectId={knowledgeMaintenanceHandoff?.projectId ?? business.knowledge.projectId} preparedPreview={knowledgeMaintenanceHandoff?.preview} onReturnRevision={() => { setKnowledgeMaintenanceHandoff(null); setKnowledgeDialog(null); setActiveModule("conversation"); }} />}
        {knowledgeDialog === "profile" && <KnowledgeProfilePanel projectId={knowledgeMaintenanceHandoff?.projectId ?? business.knowledge.projectId} preparedPreview={knowledgeMaintenanceHandoff?.preview} onReturnRevision={() => { setKnowledgeMaintenanceHandoff(null); setKnowledgeDialog(null); setActiveModule("conversation"); }} />}
        {knowledgeDialog === "save" && <KnowledgeSavePanel projectId={knowledgeSaveHandoff?.projectId ?? business.knowledge.projectId} handoff={knowledgeSaveHandoff} onHandoffConsumed={() => setKnowledgeSaveHandoff(null)} onPreparation={value => { setKnowledgePreparation(value); setKnowledgeDialog(null); setActiveModule("conversation"); }} />}
      </WorkbenchModal>}

      {/* ── 主内容区 ── */}
      <main className="main-stage">
        {bootstrap.businessWorkspaceError && activeModule !== "conversation" && <p className="research-notice" role="alert">业务资料暂不可用：{bootstrap.businessWorkspaceError}。AI 会话仍可使用。</p>}
        {/* 全局提示 */}
        {toast && <div className="toast-message">{toast}</div>}
        <WechatChatImportNotice onOpen={(threadId, cwd) => { setOpenConversation({ requestId: crypto.randomUUID(), threadId, cwd }); setActiveModule('conversation'); }} />
        {managedCodex && <ConversationRecovery onOpen={(threadId, cwd) => {
          setOpenConversation({ requestId: crypto.randomUUID(), threadId, cwd });
          setActiveModule("conversation");
        }} />}
        {busyLabel && <div className="busy-banner">{busyLabel}</div>}
        {error && (
          <div className="error-banner">
            <span>{error}</span>
            <button className="error-dismiss" onClick={() => setError("")}>✕</button>
          </div>
        )}

          {managedCodex && !accountPending && ["conversation", "content-creation", "ai-image"].includes(activeModule) &&
            !remoteTextReady && (
              <div role="status" className="studio-settings-status">
                <span>{defaultDeepSeek ? '请在 AI 服务中配置并测试 DeepSeek 连接。本地工具仍可使用。' : codexAccount.disconnected ? "账号连接中断，请刷新状态。" : codexAccount.status?.state === "ready" ? "请先选择模型和思考强度，再使用 AI。" : accountNeedsLogin ? "请先登录 ChatGPT，再使用 AI。本地工具仍可使用。" : codexAccount.status?.error || "账号状态暂不可用，请刷新状态。"}</span>
                <button className="ghost-button" onClick={() => { setIntegrationSettingsRequested(undefined); setKnowledgeSettingsRequested(false); setActiveModule("settings"); setActiveSettingsSection("llm"); }}>设置账号</button>
              </div>
            )}

        {/* ── 页面内容 ── */}
        <div className="main-stage__content" style={{ display: activeModule === "conversation" ? undefined : "none" }}>
          <ConversationModule onReviewPipelineTopic={value => { setPipelineKnowledgeDraft(value); setKnowledgeVisited(true); setActiveModule("knowledge"); }} onCaptureOutcome={record => { setOutcomeCapture(record); openCapture(record.markdown, record.cwd); }} onAddWorkspaceDirectory={addPickedWorkspaceDirectory} onReviewKnowledgeMaintenance={value => { setKnowledgeMaintenanceHandoff(value); setKnowledgeDialog(value.workflow); }} onContinueKnowledgeSave={value => { setKnowledgeSaveHandoff(value); setKnowledgeDialog("save"); }} insertTextRequest={sourceInsertRequest} openThreadRequest={openConversation} onThreadRequestConsumed={() => setOpenConversation(null)} active={activeModule === "conversation"} bootstrap={bootstrap} workspaceDirectories={workspaceDirectories} selectedProjectId={selectedProjectId} onCwdChange={onConversationCwdChange} initialSourcePath={conversationSourcePath} skillConfigurationRevision={skillConfigurationRevision} preparationHandoff={knowledgePreparation} onPreparationConsumed={(requestId) => setKnowledgePreparation((current) => current?.requestId === requestId ? null : current)} onActivate={() => setActiveModule("conversation")} onSelectProject={setSelectedProjectId} onPrepareKnowledge={kind => { setKnowledgeIngestHandoff(null); setKnowledgeIntakeHandoff(null); setKnowledgeDialog(kind); }} onReviewKnowledgeIntake={(value) => { setKnowledgeIntakeHandoff(value); setKnowledgeDialog("intake"); }} onReviewKnowledgeIngest={(value) => { setKnowledgeIngestHandoff(value); setKnowledgeDialog("ingest"); }} />
        </div>
        <div className="main-stage__content" style={{ display: activeModule === "content-creation" ? undefined : "none" }}><NativeWorkflowModule kind="visual" toolOptions={CONTENT_CREATION_TOOLS.map(option => ({ value: option.kind, label: option.name }))} onToolChange={value => selectVisualTool(value as VisualKind)} historyHandoff={workflowHistory} onHistoryConsumed={() => setWorkflowHistory(null)} tool={visualKind} bootstrap={business.creation.bootstrap} workspaceDirectories={business.creation.workspaceDirectories} selectedProjectId={business.creation.projectId} active={activeModule === "content-creation"} /></div>
        {visitedIntegrations.rongjing && <div className="main-stage__content" hidden={activeModule !== "rongjing"} style={{ display: activeModule === "rongjing" ? undefined : "none" }}><RongjingModule active={activeModule === "rongjing"} projectId={business.rongjing.projectId || null} onOpenSettings={() => { setIntegrationSettingsRequested("rongjing"); setActiveModule("settings"); }} /></div>}
        {visitedIntegrations.zhifa && <div className="main-stage__content" hidden={activeModule !== "zhifa"} style={{ display: activeModule === "zhifa" ? undefined : "none" }}><ZhifaModule projectId={business.publishing.projectId || null} conversation={{ ...business.publishing, selectedProjectId: business.publishing.projectId, skillConfigurationRevision, active: activeModule === 'zhifa', onSelectProject: keepBusinessWorkspace }} onOpenLegacySettings={() => { setIntegrationSettingsRequested('zhifa'); setActiveModule('settings'); }} onOpenSettings={() => { setIntegrationSettingsRequested('publishing'); setActiveModule('settings'); }} /></div>}
        {videoVisited && <div className="main-stage__content" hidden={activeModule !== 'video'} style={{ display: activeModule === 'video' ? undefined : 'none' }}><VideoModule projectId={business.video.projectId} active={activeModule === 'video'} conversationContext={{bootstrap:business.video.bootstrap,workspaceDirectories:business.video.workspaceDirectories,skillConfigurationRevision,onSelectProject:keepBusinessWorkspace,onResearch:()=>{setResearchVisited(true);setActiveModule('research');}}} /></div>}
        {researchVisited && <div className="main-stage__content" hidden={activeModule !== "research"} style={{ display: activeModule === "research" ? undefined : "none" }}><SocialResearchModule active={activeModule === "research"} projects={business.research.bootstrap?.projects ?? []} projectId={business.research.projectId} feedbackProjectId={business.feedback.projectId} bootstrap={business.research.bootstrap!} workspaceDirectories={business.research.workspaceDirectories} skillConfigurationRevision={skillConfigurationRevision} onSelectProject={keepBusinessWorkspace} /></div>}
        {visitedIntegrations.products && <div className="main-stage__content" hidden={activeModule !== "products"} style={{ display: activeModule === "products" ? undefined : "none" }}><XiaohongshuProductModule bootstrap={business.products.bootstrap} workspaceDirectories={business.products.workspaceDirectories} selectedProjectId={business.products.projectId} skillConfigurationRevision={skillConfigurationRevision} active={activeModule === "products"} onSelectProject={keepBusinessWorkspace} onOpenSettings={() => { setIntegrationSettingsRequested("products"); setActiveModule("settings"); }} /></div>}
        {mobileDouyinVisited&&<div className="main-stage__content" hidden={activeModule!=='mobile-douyin'} style={{display:activeModule==='mobile-douyin'?undefined:'none'}}><MobileDouyinModule bootstrap={business.mobile.bootstrap} workspaceDirectories={business.mobile.workspaceDirectories} selectedProjectId={business.mobile.projectId} skillConfigurationRevision={skillConfigurationRevision} active={activeModule==='mobile-douyin'} onSelectProject={keepBusinessWorkspace}/></div>}
        {knowledgeVisited && <div className="main-stage__content" hidden={activeModule !== 'knowledge'} style={{ display: activeModule === 'knowledge' ? undefined : 'none' }}><KnowledgeContentModule onKnowledgeRequest={handleKnowledgeRequest} onRadarPreparation={value => { setKnowledgePreparation(value); setActiveModule("conversation"); }} pipelineDraft={pipelineKnowledgeDraft} onPipelineDraftConsumed={requestId => setPipelineKnowledgeDraft(current => current?.requestId === requestId ? null : current)} onReviewPipelineTopic={value => setPipelineKnowledgeDraft(value)} onContinueKnowledgeSave={value => { setKnowledgeSaveHandoff(value); setKnowledgeDialog("save"); }} onMaintenance={workflow => { setKnowledgeMaintenanceHandoff(null); setKnowledgeDialog(workflow); }} onSourceHandoff={prepareSourceHandoff} onCapture={() => { setOutcomeCapture(null); openCapture(); }} onSettings={() => { setIntegrationSettingsRequested(undefined); setKnowledgeSettingsRequested(true); setActiveModule('settings'); }} bootstrap={business.knowledge.bootstrap} workspaceDirectories={business.knowledge.workspaceDirectories} selectedProjectId={business.knowledge.projectId} skillConfigurationRevision={skillConfigurationRevision} active={activeModule === 'knowledge'} onSelectProject={keepBusinessWorkspace} /></div>}
        <div className="main-stage__content" key={activeModule} style={{ display: ["conversation", "content-creation", "video", "rongjing", "zhifa", "research", "products", "mobile-douyin", "knowledge"].includes(activeModule) ? "none" : undefined }}>
          {activeModule === "skills" && <SkillsModule bootstrap={business.creation.bootstrap} workspaceDirectories={business.creation.workspaceDirectories} selectedProjectId={business.creation.projectId} skillConfigurationRevision={skillConfigurationRevision} onSkillConfigurationChanged={() => setSkillConfigurationRevision((value) => value + 1)} />}

          {/* 内容导入：补齐 P4-5 误删的入口 */}
          {activeModule === "ingest" && (
            <ImportModule
              bootstrap={bootstrap}
              selectedProjectId={selectedProjectId}
              onShowToast={showToast}
              onError={(msg) => setError(humanizeErrorMessage(msg))}
              onBusyChange={setBusyLabel}
              onImported={() => {
                pinnedHistory.current = null;
                setRestoredSourceText(null);
                setSourceMode("project");
                setHistoryNotice("");
                setHistoryRecordId("");
                setHistoryPptxPath("");
                void hydrateProjectPreview(selectedProjectId, bootstrap);
              }}
            />
          )}

          {/* 历史记录（P4-6 第二单，做实） */}
          {activeModule === "history" && (
            <HistoryModule
              bootstrap={bootstrap}
              selectedProjectId={selectedProjectId}
              onShowToast={showToast}
              onError={(msg) => setError(humanizeErrorMessage(msg))}
              onContinueEditing={openVisualHistory}
              onContinueContentEditing={async (item) => {
                if (isTauriRuntime()) {
                  const requestId = crypto.randomUUID();
                  const result = await projectContentApi.continueEditing(item, requestId);
                  if (!result.thread?.cwd || !result.thread.id || typeof result.draftState?.draft !== "string") throw new Error("原成品会话未准备完成。");
                  setConversationSourcePath("");
                  setOpenConversation({ requestId, threadId: result.thread.id, cwd: result.thread.cwd, draftState: result.draftState });
                  setActiveModule("conversation");
                  return;
                }
                const source = [...bootstrap.projects, ...Object.values(bootstrap.businessWorkspaces ?? {})].find(project => project.id === item.projectId && project.status !== "missing");
                if (!source) { setError("这份成品的保存目录暂不可用，请先恢复目录。"); return; }
                setOpenConversation({ requestId: crypto.randomUUID(), threadId: "", cwd: source.path });
                setConversationSourcePath(item.path);
                setActiveModule("conversation");
              }}
            />
          )}

          {/* AI 出图：纯 prompt，不读取项目文章 */}
          {activeModule === "ai-image" && (
            <AiImageModule
              bootstrap={bootstrap}
              selectedProjectId={selectedProjectId}
              onShowToast={showToast}
              onError={(msg) => setError(humanizeErrorMessage(msg))}
              onBusyChange={setBusyLabel}
            />
          )}

          {/* 发布（P4-4，做实） */}
          {activeModule === "publish-tools" && (
            <PublishToolsModule
              bootstrap={bootstrap}
              activeKind={publishPlatform}
              selectedProjectId={selectedProjectId}
              onShowToast={showToast}
              onError={(msg) => setError(humanizeErrorMessage(msg))}
            />
          )}

          {/* 设置 */}
          {activeModule === "settings" && (
            <SettingsModule
              preparationRequest={preparationRequest}
              initialIntegration={integrationSettingsRequested}
              conversation={{ ...business.publishing, selectedProjectId: business.publishing.projectId, skillConfigurationRevision, active: activeModule === 'settings', onSelectProject: keepBusinessWorkspace }}
              initialKnowledge={knowledgeSettingsRequested}
              onImportedConversation={(threadId, cwd) => { setOpenConversation({ requestId: crypto.randomUUID(), threadId, cwd }); setActiveModule("conversation"); }}
              accountStatus={codexAccount.status}
              accountDisconnected={codexAccount.disconnected}
              onRefreshAccount={codexAccount.refresh}
              bootstrap={bootstrap}
              sidebarNavigation={{ hiddenModules: hiddenSidebarModules, saving: Boolean(sidebarPending), error: sidebarError, onChange: handleSidebarVisibility }}
              selectedProjectId={selectedProjectId}
              selectedCwd={selectedCwd}
              newProjectName={newProjectName}
              onSelectProject={handleSelectProjectFolder}
              onNewProjectNameChange={setNewProjectName}
              onCreateProject={() => void handleCreateProject()}
              onRemoveProject={(projectId) => void handleRemoveProject(projectId)}
              workspaceDirectories={workspaceDirectories}
              onAddWorkspaceDirectory={() => void handleAddWorkspaceDirectory()}
              onRemoveWorkspaceDirectory={(cwd) => void handleRemoveWorkspaceDirectory(cwd)}
              onSelectWorkspaceDirectory={handleSelectWorkspaceFolder}
              onManageWorkspaceDirectory={(cwd) => void handleRevealWorkspaceFolder(cwd)}
              onDeleteProject={(projectId) => void handleDeleteProject(projectId)}
              onManageProject={(projectId) => void handleRevealProject(projectId)}
              settingsDraft={settingsDraft}
              activeSection={activeSettingsSection}
              selectedImageProvider={
                settingsDraft.imageProviders.find((p) => p.id === visualProviderId) ??
                settingsDraft.imageProviders[0] ??
                null
              }
              settingsTestPrompt={settingsTestPrompt}
              settingsTestImagePath={settingsTestImagePath}
              onSectionChange={setActiveSettingsSection}
              onSettingsChange={setSettingsDraft}
              onPickProjectDirectory={() => handlePickProjectDirectory()}
              onApplyProviderPreset={applyProviderPreset}
              onApplyImageProviderPreset={applyImageProviderPreset}
              onProviderChange={updateProvider}
              onImageProviderChange={updateImageProvider}
              onAddProvider={() =>
                setSettingsDraft((current) => ({
                  ...current,
                  providers: [...current.providers, providerTemplate(current.providers.length + 1)]
                }))
              }
              onAddImageProvider={() =>
                setSettingsDraft((current) => ({
                  ...current,
                  imageProviders: [
                    ...current.imageProviders,
                    imageProviderTemplate(current.imageProviders.length + 1)
                  ]
                }))
              }
              onRemoveProvider={removeProvider}
              onRemoveImageProvider={removeImageProvider}
              onSaveSettings={() => void handleSaveSettings()}
              onSettingsTestPromptChange={setSettingsTestPrompt}
              onGenerateSettingsTestImage={() => void handleGenerateSettingsTestImage()}
              onOpenImageSettings={() => setActiveSettingsSection("image")}
              onOpenLlmSettings={() => setActiveSettingsSection("llm")}
            />
          )}
        </div>
      </main>
    </div></RuntimeComponentsProvider>
  );
}
