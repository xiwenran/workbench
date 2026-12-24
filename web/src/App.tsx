import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { switchWithTransition } from "./lib/motion.js";
import { businessWorkspaceContext, keepBusinessWorkspace } from "./lib/business-workspace-context.js";
import type { AppSettings } from "@core/types.js";
import { SIDEBAR_MODULES, type SidebarModule } from "@core/sidebar-navigation.js";
import type { BootstrapState, WorkspaceDirectory } from "./shared/contracts.js";
import { humanizeErrorMessage } from "./lib/helpers.js";
import { defaultSettingsDraft, EMPTY_SETTINGS } from "./lib/presets.js";
import { getWorkbenchApi, waitForWorkbenchApi } from "./lib/workbench-api.js";
import { conversationApi, OPEN_LINKED_CONVERSATION } from "./lib/conversation-api.js";
import { LOCAL_CLI_STATUS_LABEL, useLocalCliStatus, type LocalCliClientInfo, type LocalCliId } from "./lib/local-cli-api.js";
import { requestShortPopup, SHORT_POPUP_EVENT, type ShortPopupRequest } from "./components/WorkbenchSelect.js";
import { ConversationModule } from "./components/modules/ConversationModule.js";
import { ConversationRecovery } from "./components/ConversationRecovery.js";
import { RuntimeComponentsProvider } from "./components/RuntimeComponents.js";
import "./components/RuntimeComponents.css";
import { ModuleIcon } from "./components/ModuleIcon.js";
import type { SettingsNavSection } from "./components/modules/SettingsModule.js";

const SettingsModule = lazy(() => import("./components/modules/SettingsModule.js").then(m => ({ default: m.SettingsModule })));
const RongjingModule = lazy(() => import("./components/modules/RongjingModule.js").then(m => ({ default: m.RongjingModule })));
const ZhifaModule = lazy(() => import("./components/modules/ZhifaModule.js").then(m => ({ default: m.ZhifaModule })));
const SocialResearchModule = lazy(() => import("./components/modules/SocialResearchModule.js").then(m => ({ default: m.SocialResearchModule })));
const XiaohongshuProductModule = lazy(() => import("./components/modules/XiaohongshuProductModule.js").then(m => ({ default: m.XiaohongshuProductModule })));
import "./components/xiaohongshu-product.css";
import "./components/social-research.css";
import "./conversation.css";
import "./components/ConversationTimeline.css";
import "./settings.css";
import "./components/rongjing.css";
import "./components/zhifa.css";
import "./components/publishing-workspace.css";

const SIDEBAR_GROUPS = [
  [["rongjing", "collage"], ["zhifa", "clock"]],
  [["products", "products"], ["research", "research"]],
] as const satisfies ReadonlyArray<ReadonlyArray<readonly [SidebarModule, Parameters<typeof ModuleIcon>[0]["kind"]]>>;
const MODULE_ORDER: string[] = ["conversation", ...SIDEBAR_GROUPS.flatMap(group => group.map(([id]) => id)), "settings"];
const FALLBACK_CLI_CLIENTS: ReadonlyArray<Pick<LocalCliClientInfo, "id" | "label">> = [
  { id: "codex", label: "Codex" },
  { id: "agy", label: "Antigravity (AGY)" },
  { id: "grok", label: "Grok" },
];

function cliDotTone(status?: LocalCliClientInfo["status"]): string {
  if (status === "ready") return "is-ready";
  if (status === "needs_login" || status === "probe_timeout") return "is-needs-login";
  return "is-missing";
}

type AppModule = "conversation" | "rongjing" | "zhifa" | "products" | "research" | "settings";

export function App() {
  const [bootstrap, setBootstrap] = useState<BootstrapState | null>(null);
  const [workspaceDirectories, setWorkspaceDirectories] = useState<WorkspaceDirectory[]>([]);
  const publishServerMode = bootstrap?.publishServerMode === true;
  const localCli = useLocalCliStatus(!publishServerMode && Boolean(bootstrap));
  const [settingsDraft, setSettingsDraft] = useState<AppSettings>(defaultSettingsDraft(EMPTY_SETTINGS, ""));
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [selectedCwd, setSelectedCwd] = useState("");

  const business = useMemo(() => ({
    research: businessWorkspaceContext(bootstrap, "research"),
    feedback: businessWorkspaceContext(bootstrap, "feedback"),
    rongjing: businessWorkspaceContext(bootstrap, "rongjing"),
    publishing: businessWorkspaceContext(bootstrap, "publishing"),
    products: businessWorkspaceContext(bootstrap, "products"),
  }), [bootstrap]);

  const onConversationCwdChange = useCallback((cwd: string) => {
    setSelectedCwd(cwd);
    setSelectedProjectId(
      [...(bootstrap?.projects ?? []), ...Object.values(bootstrap?.businessWorkspaces ?? {})]
        .find(project => project.path === cwd && project.status !== "missing")?.id ?? "",
    );
  }, [bootstrap?.projects, bootstrap?.businessWorkspaces]);

  const [activeModule, setActiveModuleState] = useState<AppModule>("conversation");
  const activeModuleRef = useRef(activeModule);
  activeModuleRef.current = activeModule;
  const setActiveModule = useCallback((next: AppModule) => {
    const current = activeModuleRef.current;
    if (next === current) return;
    switchWithTransition(
      () => setActiveModuleState(next),
      MODULE_ORDER.indexOf(next) >= MODULE_ORDER.indexOf(current) ? 1 : -1,
    );
  }, []);

  const [researchVisited, setResearchVisited] = useState(false);
  const [settingsSectionRequested, setSettingsSectionRequested] = useState<SettingsNavSection | undefined>();
  const [integrationSettingsRequested, setIntegrationSettingsRequested] = useState<"rongjing" | "zhifa" | "products" | "publishing" | undefined>();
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
      const { hiddenSidebarModules: nextHidden } = await getWorkbenchApi().setSidebarVisibility(module, visible);
      setBootstrap(current => current && { ...current, settings: { ...current.settings, hiddenSidebarModules: nextHidden } });
    } catch (cause) {
      setSidebarError(`侧栏导航未保存。${humanizeErrorMessage(cause instanceof Error ? cause.message : String(cause))}`);
    } finally {
      sidebarSaving.current = false;
      setSidebarPending(null);
    }
  }

  function openIntegration(kind: "rongjing" | "zhifa" | "products") {
    setVisitedIntegrations(current => ({ ...current, [kind]: true }));
    setActiveModule(kind);
  }

  const sidebarActions: Record<SidebarModule, () => void> = {
    rongjing: () => openIntegration("rongjing"),
    zhifa: () => openIntegration("zhifa"),
    products: () => openIntegration("products"),
    research: () => {
      setResearchVisited(true);
      setActiveModule("research");
    },
  };

  const [openConversation, setOpenConversation] = useState<{ requestId: string; threadId: string; cwd: string } | null>(null);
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

  const [loading, setLoading] = useState(true);
  const [busyLabel, setBusyLabel] = useState("");
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const toastTimerRef = useRef<number | null>(null);
  const [newProjectName, setNewProjectName] = useState("新内容项目");
  const [preparationRequest, setPreparationRequest] = useState<string>();

  function showToast(msg: string) {
    setToast(msg);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast("");
      toastTimerRef.current = null;
    }, 2400);
  }

  useEffect(() => () => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
  }, []);

  async function refreshBootstrap(preferredProjectId?: string) {
    const workbenchApi = await waitForWorkbenchApi();
    const [next, directories] = await Promise.all([workbenchApi.bootstrap(), workbenchApi.listWorkspaceDirectories()]);
    setBootstrap(next);
    setWorkspaceDirectories(directories);
    setSettingsDraft(defaultSettingsDraft(next.settings, next.settings.projectRoot || ""));
    setSelectedProjectId(current => {
      const valid = next.projects.filter(project => project.status !== "missing");
      if (!preferredProjectId && !current && selectedCwd && !valid.some(project => project.path === selectedCwd)) return "";
      return valid.find(project => project.id === preferredProjectId)?.id
        ?? valid.find(project => project.id === current)?.id
        ?? valid.find(project => project.path === next.settings.projectRoot)?.id
        ?? valid[0]?.id ?? "";
    });
    return next;
  }

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        setLoading(true);
        const next = await refreshBootstrap();
        if (!active) return;
        if (next.publishServerMode === true) {
          setVisitedIntegrations(current => ({ ...current, zhifa: true }));
          setActiveModule("zhifa");
        } else if (!next.settings.projectRoot) {
          setSettingsSectionRequested("about");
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
        ...settingsDraft,
        projectRoot: settingsDraft.projectRoot.trim(),
        providers: [],
        imageProviders: [],
        extensions: (settingsDraft.extensions ?? []).filter(e => e.url.trim()),
      };
      await getWorkbenchApi().saveSettings(sanitized);
      await refreshBootstrap(selectedProjectId);
      showToast("设置已保存");
    });
  }

  async function setConversationDirectoryHidden(cwd: string, hidden: boolean) {
    const current = await conversationApi.preferences();
    const hiddenCwds = hidden
      ? [...new Set([...(current.hiddenCwds ?? []), cwd])]
      : (current.hiddenCwds ?? []).filter(entry => entry !== cwd);
    await conversationApi.savePreferences({ ...current, hiddenCwds });
    window.dispatchEvent(new Event("workbench:conversation-directories-changed"));
  }

  async function handleCreateProject() {
    await withBusy("正在创建项目", async () => {
      const project = await getWorkbenchApi().createProject({ name: newProjectName, primaryLanguage: "zh-CN" });
      await refreshBootstrap(project.id);
      setSelectedProjectId(project.id);
      try { await setConversationDirectoryHidden(project.path, false); }
      catch (cause) { setError(`项目已创建，但会话目录显示状态未更新：${humanizeErrorMessage(cause instanceof Error ? cause.message : String(cause))}`); }
      showToast(`「${newProjectName}」已创建`);
    });
  }

  async function handlePickProjectDirectory() {
    const picked = await getWorkbenchApi().pickProjectDirectory();
    if (!picked) return;
    setSettingsDraft(current => ({ ...current, projectRoot: picked.path }));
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
      if (workspaceDirectories.some(directory => directory.cwd === cwd)) {
        setWorkspaceDirectories(await getWorkbenchApi().removeWorkspaceDirectory({ cwd }));
      }
      await setConversationDirectoryHidden(cwd, true);
      showToast("已从侧栏移除，本地文件夹保留");
    });
  }

  async function handleRemoveSidebarDirectory(cwd: string) {
    const businessPaths = new Set(Object.values(bootstrap?.businessWorkspaces ?? {}).map(entry => entry.path));
    const matchedProject = !businessPaths.has(cwd)
      ? (bootstrap?.projects ?? []).find(entry => entry.path === cwd)
      : undefined;
    if (matchedProject) {
      await handleRemoveProject(matchedProject.id);
      return;
    }
    await handleRemoveWorkspaceDirectory(cwd);
  }

  function openProjectFolder(cwd: string) {
    setOpenConversation({ requestId: crypto.randomUUID(), threadId: "", cwd });
    setActiveModule("conversation");
  }

  function handleSelectProjectFolder(projectId: string) {
    const project = bootstrap?.projects.find(entry => entry.id === projectId && entry.status !== "missing");
    if (!project) return;
    setSelectedProjectId(projectId);
    setSelectedCwd(project.path);
    openProjectFolder(project.path);
  }

  function handleSelectWorkspaceFolder(cwd: string) {
    if (workspaceDirectories.some(entry => entry.cwd === cwd && entry.status !== "available")) return;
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

  async function handleRevealProject(projectId: string) {
    const project = bootstrap?.projects.find(item => item.id === projectId);
    if (!project) return;
    await withBusy("正在打开项目位置", async () => {
      await getWorkbenchApi().revealPath(project.path);
      showToast("已打开项目位置");
    });
  }

  async function handleRemoveProject(projectId: string) {
    const currentProjects = bootstrap?.projects ?? [];
    const removedPath = currentProjects.find(project => project.id === projectId)?.path;
    const remainingProjects = currentProjects.filter(project => project.id !== projectId);
    const nextSelectedProjectId = projectId === selectedProjectId ? (remainingProjects[0]?.id ?? "") : selectedProjectId;
    await withBusy("正在移除项目", async () => {
      const result = await getWorkbenchApi().removeProject({ projectId });
      await refreshBootstrap(nextSelectedProjectId);
      if (removedPath) {
        try { await setConversationDirectoryHidden(removedPath, true); }
        catch (cause) { setError(`项目已移出，但会话目录显示状态未更新：${humanizeErrorMessage(cause instanceof Error ? cause.message : String(cause))}`); }
      }
      showToast(`「${result.removedProject.name}」已从列表移除`);
    });
  }

  async function handleDeleteProject(projectId: string) {
    const currentProjects = bootstrap?.projects ?? [];
    const removedPath = currentProjects.find(project => project.id === projectId)?.path;
    const remainingProjects = currentProjects.filter(project => project.id !== projectId);
    const nextSelectedProjectId = projectId === selectedProjectId ? (remainingProjects[0]?.id ?? "") : selectedProjectId;
    await withBusy("正在删除项目", async () => {
      const result = await getWorkbenchApi().deleteProject({ projectId });
      await refreshBootstrap(nextSelectedProjectId);
      if (removedPath) {
        try { await setConversationDirectoryHidden(removedPath, true); }
        catch (cause) { setError(`项目已移到废纸篓，但会话目录显示状态未更新：${humanizeErrorMessage(cause instanceof Error ? cause.message : String(cause))}`); }
      }
      showToast(`「${result.deletedProject.name}」已删除，文件夹已移入废纸篓`);
    });
  }

  const cliReady = localCli.activeClient?.status === "ready";
  const cliFooterLabel = localCli.loading
    ? "正在检查 CLI…"
    : localCli.allNotInstalled
      ? "未检测到 CLI"
      : localCli.activeClient
        ? `${localCli.activeClient.label} ${LOCAL_CLI_STATUS_LABEL[localCli.activeClient.status]}`
        : "CLI 待检查";

  const [cliMenuOpen, setCliMenuOpen] = useState(false);
  const cliTriggerRef = useRef<HTMLButtonElement>(null);
  const cliMenuRef = useRef<HTMLElement>(null);
  const cliRestoreFocus = useRef(true);
  const [cliMenuPos, setCliMenuPos] = useState<CSSProperties>({ left: 10, bottom: 96, top: "auto", width: 256 });

  const placeCliMenu = useCallback(() => {
    const rect = cliTriggerRef.current?.getBoundingClientRect();
    const viewportWidth = Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1280;
    const viewportHeight = Number.isFinite(window.innerHeight) && window.innerHeight > 0 ? window.innerHeight : 800;
    const width = Math.min(256, viewportWidth - 20);
    if (!rect || !Number.isFinite(rect.left) || !Number.isFinite(rect.top)) {
      setCliMenuPos({ left: 10, bottom: 96, top: "auto", width });
      return;
    }
    const left = Math.max(10, Math.min(rect.left, viewportWidth - width - 10));
    const bottom = Math.max(10, viewportHeight - rect.top + 8);
    setCliMenuPos({ left, bottom, top: "auto", width });
  }, []);

  useEffect(() => {
    const coordinate = (event: Event) => {
      const next = (event as CustomEvent<ShortPopupRequest>).detail;
      if (next.trigger === cliTriggerRef.current) return;
      cliRestoreFocus.current = next.trigger === null && next.restoreFocus;
      setCliMenuOpen(false);
    };
    document.addEventListener(SHORT_POPUP_EVENT, coordinate);
    return () => document.removeEventListener(SHORT_POPUP_EVENT, coordinate);
  }, []);

  useEffect(() => {
    if (!cliMenuOpen) return;
    const close = () => requestShortPopup(null);
    const outside = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (cliMenuRef.current?.contains(target) || cliTriggerRef.current?.contains(target)) return;
      requestShortPopup(null, !target?.closest?.("button,input,textarea,select,summary,a,[tabindex]"));
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        requestShortPopup(null);
      }
    };
    window.addEventListener("resize", close);
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("resize", close);
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", escape);
      if (cliRestoreFocus.current && cliTriggerRef.current?.isConnected) {
        cliTriggerRef.current.focus({ preventScroll: true });
      }
    };
  }, [cliMenuOpen]);

  const cliMenuClients: ReadonlyArray<{ id: LocalCliId; label: string; status?: LocalCliClientInfo["status"]; version?: string | null }> =
    localCli.snapshot?.clients.length ? localCli.snapshot.clients : FALLBACK_CLI_CLIENTS;

  if (loading) {
    return (
      <div className="splash-screen">
        <div className="splash-card">
          <img className="splash-logo" src="/branding/app-icon.png" alt="业务工作台" />
          <h1 className="splash-title">业务工作台</h1>
          <div className="splash-loader"><span /><span /><span /></div>
        </div>
      </div>
    );
  }

  if (!bootstrap) {
    return (
      <div className="splash-screen">
        <div className="splash-card">
          <img className="splash-logo" src="/branding/app-icon.png" alt="业务工作台" />
          <h1 className="splash-title">业务工作台暂时无法连接</h1>
          <p role="alert">{error || "启动信息未加载，请确认工作台后台已启动。"}</p>
          <button
            type="button"
            onClick={() => {
              setLoading(true);
              setError("");
              void refreshBootstrap()
                .catch((cause: unknown) => setError(humanizeErrorMessage(cause instanceof Error ? cause.message : String(cause))))
                .finally(() => setLoading(false));
            }}
          >
            重试连接
          </button>
        </div>
      </div>
    );
  }

  if (publishServerMode) {
    const publishTitle = bootstrap.hostLabel ? `发布主机 · ${bootstrap.hostLabel}` : "发布主机";
    return (
      <div className="app-shell-v2">
        <nav className="nav-rail" aria-label="发布主机导航">
          <div className="nav-rail__toolbar"><strong>{publishTitle}</strong></div>
          <div className="nav-rail__groups">
            <p className="nav-rail__section-label">云端发布</p>
            <div className="nav-rail__group">
              <button
                type="button"
                className={`nav-rail__group-btn${activeModule === "zhifa" ? " is-active" : ""}`}
                onClick={() => openIntegration("zhifa")}
              >
                <ModuleIcon kind="clock" />
                <span className="nav-rail__group-label">{SIDEBAR_MODULES.zhifa}</span>
              </button>
            </div>
          </div>
          <div className="nav-rail__footer">
            <button
              type="button"
              className={`nav-rail__group-btn nav-rail__settings-btn${activeModule === "settings" ? " is-active" : ""}`}
              onClick={() => { setIntegrationSettingsRequested("publishing"); setActiveModule("settings"); }}
              title="发布设置"
            >
              <ModuleIcon kind="settings" />
              <span className="nav-rail__group-label">发布设置</span>
            </button>
          </div>
        </nav>
        <main className="main-stage">
          {toast && <div className="toast-message">{toast}</div>}
          {busyLabel && <div className="busy-banner">{busyLabel}</div>}
          {error && (
            <div className="error-banner">
              <span>{error}</span>
              <button type="button" className="error-dismiss" onClick={() => setError("")}>✕</button>
            </div>
          )}
          <Suspense fallback={null}>
            <div className="main-stage__content" hidden={activeModule !== "zhifa"} style={{ display: activeModule === "zhifa" ? undefined : "none" }}>
              <ZhifaModule
                projectId={business.publishing.projectId || null}
                onOpenLegacySettings={() => { setIntegrationSettingsRequested("zhifa"); setActiveModule("settings"); }}
                onOpenSettings={() => { setIntegrationSettingsRequested("publishing"); setActiveModule("settings"); }}
              />
            </div>
            {activeModule === "settings" && (
              <div className="main-stage__content" key="publish-settings">
                <SettingsModule
                  initialIntegration={integrationSettingsRequested}
                  bootstrap={bootstrap}
                  selectedProjectId={selectedProjectId}
                  selectedCwd={selectedCwd}
                  newProjectName={newProjectName}
                  onSelectProject={handleSelectProjectFolder}
                  onNewProjectNameChange={setNewProjectName}
                  onCreateProject={() => undefined}
                  onRemoveProject={() => undefined}
                  workspaceDirectories={[]}
                  onAddWorkspaceDirectory={() => undefined}
                  onRemoveWorkspaceDirectory={() => undefined}
                  onDeleteProject={() => undefined}
                  onManageProject={() => undefined}
                  settingsDraft={settingsDraft}
                  onSettingsChange={setSettingsDraft}
                  onPickProjectDirectory={async () => undefined}
                  onSaveSettings={() => undefined}
                />
              </div>
            )}
          </Suspense>
        </main>
      </div>
    );
  }

  return (
    <RuntimeComponentsProvider
      onOpenSettings={() => {
        setPreparationRequest(crypto.randomUUID());
        setSettingsSectionRequested("about");
        setActiveModule("settings");
      }}
    >
      <div className="app-shell-v2">
        <nav className="nav-rail" aria-label="主导航">
          <div className="nav-rail__toolbar"><strong>业务工作台</strong></div>
          <div className="nav-rail__groups">
            <p className="nav-rail__section-label">功能</p>

            <div className="nav-rail__group">
              <button
                type="button"
                className={`nav-rail__group-btn${activeModule === "conversation" ? " is-active" : ""}`}
                onClick={() => setActiveModule("conversation")}
              >
                <ModuleIcon kind="conversation" />
                <span className="nav-rail__group-label">AI 对话</span>
              </button>
            </div>

            {SIDEBAR_GROUPS.map(group => {
              const visible = group.filter(([id]) => !hiddenSidebarModules.has(id));
              if (!visible.length) return null;
              return (
                <div key={group[0][0]} className="nav-rail__group">
                  {visible.map(([id, icon]) => (
                    <button
                      key={id}
                      type="button"
                      className={`nav-rail__group-btn${activeModule === id ? " is-active" : ""}`}
                      onClick={sidebarActions[id]}
                    >
                      <ModuleIcon kind={icon} />
                      <span className="nav-rail__group-label">{SIDEBAR_MODULES[id]}</span>
                    </button>
                  ))}
                </div>
              );
            })}
          </div>

          <div className="nav-rail__footer">
            <button
              ref={cliTriggerRef}
              type="button"
              className="nav-rail__connection-dots"
              aria-haspopup="dialog"
              aria-expanded={cliMenuOpen}
              title="切换本机官方 CLI（Codex / Antigravity (AGY) / Grok）"
              onClick={() => {
                if (cliMenuOpen) {
                  requestShortPopup(null);
                  return;
                }
                placeCliMenu();
                requestShortPopup(cliTriggerRef.current, false);
                cliRestoreFocus.current = true;
                setCliMenuOpen(true);
              }}
            >
              <span className={`nav-rail__dot${cliReady ? " is-on" : ""}`} aria-hidden="true" />
              <span className="nav-rail__dot-label">{cliFooterLabel}</span>
              <svg className="nav-rail__cli-chevron" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m4 10 4-4 4 4" /></svg>
            </button>
            {cliMenuOpen && createPortal(
              <div className="workbench-choice-backdrop">
                <section
                  ref={cliMenuRef}
                  role="dialog"
                  tabIndex={-1}
                  aria-label="选择本机 AI 引擎"
                  className="workbench-choice workbench-choice--anchored nav-rail__cli-menu"
                  style={cliMenuPos}
                  onKeyDown={event => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      requestShortPopup(null);
                      return;
                    }
                    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                      const buttons = [...(cliMenuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
                      if (!buttons.length) return;
                      event.preventDefault();
                      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
                      buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
                    }
                  }}
                >
                  <div className="nav-rail__cli-menu-header">AI 引擎</div>
                  <div className="nav-rail__cli-menu-list" role="listbox" aria-label="本机官方 CLI 列表">
                    {cliMenuClients.map(client => {
                      const active = localCli.snapshot?.activeCli === client.id;
                      const statusText = client.status ? LOCAL_CLI_STATUS_LABEL[client.status] : "待检查";
                      return (
                        <button
                          key={client.id}
                          type="button"
                          role="option"
                          className="workbench-choice__option nav-rail__cli-option"
                          aria-selected={active}
                          disabled={localCli.refreshing || !localCli.snapshot}
                          onClick={() => {
                            void localCli.select({ cli: client.id });
                            cliRestoreFocus.current = true;
                            setCliMenuOpen(false);
                          }}
                        >
                          <span className="nav-rail__cli-option-main">
                            <span className={`local-cli-dot ${cliDotTone(client.status)}`} aria-hidden="true" />
                            <span className="nav-rail__cli-option-name">{client.label}</span>
                          </span>
                          <span className="nav-rail__cli-option-meta">
                            <span className={`nav-rail__cli-option-badge${client.status ? ` is-${client.status}` : ""}`}>{statusText}</span>
                            {active && <span className="nav-rail__cli-option-check" aria-hidden="true">✓</span>}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <div className="workbench-choice__footer nav-rail__cli-menu-footer">
                    <button
                      type="button"
                      className="nav-rail__cli-menu-action"
                      disabled={localCli.refreshing || localCli.loading}
                      onClick={() => void localCli.refresh(true)}
                    >
                      {localCli.refreshing ? "正在检查…" : "重新检查状态"}
                    </button>
                    <button
                      type="button"
                      className="nav-rail__cli-menu-action"
                      onClick={() => {
                        cliRestoreFocus.current = false;
                        setCliMenuOpen(false);
                        setIntegrationSettingsRequested(undefined);
                        setSettingsSectionRequested("ai");
                        setActiveModule("settings");
                      }}
                    >
                      AI 引擎设置…
                    </button>
                  </div>
                </section>
              </div>,
              document.body,
            )}
            <button
              type="button"
              className={`nav-rail__group-btn nav-rail__settings-btn${activeModule === "settings" ? " is-active" : ""}`}
              onClick={() => {
                setIntegrationSettingsRequested(undefined);
                setSettingsSectionRequested(undefined);
                setActiveModule("settings");
              }}
              title="设置"
            >
              <ModuleIcon kind="settings" />
              <span className="nav-rail__group-label">设置</span>
            </button>
          </div>
        </nav>

        <main className="main-stage">
          {bootstrap.businessWorkspaceError && activeModule !== "conversation" && (
            <p className="research-notice" role="alert">
              业务资料暂不可用：{bootstrap.businessWorkspaceError}。其余功能仍可使用。
            </p>
          )}
          {toast && <div className="toast-message">{toast}</div>}
          <ConversationRecovery
            onOpen={(threadId, cwd) => {
              setOpenConversation({ requestId: crypto.randomUUID(), threadId, cwd });
              setActiveModule("conversation");
            }}
          />
          {busyLabel && <div className="busy-banner">{busyLabel}</div>}
          {error && (
            <div className="error-banner">
              <span>{error}</span>
              <button type="button" className="error-dismiss" onClick={() => setError("")}>✕</button>
            </div>
          )}

          <Suspense fallback={null}>
            <div className="main-stage__content" style={{ display: activeModule === "conversation" ? undefined : "none" }}>
              <ConversationModule
                onAddWorkspaceDirectory={addPickedWorkspaceDirectory}
                onRemoveDirectory={handleRemoveSidebarDirectory}
                openThreadRequest={openConversation}
                onThreadRequestConsumed={() => setOpenConversation(null)}
                active={activeModule === "conversation"}
                bootstrap={bootstrap}
                workspaceDirectories={workspaceDirectories}
                selectedProjectId={selectedProjectId}
                onCwdChange={onConversationCwdChange}
                onActivate={() => setActiveModule("conversation")}
                onSelectProject={setSelectedProjectId}
              />
            </div>

            {visitedIntegrations.rongjing && (
              <div className="main-stage__content" hidden={activeModule !== "rongjing"} style={{ display: activeModule === "rongjing" ? undefined : "none" }}>
                <RongjingModule
                  active={activeModule === "rongjing"}
                  projectId={business.rongjing.projectId || null}
                  projectPath={business.rongjing.bootstrap?.projects.find(item => item.id === business.rongjing.projectId)?.path}
                  onOpenSettings={() => { setIntegrationSettingsRequested("rongjing"); setActiveModule("settings"); }}
                />
              </div>
            )}

            {visitedIntegrations.zhifa && (
              <div className="main-stage__content" hidden={activeModule !== "zhifa"} style={{ display: activeModule === "zhifa" ? undefined : "none" }}>
                <ZhifaModule
                  projectId={business.publishing.projectId || null}
                  conversation={{ ...business.publishing, selectedProjectId: business.publishing.projectId, skillConfigurationRevision: 0, active: activeModule === "zhifa", onSelectProject: keepBusinessWorkspace }}
                  onOpenLegacySettings={() => { setIntegrationSettingsRequested("zhifa"); setActiveModule("settings"); }}
                  onOpenSettings={() => { setIntegrationSettingsRequested("publishing"); setActiveModule("settings"); }}
                />
              </div>
            )}

            {visitedIntegrations.products && (
              <div className="main-stage__content" hidden={activeModule !== "products"} style={{ display: activeModule === "products" ? undefined : "none" }}>
                <XiaohongshuProductModule
                  bootstrap={business.products.bootstrap}
                  workspaceDirectories={business.products.workspaceDirectories}
                  selectedProjectId={business.products.projectId}
                  skillConfigurationRevision={0}
                  active={activeModule === "products"}
                  onSelectProject={keepBusinessWorkspace}
                  onOpenSettings={() => { setIntegrationSettingsRequested("products"); setActiveModule("settings"); }}
                />
              </div>
            )}

            {researchVisited && (
              <div className="main-stage__content" hidden={activeModule !== "research"} style={{ display: activeModule === "research" ? undefined : "none" }}>
                <SocialResearchModule
                  active={activeModule === "research"}
                  projects={business.research.bootstrap?.projects ?? []}
                  projectId={business.research.projectId}
                  feedbackProjectId={business.feedback.projectId}
                  productWorkspace={{
                    bootstrap: business.products.bootstrap,
                    workspaceDirectories: business.products.workspaceDirectories,
                    projectId: business.products.projectId,
                  }}
                  bootstrap={business.research.bootstrap!}
                  workspaceDirectories={business.research.workspaceDirectories}
                  skillConfigurationRevision={0}
                  onSelectProject={keepBusinessWorkspace}
                />
              </div>
            )}

            {activeModule === "settings" && (
              <div className="main-stage__content" key="settings">
                <SettingsModule
                  preparationRequest={preparationRequest}
                  initialSection={settingsSectionRequested}
                  initialIntegration={integrationSettingsRequested}
                  onImportedConversation={(threadId, cwd) => {
                    setOpenConversation({ requestId: crypto.randomUUID(), threadId, cwd });
                    setActiveModule("conversation");
                  }}
                  bootstrap={bootstrap}
                  sidebarNavigation={{
                    hiddenModules: hiddenSidebarModules,
                    saving: Boolean(sidebarPending),
                    error: sidebarError,
                    onChange: handleSidebarVisibility,
                  }}
                  selectedProjectId={selectedProjectId}
                  selectedCwd={selectedCwd}
                  newProjectName={newProjectName}
                  onSelectProject={handleSelectProjectFolder}
                  onNewProjectNameChange={setNewProjectName}
                  onCreateProject={() => void handleCreateProject()}
                  onRemoveProject={projectId => void handleRemoveProject(projectId)}
                  workspaceDirectories={workspaceDirectories}
                  onAddWorkspaceDirectory={() => void handleAddWorkspaceDirectory()}
                  onRemoveWorkspaceDirectory={cwd => void handleRemoveWorkspaceDirectory(cwd)}
                  onSelectWorkspaceDirectory={handleSelectWorkspaceFolder}
                  onManageWorkspaceDirectory={cwd => void handleRevealWorkspaceFolder(cwd)}
                  onDeleteProject={projectId => void handleDeleteProject(projectId)}
                  onManageProject={projectId => void handleRevealProject(projectId)}
                  settingsDraft={settingsDraft}
                  onSettingsChange={setSettingsDraft}
                  onPickProjectDirectory={() => handlePickProjectDirectory()}
                  onSaveSettings={() => void handleSaveSettings()}
                />
              </div>
            )}
          </Suspense>
        </main>
      </div>
    </RuntimeComponentsProvider>
  );
}
