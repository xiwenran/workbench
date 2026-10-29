import { createPortal } from "react-dom";
import { AuxWorkerConnectionPanel } from "../AuxWorkerConnectionPanel.js";
import { CredentialMigrationNotice } from '../CredentialMigrationNotice.js';
import type { Dispatch, SetStateAction, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import type { AppSettings, ImageProviderSecretConfig, ProviderSecretConfig } from "@core/types.js";
import type { BootstrapState, WorkspaceDirectory } from "../../shared/contracts.js";
import type { SettingsSection } from "../../lib/helpers.js";
import { defaultImageProviderLabel, imageKindLabel, imageProviderReady, providerKindLabel, providerReady, toFileUrl } from "../../lib/helpers.js";
import { SettingsEditor } from "../SettingsEditor.js";
import { PresetManager } from "../PresetManager.js";
import { ProjectSelector } from "../ProjectSelector.js";
import { CodexAccountPanel } from "../CodexAccountPanel.js";
import type { CodexAccountStatus } from "@core/codex-account-types.js";
import { validPreference } from "../../lib/codex-account-api.js";
import { APP_VERSION } from "../../lib/app-version.js";
import { KnowledgeSettings } from "../KnowledgeSettings.js";
import { ConversationDataSettings } from "../ConversationDataSettings.js";
import { GitHubRepositoryPanel } from "../GitHubRepositoryPanel.js";
import { LarkConnectionPanel } from "../LarkConnectionPanel.js";
import { WechatSettings } from "../WechatSettings.js";
import { RongjingSettings } from "../RongjingSettings.js";
import { ZhifaSettings } from "../ZhifaSettings.js";
import { XiaohongshuProductSettings } from "../XiaohongshuProductSettings.js";
import { conversationApi } from "../../lib/conversation-api.js";
import { NativeSkillsPanel } from "../NativeSkillsPanel.js";
import { ConversationNativePanel } from "../ConversationNativePanel.js";
import { SettingsNavIcon } from "../SettingsNavIcon.js";
import { ResearchEnvironmentSettings } from "../ResearchEnvironmentSettings.js";
import { ComputerUseSettings } from "../ComputerUseSettings.js";
import { PublishingAccountSettings } from '../PublishingWorkspacePanel.js';
import type { PublishingConversationProps } from '../PublishingConversation.js';

/** 设置页中列的三个分区：「项目管理」是本模块专属的虚拟分区；「AI 服务」合并了 llm + image 两个 SettingsSection */
type SettingsNavSection = "project" | "workspace" | "ai" | "presets" | "skills" | "knowledge" | "github" | "lark" | "data" | "connections" | "wechat" | "rongjing" | "zhifa" | "publishing" | "products" | "research";

const NAV_ITEMS: { id: SettingsNavSection; name: string; desc: string }[] = [
  { id: "ai", name: "账号与额度", desc: "模型、额度与外观" },
  { id: "project", name: "项目管理", desc: "登记与新建项目" },
  { id: "data", name: "会话与数据", desc: "归档、导入与存储" },
  { id: "knowledge", name: "知识库", desc: "连接、授权与规则来源" },
  { id: "publishing", name: "发布账号", desc: "账号、发布渠道与商品店铺" },
  { id: "connections", name: "外部连接", desc: "GitHub、飞书、网盘" },
  { id: "wechat", name: "微信", desc: "绑定与会话" },
  { id: "rongjing", name: "合成与排期", desc: "合成默认值、模板与扫描间隔" },
  { id: "skills", name: "技能与插件", desc: "管理技能、插件及工作台入口" },
  { id: "research", name: "内容雷达", desc: "采集环境与官方 App" },
];

/** 按原型合并后的分区：被并入的旧分区在所属分区里依次显示，外部跳转到旧分区时落到所属分区 */
const SECTION_GROUPS: Partial<Record<SettingsNavSection, SettingsNavSection[]>> = { project: ["project", "workspace"], publishing: ["publishing", "products"], rongjing: ["rongjing", "zhifa", "presets"] };
const MERGED_INTO: Partial<Record<SettingsNavSection, SettingsNavSection>> = { workspace: "project", products: "publishing", zhifa: "rongjing", presets: "rongjing", github: "connections", lark: "connections" };

/** 外部（如「去配置 AI 连接」按钮）传入的 llm/image 都归到本模块的「AI 服务」虚拟分区 */
function toNavSection(section: SettingsSection): SettingsNavSection {
  if (section === "llm" || section === "image") return "ai";
  return "workspace";
}

export function SettingsModule(props: {
  preparationRequest?: string;
  onSkillConfigurationChanged?: () => void;
  initialIntegration?: "rongjing" | "zhifa" | "publishing" | "products" | "skills";
  conversation?: PublishingConversationProps;
  settingsAssistant?: ReactNode;
  assistedSettingsRevision?: number;
  onImportedConversation?: (threadId: string, cwd: string) => void;
  initialKnowledge?: boolean;
  bootstrap: BootstrapState | null;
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
  const integrationProjectId = props.bootstrap?.businessWorkspaces?.publishing.id || "";
  // 中列选中的分区：默认停在「项目管理」，避免项目选择又跑回页顶。
  // 只有外部显式跳转（如「去配置 AI 连接」按钮改了 props.activeSection）才跟着切换，
  // 组件挂载时的初始 activeSection 不覆盖默认的「项目管理」。
  const [navSection, setNavSection] = useState<SettingsNavSection>(props.preparationRequest ? "workspace" : props.initialIntegration ?? (props.initialKnowledge ? "knowledge" : props.bootstrap?.managedCodex && props.activeSection === "llm" ? "ai" : "project"));
  const [skillTab, setSkillTab] = useState<"skills" | "plugins">("skills");
  const [guideOpen, setGuideOpen] = useState(false);
  const [conversationDirectories, setConversationDirectories] = useState<string[]>([]);
  const [hiddenDirectories, setHiddenDirectories] = useState<string[]>([]);
  const [directoryError, setDirectoryError] = useState("");
  useEffect(() => {
    if (navSection !== "project") return;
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
    if (id === "workspace" || id === "project") {
      prevActiveSection.current = "workspace";
      props.onSectionChange("workspace");
    } else if (id === "ai") {
      prevActiveSection.current = "llm";
      props.onSectionChange("llm");
    }
  }

  const currentProjectName = props.selectedCwd
    ? props.bootstrap?.projects.find((project) => project.path === props.selectedCwd)?.name
      ?? props.workspaceDirectories.find((directory) => directory.cwd === props.selectedCwd)?.name
      ?? props.selectedCwd.split(/[\\/]/).filter(Boolean).at(-1) ?? ""
    : props.bootstrap?.projects.find((project) => project.id === props.selectedProjectId)?.name ?? "";
  const managed = props.bootstrap?.managedCodex === true;
  const draftLlmReady = managed ? props.accountStatus?.state === "ready" && !props.accountDisconnected && validPreference(props.accountStatus ?? null) : providerReady(props.settingsDraft.providers[0] ?? null);
  const draftImageReady = managed ? props.accountStatus?.state === "ready" && !props.accountDisconnected && props.accountStatus.imageGeneration === "available" : imageProviderReady(props.selectedImageProvider);

  const shownSection = MERGED_INTO[navSection] ?? navSection;
  const shownGroup = SECTION_GROUPS[shownSection] ?? [shownSection];
  const activeItem = NAV_ITEMS.find((item) => item.id === shownSection) ?? NAV_ITEMS[0]!;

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
          ) : section === "products" ? (
            <XiaohongshuProductSettings />
          ) : section === "research" ? (
            <ResearchEnvironmentSettings />
          ) : section === "rongjing" ? (
            <RongjingSettings key={props.assistedSettingsRevision ?? 0} onOpenSkills={() => setNavSection("skills")} />
          ) : section === "publishing" ? (
            <PublishingAccountSettings projectId={integrationProjectId || null} onOpenSettings={() => setNavSection('zhifa')} conversation={props.conversation} />
          ) : section === "zhifa" ? (
            <ZhifaSettings key={props.assistedSettingsRevision ?? 0} projectId={integrationProjectId || null} onOpenSkills={() => setNavSection("skills")} />
          ) : section === "wechat" ? (
            <WechatSettings />
          ) : section === "knowledge" ? (
            <KnowledgeSettings />
          ) : section === "data" ? (
            <div className="settings-page-stack">
              <ConversationDataSettings bootstrap={props.bootstrap} directories={props.workspaceDirectories} onImported={(threadId, cwd) => props.onImportedConversation?.(threadId, cwd)} />
              <section className="settings-service-card" aria-label="数据与备份">
                <h4>数据与备份</h4>
                <p>各功能自己的导出、导入备份和缓存清理入口。清理和导入都先预览，确认后才执行。</p>
                <div className="settings-data-entries">
                  <div className="settings-data-entry"><span><strong>融景</strong><small>模板、背景、拼图模板的导出与导入备份；预览缓存清理</small></span><button type="button" className="ghost-button" onClick={() => setNavSection("rongjing")}>打开</button></div>
                  <div className="settings-data-entry"><span><strong>归档会话</strong><small>多选后删除，删除前先备份记录文件到废纸篓</small></span><span className="settings-data-entry__note">在上方「归档记录」</span></div>
                  <div className="settings-data-entry"><span><strong>其他功能</strong><small>发布账号、知发、商品等暂无导出与清理，涉及账号凭据，不提供备份</small></span></div>
                </div>
              </section>
            </div>
          ) : section === "connections" ? (
            <div className="settings-page-stack">
              <div className="settings-guide-entry"><button type="button" className="ghost-button" aria-expanded={guideOpen} onClick={() => setGuideOpen(true)}>设置指南</button></div>
              <GitHubRepositoryPanel /><LarkConnectionPanel /><AuxWorkerConnectionPanel />
              {guideOpen && createPortal(<aside className="settings-guide" role="dialog" aria-label="外部连接设置指南" aria-modal="false">
                <h5>外部连接设置指南<button type="button" className="settings-guide__close" aria-label="关闭设置指南" onClick={() => setGuideOpen(false)}>✕</button></h5>
                <ol><li>GitHub：登录后授权只读仓库，再选择要关联的项目。</li><li>飞书：依次完成准备应用、账号授权、读取权限核对。</li><li>辅助执行器：连接本人已准备的受控入口，核对后再启用。</li></ol>
                <p>不点右上角的叉，这个窗口会一直在最前面。</p>
              </aside>, document.body)}
            </div>
          ) : section === "github" ? (
            <GitHubRepositoryPanel />
          ) : section === "lark" ? (
            <LarkConnectionPanel />
          ) : section === "workspace" ? (
            <div className="settings-page-stack">
            <ComputerUseSettings />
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
          ) : section === "presets" ? (
            <PresetManager settingsDraft={props.settingsDraft} onSettingsChange={props.onSettingsChange} />
          ) : section === "skills" ? (
            <div className="settings-page-stack"><div className="settings-service-card"><div className="studio-settings-tabs"><button type="button" className={skillTab === "skills" ? "is-active" : ""} onClick={() => setSkillTab("skills")}>技能</button><button type="button" className={skillTab === "plugins" ? "is-active" : ""} onClick={() => setSkillTab("plugins")}>插件</button></div></div>{skillTab === "skills" ? <NativeSkillsPanel bootstrap={props.bootstrap} workspaceDirectories={props.workspaceDirectories} onConfigurationChanged={props.onSkillConfigurationChanged} /> : <ConversationNativePanel threadId="" initialAction="plugins" groups={["插件"]} embedded onClose={() => {}} onThread={() => {}} onRefresh={props.onSkillConfigurationChanged ?? (() => {})} onReview={async () => {}} />}</div>
          ) : (
            <>
              {managed && <CodexAccountPanel status={props.accountStatus ?? null} disconnected={Boolean(props.accountDisconnected)} refresh={props.onRefreshAccount} />}
              {!managed && <>
              {/* 文字引擎 */}
              <section className="studio-settings-ai-block">
                <div className="studio-settings-ai-block__head">
                  <h4>文字引擎</h4>
                  <p className="muted">默认用你电脑上已登录的 Claude 或 Codex 订阅，无需配置。</p>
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
                  <p className="muted">默认使用本机 Codex 出图；也可以填写兼容 API 的备用连接。</p>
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
        {NAV_ITEMS.map((item) => {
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
              <SettingsNavIcon kind={(item.id === 'publishing' ? 'zhifa' : item.id) as Exclude<SettingsNavSection, "github" | "lark" | "publishing">} />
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
          <CredentialMigrationNotice />
          {shownSection !== 'publishing' && props.settingsAssistant}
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
