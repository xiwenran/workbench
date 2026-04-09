import type { Dispatch, SetStateAction } from "react";
import type { AppSettings, ImageProviderSecretConfig, ProviderSecretConfig } from "../../../../../../packages/core/src/types.js";
import type { BootstrapState } from "../../../shared/contracts.js";
import type { SettingsSection } from "../../lib/helpers.js";
import { SettingsEditor } from "../SettingsEditor.js";
import { SettingsPreviewPanel } from "../SettingsPreviewPanel.js";

export function SettingsModule(props: {
  bootstrap: BootstrapState | null;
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

  return (
    <div className="settings-layout">
      <div className="settings-editor-area">
        <SettingsEditor
          activeSection={visibleSection}
          onSectionChange={props.onSectionChange}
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
        />
        <div className="settings-actions">
          <button className="primary-button" onClick={props.onSaveSettings}>
            保存设置
          </button>
        </div>
      </div>

      <div className="settings-preview-area">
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
  );
}
