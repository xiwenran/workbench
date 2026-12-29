import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { switchWithTransition } from "./lib/motion.js";
import { businessWorkspaceContext } from "./lib/business-workspace-context.js";
import type { AppSettings } from "@core/types.js";
import { SIDEBAR_MODULES, type SidebarModule } from "@core/sidebar-navigation.js";
import type { BootstrapState, WorkspaceDirectory } from "./shared/contracts.js";
import { humanizeErrorMessage } from "./lib/helpers.js";
import { defaultSettingsDraft, EMPTY_SETTINGS } from "./lib/presets.js";
import { getWorkbenchApi, waitForWorkbenchApi } from "./lib/workbench-api.js";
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
import "./settings.css";
import "./components/rongjing.css";
import "./components/zhifa.css";

const SIDEBAR_GROUPS = [
  [["rongjing", "collage"], ["zhifa", "clock"]],
  [["products", "products"], ["research", "research"]],
] as const satisfies ReadonlyArray<ReadonlyArray<readonly [SidebarModule, Parameters<typeof ModuleIcon>[0]["kind"]]>>;
const MODULE_ORDER: string[] = [...SIDEBAR_GROUPS.flatMap(group => group.map(([id]) => id)), "settings"];

type AppModule = "rongjing" | "zhifa" | "products" | "research" | "settings";

export function App() {
  const [bootstrap, setBootstrap] = useState<BootstrapState | null>(null);
  const [workspaceDirectories, setWorkspaceDirectories] = useState<WorkspaceDirectory[]>([]);
  const publishServerMode = bootstrap?.publishServerMode === true;
  const [settingsDraft, setSettingsDraft] = useState<AppSettings>(defaultSettingsDraft(EMPTY_SETTINGS, ""));
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [selectedCwd, setSelectedCwd] = useState("");

  const business = useMemo(() => ({
    feedback: businessWorkspaceContext(bootstrap, "feedback"),
    rongjing: businessWorkspaceContext(bootstrap, "rongjing"),
    publishing: businessWorkspaceContext(bootstrap, "publishing"),
    products: businessWorkspaceContext(bootstrap, "products"),
  }), [bootstrap]);

  const [activeModule, setActiveModuleState] = useState<AppModule>("rongjing");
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
  const [visitedIntegrations, setVisitedIntegrations] = useState<{ rongjing?: boolean; zhifa?: boolean; products?: boolean }>({ rongjing: true });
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

  async function handleCreateProject() {
    await withBusy("正在创建项目", async () => {
      const project = await getWorkbenchApi().createProject({ name: newProjectName, primaryLanguage: "zh-CN" });
      await refreshBootstrap(project.id);
      setSelectedProjectId(project.id);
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
    showToast("文件夹已登记");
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
      showToast("已从列表移除，本地文件夹保留");
    });
  }

  function handleSelectProjectFolder(projectId: string) {
    const project = bootstrap?.projects.find(entry => entry.id === projectId && entry.status !== "missing");
    if (!project) return;
    setSelectedProjectId(projectId);
    setSelectedCwd(project.path);
  }

  function handleSelectWorkspaceFolder(cwd: string) {
    if (workspaceDirectories.some(entry => entry.cwd === cwd && entry.status !== "available")) return;
    setSelectedProjectId("");
    setSelectedCwd(cwd);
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
    const remainingProjects = currentProjects.filter(project => project.id !== projectId);
    const nextSelectedProjectId = projectId === selectedProjectId ? (remainingProjects[0]?.id ?? "") : selectedProjectId;
    await withBusy("正在移除项目", async () => {
      const result = await getWorkbenchApi().removeProject({ projectId });
      await refreshBootstrap(nextSelectedProjectId);
      showToast(`「${result.removedProject.name}」已从列表移除`);
    });
  }

  async function handleDeleteProject(projectId: string) {
    const currentProjects = bootstrap?.projects ?? [];
    const remainingProjects = currentProjects.filter(project => project.id !== projectId);
    const nextSelectedProjectId = projectId === selectedProjectId ? (remainingProjects[0]?.id ?? "") : selectedProjectId;
    await withBusy("正在删除项目", async () => {
      const result = await getWorkbenchApi().deleteProject({ projectId });
      await refreshBootstrap(nextSelectedProjectId);
      showToast(`「${result.deletedProject.name}」已删除，文件夹已移入废纸篓`);
    });
  }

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
                active={activeModule === "zhifa"}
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
          {bootstrap.businessWorkspaceError && (
            <p className="research-notice" role="alert">
              业务资料暂不可用：{bootstrap.businessWorkspaceError}。其余功能仍可使用。
            </p>
          )}
          {toast && <div className="toast-message">{toast}</div>}
          {busyLabel && <div className="busy-banner">{busyLabel}</div>}
          {error && (
            <div className="error-banner">
              <span>{error}</span>
              <button type="button" className="error-dismiss" onClick={() => setError("")}>✕</button>
            </div>
          )}

          <Suspense fallback={null}>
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
                  active={activeModule === "zhifa"}
                  onOpenLegacySettings={() => { setIntegrationSettingsRequested("zhifa"); setActiveModule("settings"); }}
                  onOpenSettings={() => { setIntegrationSettingsRequested("publishing"); setActiveModule("settings"); }}
                />
              </div>
            )}

            {visitedIntegrations.products && (
              <div className="main-stage__content" hidden={activeModule !== "products"} style={{ display: activeModule === "products" ? undefined : "none" }}>
                <XiaohongshuProductModule
                  bootstrap={business.products.bootstrap}
                  selectedProjectId={business.products.projectId}
                  active={activeModule === "products"}
                  onOpenSettings={() => { setIntegrationSettingsRequested("products"); setActiveModule("settings"); }}
                />
              </div>
            )}

            {researchVisited && (
              <div className="main-stage__content" hidden={activeModule !== "research"} style={{ display: activeModule === "research" ? undefined : "none" }}>
                <SocialResearchModule
                  active={activeModule === "research"}
                  feedbackProjectId={business.feedback.projectId}
                  productWorkspace={{
                    bootstrap: business.products.bootstrap,
                    projectId: business.products.projectId,
                  }}
                />
              </div>
            )}

            {activeModule === "settings" && (
              <div className="main-stage__content" key="settings">
                <SettingsModule
                  preparationRequest={preparationRequest}
                  initialSection={settingsSectionRequested}
                  initialIntegration={integrationSettingsRequested}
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
