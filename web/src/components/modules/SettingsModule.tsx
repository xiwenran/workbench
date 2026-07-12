import type { Dispatch, SetStateAction } from "react";
import { useEffect, useRef, useState } from "react";
import type { AppSettings, ImageProviderSecretConfig, ProviderSecretConfig } from "@core/types.js";
import type { BootstrapState } from "../../shared/contracts.js";
import type { SettingsSection } from "../../lib/helpers.js";
import { defaultImageProviderLabel, imageKindLabel, imageProviderReady, providerKindLabel, providerReady, toFileUrl } from "../../lib/helpers.js";
import { SettingsEditor } from "../SettingsEditor.js";
import { ProjectSelector } from "../ProjectSelector.js";
import { APP_VERSION } from "../../lib/app-version.js";

/** 设置页中列的三个分区：「项目管理」是本模块专属的虚拟分区；「AI 服务」合并了 llm + image 两个 SettingsSection */
type SettingsNavSection = "project" | "workspace" | "ai";

const NAV_ITEMS: { id: SettingsNavSection; icon: string; name: string; desc: string }[] = [
  { id: "project", icon: "📁", name: "项目管理", desc: "选择、新建、删除项目" },
  { id: "workspace", icon: "🛠", name: "软件准备", desc: "项目保存位置与电脑准备情况" },
  { id: "ai", icon: "🤖", name: "AI 服务", desc: "文字引擎与出图引擎的连接" }
];

/** 外部（如「去配置 AI 连接」按钮）传入的 llm/image 都归到本模块的「AI 服务」虚拟分区 */
function toNavSection(section: SettingsSection): SettingsNavSection {
  if (section === "llm" || section === "image") return "ai";
  return "workspace";
}

export function SettingsModule(props: {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  newProjectName: string;
  onSelectProject: (id: string) => void;
  onNewProjectNameChange: (name: string) => void;
  onCreateProject: () => void;
  onRemoveProject: (id: string) => void;
  onDeleteProject: (id: string) => void;
  onManageProject: (id: string) => void;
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
    template: "google-gemini" | "openai-images" | "openai-compatible" | "volcano-ark"
  ) => void;
  onProviderChange: (index: number, patch: Partial<ProviderSecretConfig>) => void;
  onImageProviderChange: (index: number, patch: Partial<ImageProviderSecretConfig>) => void;
  onImagineRunnerChange: (patch: Partial<NonNullable<AppSettings["imagineRunner"]>>) => void;
  onExtensionChange: (index: number, url: string) => void;
  onAddProvider: () => void;
  onAddImageProvider: () => void;
  onAddExtension: () => void;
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
  const [navSection, setNavSection] = useState<SettingsNavSection>("project");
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
  const draftLlmReady = providerReady(props.settingsDraft.providers[0] ?? null);
  const draftImageReady = imageProviderReady(props.selectedImageProvider);

  const activeItem = NAV_ITEMS.find((item) => item.id === navSection) ?? NAV_ITEMS[0]!;

  function navItemDesc(id: SettingsNavSection, fallback: string): string {
    if (id === "project") return currentProjectName || "未选择项目";
    if (id === "ai") {
      return `文字 ${draftLlmReady ? "已连接" : "未配置"} · 出图 ${draftImageReady ? "已连接" : "未配置"}`;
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
              onImagineRunnerChange={props.onImagineRunnerChange}
              onExtensionChange={props.onExtensionChange}
              onAddProvider={props.onAddProvider}
              onAddImageProvider={props.onAddImageProvider}
              onAddExtension={props.onAddExtension}
              onRemoveProvider={props.onRemoveProvider}
              onRemoveImageProvider={props.onRemoveImageProvider}
            />
          ) : (
            <>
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
                  onImagineRunnerChange={props.onImagineRunnerChange}
                  onExtensionChange={props.onExtensionChange}
                  onAddProvider={props.onAddProvider}
                  onAddImageProvider={props.onAddImageProvider}
                  onAddExtension={props.onAddExtension}
                  onRemoveProvider={props.onRemoveProvider}
                  onRemoveImageProvider={props.onRemoveImageProvider}
                />
              </section>

              {/* 出图引擎 */}
              <section className="studio-settings-ai-block">
                <div className="studio-settings-ai-block__head">
                  <h4>出图引擎</h4>
                  <p className="muted">出图必须连接一个出图服务。</p>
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
                  onImagineRunnerChange={props.onImagineRunnerChange}
                  onExtensionChange={props.onExtensionChange}
                  onAddProvider={props.onAddProvider}
                  onAddImageProvider={props.onAddImageProvider}
                  onAddExtension={props.onAddExtension}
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
