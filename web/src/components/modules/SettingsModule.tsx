import type { Dispatch, SetStateAction } from "react";
import type { AppSettings, ImageProviderSecretConfig, ProviderSecretConfig } from "@core/types.js";
import type { BootstrapState } from "../../shared/contracts.js";
import type { SettingsSection } from "../../lib/helpers.js";
import { SettingsEditor } from "../SettingsEditor.js";
import { SettingsPreviewPanel } from "../SettingsPreviewPanel.js";
import { ProjectSelector } from "../ProjectSelector.js";
import { APP_VERSION } from "../../lib/app-version.js";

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
  const visibleSection: SettingsSection =
    props.activeSection === "llm" || props.activeSection === "image"
      ? props.activeSection
      : "workspace";

  const SECTIONS: { id: SettingsSection; label: string }[] = [
    { id: "workspace", label: "软件准备" },
    { id: "llm", label: "连接 AI" },
    { id: "image", label: "连接出图服务" },
  ];

  return (
    <div className="studio-settings-page">
      {/* 当前项目：原左导航的项目选择器移入设置页，靠前位置，功能完整保留 */}
      <div className="studio-settings-project">
        <h3 className="studio-settings-project__title">当前项目</h3>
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
      </div>

      <div className="studio-settings-shell">

      {/* 中栏：分区 tab + 表单内容 */}
      <div className="studio-settings-editor">
        {/* 分区 tab 横条 */}
        <div className="studio-settings-tabs">
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              className={`studio-settings-tab${visibleSection === s.id ? " is-active" : ""}`}
              onClick={() => props.onSectionChange(s.id)}
            >
              {s.label}
            </button>
          ))}
        </div>

        <div className="studio-settings-panel">
          <SettingsEditor
            activeSection={visibleSection}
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
        </div>
        <div className="studio-settings-footer">
          <span className="studio-settings-version" title="应用版本与构建提交">
            {APP_VERSION}
          </span>
          <button className="studio-settings-save primary-button" onClick={props.onSaveSettings}>
            保存设置
          </button>
        </div>
      </div>

      {/* 右栏：预览 */}
      <div className="studio-settings-preview">
        <SettingsPreviewPanel
          bootstrap={props.bootstrap}
          settingsDraft={props.settingsDraft}
          selectedImageProvider={props.selectedImageProvider}
          selectedProvider={props.settingsDraft.providers[0] ?? null}
          settingsTestPrompt={props.settingsTestPrompt}
          onSettingsTestPromptChange={props.onSettingsTestPromptChange}
          settingsTestImagePath={props.settingsTestImagePath}
          onGenerateSettingsTestImage={props.onGenerateSettingsTestImage}
          onOpenImageSettings={props.onOpenImageSettings}
          onOpenLlmSettings={props.onOpenLlmSettings}
        />
      </div>
      </div>
    </div>
  );
}
