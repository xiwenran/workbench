import type { Dispatch, SetStateAction } from "react";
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
import { EchoRulePanel } from "../EchoRulePanel.js";
import { KnowledgeSettings } from "../KnowledgeSettings.js";
import { ConversationDataSettings } from "../ConversationDataSettings.js";
import { ConversationNativePanel } from "../ConversationNativePanel.js";
import { GitHubRepositoryPanel } from "../GitHubRepositoryPanel.js";
import { LarkConnectionPanel } from "../LarkConnectionPanel.js";
import { WechatSettings } from "../WechatSettings.js";

/** 设置页中列的三个分区：「项目管理」是本模块专属的虚拟分区；「AI 服务」合并了 llm + image 两个 SettingsSection */
type SettingsNavSection = "project" | "workspace" | "ai" | "presets" | "echo" | "knowledge" | "github" | "lark" | "data" | "connections" | "wechat";

const NAV_ITEMS: { id: SettingsNavSection; icon: string; name: string; desc: string }[] = [
  { id: "project", icon: "📁", name: "项目管理", desc: "选择、新建、删除项目" },
  { id: "echo", icon: "📖", name: "任务规则", desc: "来源、固定版本与使用范围" },
  { id: "knowledge", icon: "📚", name: "知识库", desc: "飞书与 Obsidian 的连接、规则和新建" },
  { id: "data", icon: "", name: "会话与数据", desc: "独立保存与主动导入" },
  { id: "connections", icon: "", name: "外部连接", desc: "应用、工具、GitHub 与飞书" },
  { id: "wechat", icon: "💬", name: "微信", desc: "独立绑定图言会话" },
  { id: "workspace", icon: "🛠", name: "软件准备", desc: "项目保存位置与电脑准备情况" },
  { id: "ai", icon: "🤖", name: "AI 服务", desc: "文字引擎与出图引擎的连接" },
  { id: "presets", icon: "🎴", name: "模板管理", desc: "调整常用模板" }
];

/** 外部（如「去配置 AI 连接」按钮）传入的 llm/image 都归到本模块的「AI 服务」虚拟分区 */
function toNavSection(section: SettingsSection): SettingsNavSection {
  if (section === "llm" || section === "image") return "ai";
  return "workspace";
}

export function SettingsModule(props: {
  onImportedConversation?: (threadId: string, cwd: string) => void;
  initialKnowledge?: boolean;
  bootstrap: BootstrapState | null;
  accountStatus?: CodexAccountStatus | null;
  accountDisconnected?: boolean;
  onRefreshAccount: () => Promise<void>;
  selectedProjectId: string;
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
  // 中列选中的分区：默认停在「项目管理」，避免项目选择又跑回页顶。
  // 只有外部显式跳转（如「去配置 AI 连接」按钮改了 props.activeSection）才跟着切换，
  // 组件挂载时的初始 activeSection 不覆盖默认的「项目管理」。
  const [navSection, setNavSection] = useState<SettingsNavSection>(props.initialKnowledge ? "knowledge" : props.bootstrap?.managedCodex && props.activeSection === "llm" ? "ai" : "project");
  const prevActiveSection = useRef(props.activeSection);
  useEffect(() => {
    if (props.activeSection !== prevActiveSection.current) {
      prevActiveSection.current = props.activeSection;
      setNavSection(toNavSection(props.activeSection));
    }
  }, [props.activeSection]);

  function handleNavSelect(id: SettingsNavSection) {
    setNavSection(id);
    if (id === "workspace") {
      prevActiveSection.current = "workspace";
      props.onSectionChange("workspace");
    } else if (id === "ai") {
      prevActiveSection.current = "llm";
      props.onSectionChange("llm");
    }
  }

  const currentProjectName =
    props.bootstrap?.projects.find((project) => project.id === props.selectedProjectId)?.name ?? "";
  const managed = props.bootstrap?.managedCodex === true;
  const draftLlmReady = managed ? props.accountStatus?.state === "ready" && !props.accountDisconnected && validPreference(props.accountStatus ?? null) : providerReady(props.settingsDraft.providers[0] ?? null);
  const draftImageReady = managed ? props.accountStatus?.state === "ready" && !props.accountDisconnected && props.accountStatus.imageGeneration === "available" : imageProviderReady(props.selectedImageProvider);

  const activeItem = NAV_ITEMS.find((item) => item.id === navSection) ?? NAV_ITEMS[0]!;

  function navItemDesc(id: SettingsNavSection, fallback: string): string {
    if (id === "project") return currentProjectName || "未选择项目";
    if (id === "ai") {
      return `文字 ${draftLlmReady ? "已连接" : managed ? "请登录并选择模型" : "未配置"} · 出图 ${draftImageReady ? "已验证" : managed ? "尚未验证" : "未配置"}`;
    }
    return fallback;
  }

  return (
    <div className="studio-settings-shell">
      {/* 中列：设置分区列表，样式对齐内容做图页左列工具项 */}
      <nav className="studio-settings-nav">
        {NAV_ITEMS.map((item) => {
          const active = navSection === item.id;
          const desc = navItemDesc(item.id, item.desc);
          return (
            <button
              key={item.id}
              type="button"
              className={`cc-tool-card studio-settings-nav__item${active ? " is-active" : ""}`}
              onClick={() => handleNavSelect(item.id)}
            >
              <span className="cc-tool-card__icon">{item.icon}</span>
              <span className="cc-tool-card__body">
                <span className="cc-tool-card__name">{item.name}</span>
                <span className="cc-tool-card__desc">{desc}</span>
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
          <span className="studio-settings-main__icon">{activeItem.icon}</span>
          <div>
            <h3>{activeItem.name}</h3>
            <p>{navItemDesc(activeItem.id, activeItem.desc)}</p>
          </div>
        </div>

        <div className="studio-settings-main__body">
          {navSection === "project" ? (
            <>
            <ProjectSelector
              bootstrap={props.bootstrap}
              selectedProjectId={props.selectedProjectId}
              newProjectName={props.newProjectName}
              onSelectProject={props.onSelectProject}
              onNewProjectNameChange={props.onNewProjectNameChange}
              onCreateProject={props.onCreateProject}
              onRemoveProject={props.onRemoveProject}
              onDeleteProject={props.onDeleteProject}
              onManageProject={props.onManageProject}
              variant="flat"
              hideLabel
            />
            <section className="project-selector project-selector--flat" aria-label="已有工程目录">
              <div className="project-selector__header">
                <span className="project-selector__label">已有工程目录</span>
                <button className="ghost-button" onClick={props.onAddWorkspaceDirectory}>添加已有文件夹</button>
              </div>
              <p className="muted">登记已有文件夹，在会话中选择工作目录。目录中的文件保持原样。</p>
              <div className="project-selector__list">
                {props.workspaceDirectories.map((directory) => <div className={`project-selector__item${directory.status !== "available" ? " is-missing" : ""}`} key={directory.cwd}>
                  <div className="project-selector__item-main" title={directory.cwd} style={{ flexDirection: "column", alignItems: "flex-start", cursor: "default" }}>
                    <span className="project-selector__item-name">{directory.name}</span>
                    <span className="muted" style={{ overflowWrap: "anywhere" }}>{directory.cwd}</span>
                    {directory.status !== "available" && <span className="project-selector__missing-note">{directory.error || "目录不可用，请检查文件夹位置"}</span>}
                  </div>
                  <div className="project-selector__item-actions"><button className="project-selector__action-btn" title="只移除登记，保留文件夹" aria-label={`移出工程目录${directory.name}`} onClick={() => props.onRemoveWorkspaceDirectory(directory.cwd)}>移出列表</button></div>
                </div>)}
              </div>
              {!props.workspaceDirectories.length && <p className="project-selector__empty">尚未登记已有文件夹</p>}
            </section>
            </>
          ) : navSection === "echo" ? (
            <EchoRulePanel directories={Array.from(new Map([
              ...props.workspaceDirectories.filter((directory) => directory.status === "available").map((directory) => [directory.cwd, { cwd: directory.cwd, name: directory.name }] as const),
              ...(props.bootstrap?.projects ?? []).filter((project) => project.status !== "missing").map((project) => [project.path, { cwd: project.path, name: project.name }] as const)
            ]).values())} />
          ) : navSection === "wechat" ? (
            <WechatSettings />
          ) : navSection === "knowledge" ? (
            <KnowledgeSettings />
          ) : navSection === "data" ? (
            <ConversationDataSettings bootstrap={props.bootstrap} directories={props.workspaceDirectories} onImported={(threadId, cwd) => props.onImportedConversation?.(threadId, cwd)} />
          ) : navSection === "connections" ? (
            <><section><h3>工具连接与应用</h3><p>账号授权的应用可能与同一账号的其他客户端共享。</p><ConversationNativePanel threadId="" initialAction="mcp" groups={["工具连接", "应用"]} embedded onClose={() => {}} onThread={() => {}} onRefresh={() => {}} onReview={async () => {}} /></section><GitHubRepositoryPanel /><LarkConnectionPanel /></>
          ) : navSection === "github" ? (
            <GitHubRepositoryPanel />
          ) : navSection === "lark" ? (
            <LarkConnectionPanel />
          ) : navSection === "workspace" ? (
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
          ) : navSection === "presets" ? (
            <PresetManager settingsDraft={props.settingsDraft} onSettingsChange={props.onSettingsChange} />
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
          )}
        </div>

        <div className="studio-settings-footer">
          <span className="studio-settings-version" title="应用版本与构建提交">
            {APP_VERSION}
          </span>
          <button className="studio-settings-save primary-button" onClick={props.onSaveSettings}>
            保存设置
          </button>
        </div>
      </main>
    </div>
  );
}
