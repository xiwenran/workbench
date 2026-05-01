import type { AppSettings, ImageProviderSecretConfig, ProviderSecretConfig } from "../../../../../packages/core/src/types.js";
import type { BootstrapState } from "../../shared/contracts.js";
import { defaultImageProviderLabel, imageKindLabel, imageProviderReady, providerKindLabel, providerReady, toFileUrl } from "../lib/helpers.js";

export function SettingsPreviewPanel(props: {
  bootstrap: BootstrapState | null;
  settingsDraft: AppSettings;
  selectedImageProvider: ImageProviderSecretConfig | null;
  selectedProvider: ProviderSecretConfig | null;
  settingsTestPrompt: string;
  onSettingsTestPromptChange: (value: string) => void;
  settingsTestImagePath: string;
  onGenerateSettingsTestImage: () => void;
  onOpenImageSettings: () => void;
  onOpenLlmSettings: () => void;
}) {
  const draftImageReady = imageProviderReady(props.selectedImageProvider);
  const draftLlmReady = providerReady(props.selectedProvider);

  return (
    <div className="settings-preview">
      {/* AI 连接状态 */}
      <div className="preview-section">
        <p className="preview-section-title">AI 连接</p>
        <div className={`connection-status-card ${draftLlmReady ? "ok" : ""}`}>
          <span className={draftLlmReady ? "status-dot on" : "status-dot"} />
          <span>
            {draftLlmReady
              ? providerKindLabel(props.selectedProvider!.kind) + " 已连接"
              : "未配置"}
          </span>
        </div>
        {!draftLlmReady ? (
          <button className="ghost-button" onClick={props.onOpenLlmSettings}>
            去配置 AI 连接
          </button>
        ) : null}
      </div>

      {/* 出图服务状态 */}
      <div className="preview-section">
        <p className="preview-section-title">出图服务</p>
        <div className={`connection-status-card ${draftImageReady ? "ok" : ""}`}>
          <span className={draftImageReady ? "status-dot on" : "status-dot"} />
          <span>
            {draftImageReady
              ? defaultImageProviderLabel(props.selectedImageProvider!, 0) + " 已连接"
              : "未配置"}
          </span>
        </div>
        {props.selectedImageProvider && (
          <div className="preview-chips">
            <span className="artifact-chip">{imageKindLabel(props.selectedImageProvider.kind)}</span>
            {props.selectedImageProvider.model ? (
              <span className="artifact-chip">{props.selectedImageProvider.model}</span>
            ) : null}
          </div>
        )}
        {!draftImageReady ? (
          <button className="ghost-button" onClick={props.onOpenImageSettings}>
            去配置出图服务
          </button>
        ) : null}
      </div>

      {/* 测试出图 */}
      {draftImageReady ? (
        <div className="preview-section">
          <p className="preview-section-title">测试出图</p>
          <textarea
            rows={4}
            value={props.settingsTestPrompt}
            onChange={(event) => props.onSettingsTestPromptChange(event.target.value)}
            maxLength={300}
          />
          <button className="primary-button" onClick={props.onGenerateSettingsTestImage}>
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
      ) : null}
    </div>
  );
}
