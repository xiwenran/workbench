import type { Dispatch, SetStateAction } from "react";
import { useEffect, useRef, useState } from "react";
import type { AppSettings, ImageProviderSecretConfig, ProviderSecretConfig } from "@core/types.js";
import type { BootstrapState } from "../../shared/contracts.js";
import type { SettingsSection } from "../../lib/helpers.js";
import { defaultImageProviderLabel, imageKindLabel, imageProviderReady, providerKindLabel, providerReady, toFileUrl } from "../../lib/helpers.js";
import { SettingsEditor } from "../SettingsEditor.js";
import { ProjectSelector } from "../ProjectSelector.js";
import { APP_VERSION } from "../../lib/app-version.js";

/** 设置页中列的四个分区：「当前项目」是本模块专属的虚拟分区，不进入 SettingsSection 类型 */
type SettingsNavSection = "project" | SettingsSection;

const NAV_ITEMS: { id: SettingsNavSection; icon: string; name: string; desc: string }[] = [
  { id: "project", icon: "📁", name: "当前项目", desc: "选择或新建要处理的项目" },
  { id: "workspace", icon: "🛠", name: "软件准备", desc: "项目保存位置与电脑准备情况" },
  { id: "llm", icon: "🤖", name: "连接 AI", desc: "翻译、改写用的 AI 服务" },
  { id: "image", icon: "🖼", name: "连接出图服务", desc: "配图 / 出图服务连接" }
];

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
  onApplyProviderPreset: (template: "gemini" | "claude" | "openai-compatible") => void;
  onApplyImageProviderPreset: (template: "google-gemini" | "openai-images" | "openai-compatible") => void;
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
  // 中列选中的分区：默认停在「当前项目」，避免项目选择又跑回页顶。
  // 只有外部显式跳转（如「去配置 AI 连接」按钮改了 props.activeSection）才跟着切换，
  // 组件挂载时的初始 activeSection 不覆盖默认的「当前项目」。
  const [navSection, setNavSection] = useState<SettingsNavSection>("project");
  const prevActiveSection = useRef(props.activeSection);
  useEffect(() => {
    if (props.activeSection !== prevActiveSection.current) {
      prevActiveSection.current = props.activeSection;
      setNavSection(props.activeSection);
    }
  }, [props.activeSection]);

  function handleNavSelect(id: SettingsNavSection) {
    setNavSection(id);
    if (id !== "project") {
      prevActiveSection.current = id;
      props.onSectionChange(id);
    }
  }

  const currentProjectName =
    props.bootstrap?.projects.find((project) => project.id === props.selectedProjectId)?.name ?? "";
  const draftLlmReady = providerReady(props.settingsDraft.providers[0] ?? null);
  const draftImageReady = imageProviderReady(props.selectedImageProvider);

  const activeItem = NAV_ITEMS.find((item) => item.id === navSection) ?? NAV_ITEMS[0]!;

  return (
    <div className="studio-settings-shell">
      {/* 中列：设置分区列表，样式对齐内容做图页左列工具项 */}
      <nav className="studio-settings-nav">
        {NAV_ITEMS.map((item) => {
          const active = navSection === item.id;
          const desc =
            item.id === "project"
              ? currentProjectName || "未选择项目"
              : item.id === "llm"
                ? draftLlmReady ? "已连接" : "未配置"
                : item.id === "image"
                  ? draftImageReady ? "已连接" : "未配置"
                  : item.desc;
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
              {(item.id === "llm" || item.id === "image") && (
                <span className={`studio-settings-nav__dot${(item.id === "llm" ? draftLlmReady : draftImageReady) ? " is-on" : ""}`} />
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
            <p>{activeItem.desc}</p>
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
              hideLabel
            />
          ) : (
            <>
              {navSection === "llm" && (
                <div className={`studio-settings-status${draftLlmReady ? " is-ok" : ""}`}>
                  <span className={`studio-settings-status__dot${draftLlmReady ? " is-on" : ""}`} />
                  <span className="studio-settings-status__text">
                    {draftLlmReady
                      ? `${providerKindLabel(props.settingsDraft.providers[0]!.kind)} 已连接`
                      : "AI 连接未配置"}
                  </span>
                </div>
              )}

              {navSection === "image" && (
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
              )}

              <SettingsEditor
                activeSection={navSection}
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

              {navSection === "image" && draftImageReady && (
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
