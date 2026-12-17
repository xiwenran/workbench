import { createPortal } from "react-dom";
import type { Dispatch, SetStateAction } from "react";
import { useEffect, useRef, useState } from "react";
import type { AppSettings, ImageProviderSecretConfig, ProviderSecretConfig } from "@core/types.js";
import { SIDEBAR_MODULES, VISIBLE_SIDEBAR_MODULES, type SidebarModule } from "@core/sidebar-navigation.js";
import type { BootstrapState, WorkspaceDirectory } from "../../shared/contracts.js";
import type { SettingsSection } from "../../lib/helpers.js";
import { defaultImageProviderLabel, imageKindLabel, imageProviderReady, providerKindLabel, providerReady, toFileUrl } from "../../lib/helpers.js";
import { SettingsEditor } from "../SettingsEditor.js";
import { ProjectSelector } from "../ProjectSelector.js";
import { CodexAccountPanel } from "../CodexAccountPanel.js";
import type { CodexAccountStatus } from "@core/codex-account-types.js";
import { validPreference } from "../../lib/codex-account-api.js";
import { APP_VERSION } from "../../lib/app-version.js";
import { KnowledgeSettings } from "../KnowledgeSettings.js";
import { ConversationDataSettings } from "../ConversationDataSettings.js";
import { GitHubRepositoryPanel } from "../GitHubRepositoryPanel.js";
import { LarkConnectionPanel } from "../LarkConnectionPanel.js";
import { RongjingSettings } from "../RongjingSettings.js";
import { ZhifaSettings } from "../ZhifaSettings.js";
import { XiaohongshuProductSettings } from "../XiaohongshuProductSettings.js";
import { conversationApi } from "../../lib/conversation-api.js";
import { SettingsNavIcon } from "../SettingsNavIcon.js";
import { AgentGuideSettings } from "../AgentGuideSettings.js";
import { SettingsCard, SettingsSwitch } from "../SettingsKit.js";
import { ZhifaBackupPanel } from "../ZhifaBackupPanel.js";
import type { PublishingConversationProps } from '../PublishingConversation.js';

/** 设置页中列的三个分区：「项目管理」是本模块专属的虚拟分区；「AI 服务」合并了 llm + image 两个 SettingsSection */
type SettingsNavSection = "project" | "sidebar" | "workspace" | "ai" | "presets" | "knowledge" | "github" | "lark" | "data" | "connections" | "rongjing" | "zhifa" | "publishing" | "publish-feishu" | "products" | "agent" | "about";

const PUBLISH_SERVER_NAV_ITEMS: { id: SettingsNavSection; name: string; desc: string }[] = [
  { id: "publishing", name: "蚁小二与账号", desc: "连接凭据与账号授权映射" },
  { id: "publish-feishu", name: "飞书发布表格", desc: "飞书应用与排期数据表" },
  { id: "zhifa", name: "排期与主机", desc: "发布主机开关与扫描间隔" },
];

const NAV_ITEMS: { id: SettingsNavSection; name: string; desc: string }[] = [
  { id: "ai", name: "账号与额度", desc: "模型、额度与外观" },
  { id: "project", name: "项目管理", desc: "登记与新建项目" },
  { id: "sidebar", name: "侧栏导航", desc: "显示或隐藏左栏入口" },
  { id: "data", name: "会话与数据", desc: "归档、导入与存储" },
  { id: "knowledge", name: "知识库", desc: "连接、授权与规则来源" },
  { id: "publishing", name: "发布账号", desc: "蚁小二账号与商品店铺" },
  { id: "connections", name: "外部连接", desc: "GitHub、飞书、网盘、蚁小二" },
  { id: "rongjing", name: "合成与排期", desc: "合成默认值、模板与扫描间隔" },
  { id: "agent", name: "Agent 接入", desc: "外部 AI 指引与内置能力" },
  { id: "about", name: "关于工作台", desc: "名称、保存位置与版本" },
];

/** 按原型合并后的分区：被并入的旧分区在所属分区里依次显示，外部跳转到旧分区时落到所属分区 */
const SECTION_GROUPS: Partial<Record<SettingsNavSection, SettingsNavSection[]>> = { about: ["workspace"], rongjing: ["zhifa"] };
const MERGED_INTO: Partial<Record<SettingsNavSection, SettingsNavSection>> = { workspace: "about", products: "publishing", zhifa: "rongjing", presets: "rongjing", github: "connections", lark: "connections" };

/** 外部（如「去配置 AI 连接」按钮）传入的 llm/image 都归到本模块的「AI 服务」虚拟分区 */
function toNavSection(section: SettingsSection): SettingsNavSection {
  if (section === "llm" || section === "image") return "ai";
  return "workspace";
}

export function SettingsModule(props: {
  preparationRequest?: string;
  initialIntegration?: "rongjing" | "zhifa" | "publishing" | "products";
  conversation?: PublishingConversationProps;
  onImportedConversation?: (threadId: string, cwd: string) => void;
  initialKnowledge?: boolean;
  bootstrap: BootstrapState | null;
  sidebarNavigation?: {
    hiddenModules: ReadonlySet<SidebarModule>;
    saving: boolean;
    error: string;
    onChange: (module: SidebarModule, visible: boolean) => void;
  };
  accountStatus?: CodexAccountStatus | null;
  accountDisconnected?: boolean;
  onRefreshAccount: () => Promise<void>;
  selectedProjectId: string;
  selectedCwd?: string;
  newProjectName: string;
  onSelectProject: (id: string) => void;
  onNewProjectNameChange: (name: string) => void;
  onCreateProject: () => void;
  onRemoveProject: (id: string) => void;
  onDeleteProject: (id: string) => void;
  onManageProject: (id: string) => void;
  workspaceDirectories: WorkspaceDirectory[];
  onAddWorkspaceDirectory: () => void;
  onRemoveWorkspaceDirectory: (cwd: string) => void;
  onSelectWorkspaceDirectory?: (cwd: string) => void;
  onManageWorkspaceDirectory?: (cwd: string) => void;
  settingsDraft: AppSettings;
  activeSection: SettingsSection;
  selectedImageProvider: ImageProviderSecretConfig | null;
  settingsTestPrompt: string;
  settingsTestImagePath: string;
  onSectionChange: (section: SettingsSection) => void;
  onSettingsChange: Dispatch<SetStateAction<AppSettings>>;
  onPickProjectDirectory: () => Promise<void>;
  onApplyProviderPreset: (
    template: "openai-compatible" | "claude-cli" | "codex-cli" | "volcano-ark"
  ) => void;
  onApplyImageProviderPreset: (
    template: "openai-compatible" | "volcano-ark" | "codex-cli"
  ) => void;
  onProviderChange: (index: number, patch: Partial<ProviderSecretConfig>) => void;
  onImageProviderChange: (index: number, patch: Partial<ImageProviderSecretConfig>) => void;
  onAddProvider: () => void;
  onAddImageProvider: () => void;
  onRemoveProvider: (index: number) => void;
  onRemoveImageProvider: (index: number) => void;
  onSaveSettings: () => void;
  onSettingsTestPromptChange: (value: string) => void;
  onGenerateSettingsTestImage: () => void;
  onOpenImageSettings: () => void;
  onOpenLlmSettings: () => void;
}) {
  const sidebar = props.sidebarNavigation;
  const integrationProjectId = props.bootstrap?.businessWorkspaces?.publishing.id || "";
  // 中列选中的分区：默认停在「项目管理」，避免项目选择又跑回页顶。
  // 只有外部显式跳转（如「去配置 AI 连接」按钮改了 props.activeSection）才跟着切换，
  // 组件挂载时的初始 activeSection 不覆盖默认的「项目管理」。
  const publishServerMode = props.bootstrap?.publishServerMode === true;
  const [navSection, setNavSection] = useState<SettingsNavSection>(publishServerMode ? (props.initialIntegration === "zhifa" ? "zhifa" : "publishing") : (props.preparationRequest ? "workspace" : props.initialIntegration ?? (props.initialKnowledge ? "knowledge" : props.bootstrap?.managedCodex && props.activeSection === "llm" ? "ai" : "project")));
  const [guideOpen, setGuideOpen] = useState(false);
  const [publishingTab, setPublishingTab] = useState(props.initialIntegration === "products" ? "shop" : "accounts");
  const [connectionTab, setConnectionTab] = useState("github");
  const [feishuTab, setFeishuTab] = useState("account");
  const [conversationDirectories, setConversationDirectories] = useState<string[]>([]);
  const [hiddenDirectories, setHiddenDirectories] = useState<string[]>([]);
  const [directoryError, setDirectoryError] = useState("");
  const [rongjingCacheRevision, setRongjingCacheRevision] = useState(0);
  useEffect(() => {
    if (publishServerMode || navSection !== "project") return;
    let active = true;
    void Promise.all([conversationApi.list(undefined, undefined, false, { archived: false }), conversationApi.preferences()])
      .then(([recent, preferences]) => {
        if (!active) return;
        setConversationDirectories([...new Set([...recent.threads.map((thread) => thread.cwd), ...preferences.pinnedThreads.map((thread) => thread.cwd)].filter((cwd): cwd is string => typeof cwd === "string" && cwd.startsWith("/")))]);
        setHiddenDirectories(preferences.hiddenCwds ?? []);
        setDirectoryError("");
      }).catch((error: unknown) => { if (active) setDirectoryError(error instanceof Error ? error.message : "会话目录读取失败"); });
    return () => { active = false; };
  }, [navSection]);
  const prevActiveSection = useRef(props.activeSection);
  useEffect(() => { if (props.preparationRequest) setNavSection("workspace"); }, [props.preparationRequest]);
  useEffect(() => {
    if (props.activeSection !== prevActiveSection.current) {
      prevActiveSection.current = props.activeSection;
      setNavSection(toNavSection(props.activeSection));
    }
  }, [props.activeSection]);

  function handleNavSelect(id: SettingsNavSection) {
    setNavSection(id);
    if (id === "workspace" || id === "project" || id === "about") {
      prevActiveSection.current = "workspace";
      props.onSectionChange("workspace");
    } else if (id === "ai") {
      prevActiveSection.current = "llm";
      props.onSectionChange("llm");
    }
  }

  const currentProjectName = props.selectedCwd
    ? (props.bootstrap?.projects ?? []).find((project) => project.path === props.selectedCwd)?.name
      ?? (props.workspaceDirectories ?? []).find((directory) => directory.cwd === props.selectedCwd)?.name
      ?? props.selectedCwd.split(/[\\/]/).filter(Boolean).at(-1) ?? ""
    : (props.bootstrap?.projects ?? []).find((project) => project.id === props.selectedProjectId)?.name ?? "";
  const managed = props.bootstrap?.managedCodex === true;
  const draftLlmReady = managed ? props.accountStatus?.state === "ready" && !props.accountDisconnected && validPreference(props.accountStatus ?? null) : providerReady(props.settingsDraft.providers[0] ?? null);
  const draftImageReady = managed ? props.accountStatus?.state === "ready" && !props.accountDisconnected && props.accountStatus.imageGeneration === "available" : imageProviderReady(props.selectedImageProvider);

  const visibleNavItems = publishServerMode ? PUBLISH_SERVER_NAV_ITEMS : NAV_ITEMS;
  const shownSection = publishServerMode ? (visibleNavItems.some(item => item.id === navSection) ? navSection : "publishing") : (MERGED_INTO[navSection] ?? navSection);
  const shownGroup = publishServerMode ? [shownSection] : (SECTION_GROUPS[shownSection] ?? [shownSection]);
  const activeItem = visibleNavItems.find((item) => item.id === shownSection) ?? visibleNavItems[0]!;

  function navItemDesc(id: SettingsNavSection, fallback: string): string {
    if (id === "project") return currentProjectName || "未选择项目";
    if (id === "ai") {
      if (managed) return `文字 ${draftLlmReady ? "已连接" : "请登录并选择模型"} · 使用 GPT 内置出图`;
      return `文字 ${draftLlmReady ? "已连接" : "未配置"} · 出图 ${draftImageReady ? "可用" : "未配置"}`;
    }
    return fallback;
  }

  function renderSection(section: SettingsNavSection) {
    return (
section === "project" ? (
            <ProjectSelector
              bootstrap={props.bootstrap}
              selectedProjectId={props.selectedProjectId}
              selectedCwd={props.selectedCwd}
              newProjectName={props.newProjectName}
              onSelectProject={props.onSelectProject}
              onNewProjectNameChange={props.onNewProjectNameChange}
              onCreateProject={props.onCreateProject}
              onRemoveProject={props.onRemoveProject}
              onDeleteProject={props.onDeleteProject}
              onManageProject={props.onManageProject}
              variant="flat"
              hideLabel
              workspaceDirectories={props.workspaceDirectories.filter((directory) => !hiddenDirectories.includes(directory.cwd))}
              recentDirectories={conversationDirectories.filter((cwd) => !hiddenDirectories.includes(cwd))}
              onAddWorkspaceDirectory={props.onAddWorkspaceDirectory}
              onRemoveWorkspaceDirectory={(cwd) => { setHiddenDirectories((current) => [...new Set([...current, cwd])]); props.onRemoveWorkspaceDirectory(cwd); }}
              onSelectWorkspaceDirectory={props.onSelectWorkspaceDirectory}
              onManageWorkspaceDirectory={props.onManageWorkspaceDirectory}
              directoryError={directoryError}
            />
          ) : section === "sidebar" && sidebar ? (
            <SettingsCard title="显示在左栏">
              <p className="sc__hint">AI 对话和设置始终显示。隐藏入口后，模块已有的能力仍可在 AI 对话中调用。</p>
              {VISIBLE_SIDEBAR_MODULES.map(module => <SettingsSwitch
                key={module}
                label={SIDEBAR_MODULES[module]}
                checked={!sidebar.hiddenModules.has(module)}
                disabled={sidebar.saving}
                onChange={visible => sidebar.onChange(module, visible)}
              />)}
              {sidebar.error && <p className="sc__alert" role="alert">{sidebar.error}</p>}
            </SettingsCard>
          ) : section === "publishing" ? (
            <div className="settings-page-stack">
              <div className="studio-settings-tabs" role="tablist" aria-label="发布账号设置">{(publishServerMode ? [["accounts", "蚁小二账号"], ["connection", "连接设置"]] : [["accounts", "蚁小二账号"], ["connection", "连接设置"], ["shop", "商品店铺"], ["feishu", "商品资料"]]).map(([value, label]) => <button type="button" role="tab" key={value} aria-selected={publishingTab === value} className={publishingTab === value ? "is-active" : ""} onClick={() => setPublishingTab(value!)}>{label}</button>)}</div>
              <div hidden={publishingTab !== "accounts"}><ZhifaSettings projectId={integrationProjectId || null} part="accounts" /></div>
              <div hidden={publishingTab !== "connection"}><ZhifaSettings projectId={integrationProjectId || null} part="yixiaoer" /></div>
              {!publishServerMode && <div hidden={publishingTab !== "shop"}><XiaohongshuProductSettings part="shop" /></div>}
              {!publishServerMode && <div hidden={publishingTab !== "feishu"}><XiaohongshuProductSettings part="feishu" /></div>}
            </div>
          ) : section === "publish-feishu" ? (
            <ZhifaSettings projectId={integrationProjectId || null} part="feishu" />
          ) : section === "zhifa" ? (
            <ZhifaSettings projectId={integrationProjectId || null} part="schedule" />
          ) : section === "knowledge" ? (
            <KnowledgeSettings />
          ) : section === "data" ? (
            <div className="settings-page-stack">
              <ConversationDataSettings bootstrap={props.bootstrap} directories={props.workspaceDirectories} onImported={(threadId, cwd) => props.onImportedConversation?.(threadId, cwd)} />
              <SettingsCard title="导出备份"><RongjingSettings slot="export" /><ZhifaBackupPanel slot="export" projectId={integrationProjectId || null} onRestored={async () => {}} /><ZhifaSettings projectId={integrationProjectId || null} part="draftExport" /></SettingsCard>
              <SettingsCard title="清理数据"><RongjingSettings key={rongjingCacheRevision} slot="cleanup" /></SettingsCard>
              <SettingsCard title="导入备份"><RongjingSettings slot="import" onRestored={() => setRongjingCacheRevision(revision => revision + 1)} /><ZhifaBackupPanel slot="import" projectId={integrationProjectId || null} onRestored={async () => {}} /><ZhifaSettings projectId={integrationProjectId || null} part="draftImport" /></SettingsCard>
            </div>
          ) : section === "connections" ? (
            <div className="settings-page-stack">
              <div className="studio-settings-tabs" role="tablist" aria-label="外部连接设置">{[["github", "GitHub"], ["feishu", "飞书"], ["baidu", "百度网盘"]].map(([value, label]) => <button type="button" role="tab" key={value} aria-selected={connectionTab === value} className={connectionTab === value ? "is-active" : ""} onClick={() => setConnectionTab(value!)}>{label}</button>)}</div>
              <div hidden={connectionTab !== "github"}><GitHubRepositoryPanel extraActions={<button type="button" className="ghost-button" aria-expanded={guideOpen} onClick={() => setGuideOpen(true)}>设置指南</button>} /></div>
              <div hidden={connectionTab !== "feishu"}><div className="settings-page-stack">
                <div className="zf-seg" role="tablist" aria-label="飞书用途">{[["account", "账号授权"], ["publishing", "发布表格"]].map(([value, label]) => <button type="button" role="tab" key={value} aria-selected={feishuTab === value} aria-pressed={feishuTab === value} onClick={() => setFeishuTab(value!)}>{label}</button>)}</div>
                <div hidden={feishuTab !== "account"}><LarkConnectionPanel /></div>
                <div hidden={feishuTab !== "publishing"}><ZhifaSettings projectId={integrationProjectId || null} part="feishu" /></div>
              </div></div>
              <div hidden={connectionTab !== "baidu"}><XiaohongshuProductSettings part="baidu" /></div>
              {guideOpen && createPortal(<aside className="settings-guide" role="dialog" aria-label="外部连接设置指南" aria-modal="false">
                <h5>外部连接设置指南<button type="button" className="settings-guide__close" aria-label="关闭设置指南" onClick={() => setGuideOpen(false)}>✕</button></h5>
                <ol><li>GitHub：登录后授权只读仓库，再选择要关联的项目。</li><li>飞书：依次完成准备应用、账号授权、读取权限核对。</li><li>百度网盘：填写资料连接地址与凭据，保存后检查连接。</li><li>蚁小二：填写 Team ID 与 API Key，保存后检查连接。</li></ol>
                
              </aside>, document.body)}
            </div>
          ) : section === "agent" ? (
            <AgentGuideSettings />
          ) : section === "github" ? (
            <GitHubRepositoryPanel />
          ) : section === "lark" ? (
            <LarkConnectionPanel />
          ) : section === "workspace" ? (
            <div className="settings-page-stack">
            <SettingsEditor
              activeSection="workspace"
              bootstrap={props.bootstrap}
              settingsDraft={props.settingsDraft}
              onSettingsChange={props.onSettingsChange}
              onPickProjectDirectory={props.onPickProjectDirectory}
              onApplyProviderPreset={props.onApplyProviderPreset}
              onApplyImageProviderPreset={props.onApplyImageProviderPreset}
              onProviderChange={props.onProviderChange}
              onImageProviderChange={props.onImageProviderChange}
              onAddProvider={props.onAddProvider}
              onAddImageProvider={props.onAddImageProvider}
              onRemoveProvider={props.onRemoveProvider}
              onRemoveImageProvider={props.onRemoveImageProvider}
            />
            </div>
          ) : (
            <>
              {managed && <CodexAccountPanel status={props.accountStatus ?? null} disconnected={Boolean(props.accountDisconnected)} refresh={props.onRefreshAccount} />}
              {!managed && <>
              {/* 文字引擎 */}
              <section className="studio-settings-ai-block">
                <div className="studio-settings-ai-block__head">
                  <h4>文字引擎</h4>
                  
                </div>
                <div className={`studio-settings-status${draftLlmReady ? " is-ok" : ""}`}>
                  <span className={`studio-settings-status__dot${draftLlmReady ? " is-on" : ""}`} />
                  <span className="studio-settings-status__text">
                    {draftLlmReady
                      ? `${providerKindLabel(props.settingsDraft.providers[0]!.kind)} 已连接`
                      : "AI 连接未配置"}
                  </span>
                </div>
                <SettingsEditor
                  activeSection="llm"
                  bootstrap={props.bootstrap}
                  settingsDraft={props.settingsDraft}
                  onSettingsChange={props.onSettingsChange}
                  onPickProjectDirectory={props.onPickProjectDirectory}
                  onApplyProviderPreset={props.onApplyProviderPreset}
                  onApplyImageProviderPreset={props.onApplyImageProviderPreset}
                  onProviderChange={props.onProviderChange}
                  onImageProviderChange={props.onImageProviderChange}
                  onAddProvider={props.onAddProvider}
                  onAddImageProvider={props.onAddImageProvider}
                  onRemoveProvider={props.onRemoveProvider}
                  onRemoveImageProvider={props.onRemoveImageProvider}
                />
              </section>

              {/* 出图引擎 */}
              <section className="studio-settings-ai-block">
                <div className="studio-settings-ai-block__head">
                  <h4>出图引擎</h4>
                  
                </div>
                <div className={`studio-settings-status${draftImageReady ? " is-ok" : ""}`}>
                  <span className={`studio-settings-status__dot${draftImageReady ? " is-on" : ""}`} />
                  <span className="studio-settings-status__text">
                    {draftImageReady
                      ? `${defaultImageProviderLabel(props.selectedImageProvider!, 0)} 已连接`
                      : "出图服务未配置"}
                  </span>
                  {props.selectedImageProvider && (
                    <span className="studio-settings-status__chips">
                      <span className="artifact-chip">{imageKindLabel(props.selectedImageProvider.kind)}</span>
                      {props.selectedImageProvider.model ? (
                        <span className="artifact-chip">{props.selectedImageProvider.model}</span>
                      ) : null}
                    </span>
                  )}
                </div>
                <SettingsEditor
                  activeSection="image"
                  bootstrap={props.bootstrap}
                  settingsDraft={props.settingsDraft}
                  onSettingsChange={props.onSettingsChange}
                  onPickProjectDirectory={props.onPickProjectDirectory}
                  onApplyProviderPreset={props.onApplyProviderPreset}
                  onApplyImageProviderPreset={props.onApplyImageProviderPreset}
                  onProviderChange={props.onProviderChange}
                  onImageProviderChange={props.onImageProviderChange}
                  onAddProvider={props.onAddProvider}
                  onAddImageProvider={props.onAddImageProvider}
                  onRemoveProvider={props.onRemoveProvider}
                  onRemoveImageProvider={props.onRemoveImageProvider}
                />

                {draftImageReady && (
                  <div className="studio-settings-test">
                    <p className="eyebrow">测试出图</p>
                    <textarea
                      rows={4}
                      value={props.settingsTestPrompt}
                      onChange={(event) => props.onSettingsTestPromptChange(event.target.value)}
                      maxLength={300}
                    />
                    <button className="ghost-button" onClick={props.onGenerateSettingsTestImage}>
                      生成测试图
                    </button>
                    {props.settingsTestImagePath ? (
                      <div className="art-frame">
                        <img src={toFileUrl(props.settingsTestImagePath)} alt="test" />
                      </div>
                    ) : (
                      <p className="muted">点击上方按钮生成测试图片</p>
                    )}
                  </div>
                )}
              </section>
              </>}
            </>
          )
    );
  }

  return (
    <div className="studio-settings-shell">
      {/* 中列：设置分区列表，样式对齐内容做图页左列工具项 */}
      <nav className="studio-settings-nav">
        {visibleNavItems.filter(item => item.id !== "sidebar" || sidebar).map((item) => {
          const active = shownSection === item.id;
          const desc = navItemDesc(item.id, item.desc);
          return (
            <button
              key={item.id}
              type="button"
              className={`studio-settings-nav__item${active ? " is-active" : ""}`}
              aria-current={active ? "page" : undefined}
              onClick={() => handleNavSelect(item.id)}
            >
              <SettingsNavIcon kind={(item.id === 'publishing' || item.id === 'publish-feishu' ? 'zhifa' : item.id === 'agent' ? 'skills' : item.id) as Exclude<SettingsNavSection, "github" | "lark" | "publishing" | "publish-feishu" | "agent">} />
              <span className="studio-settings-nav__text">
                <span className="studio-settings-nav__name">{item.name}</span>
                <span className="studio-settings-nav__desc">{desc}</span>
              </span>
              {item.id === "ai" && (
                <span className={`studio-settings-nav__dot${(draftLlmReady || draftImageReady) ? " is-on" : ""}`} />
              )}
            </button>
          );
        })}
      </nav>

      {/* 右侧主区：选中分区的内容 */}
      <main className="studio-settings-main">
        <div className="studio-settings-main__header">
          <h3>{activeItem.name}</h3>
        </div>

        <div className="studio-settings-main__body">
          {shownGroup.map((section) => <div key={section} className="settings-section-part">{renderSection(section)}</div>)}
        </div>

        <div className="studio-settings-footer">
          <span className="studio-settings-version" title="应用版本与构建提交">
            {APP_VERSION}
          </span>
          {(shownGroup.includes("workspace") || shownGroup.includes("presets") || shownSection === "ai" && !managed) && <button className="studio-settings-save primary-button" onClick={props.onSaveSettings}>
            保存更改
          </button>}
        </div>
      </main>
    </div>
  );
}
