import type { Dispatch, SetStateAction } from "react";
import type { AppSettings, ImageProviderSecretConfig, ProviderSecretConfig } from "../../../../../packages/core/src/types.js";
import type { BootstrapState } from "../../shared/contracts.js";
import type { SettingsSection } from "../lib/helpers.js";
import { defaultImageProviderLabel, defaultProviderLabel, imageKindLabel, providerKindLabel } from "../lib/helpers.js";

export function SettingsEditor(props: {
  activeSection: SettingsSection;
  bootstrap: BootstrapState | null;
  settingsDraft: AppSettings;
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
}) {
  return (
    <div className="settings-editor-inner">
      {props.activeSection === "workspace" ? (
        <div className="settings-block">
          <p className="eyebrow">SOFTWARE READY</p>
          <h4>软件会尽量自动调用你电脑上的能力</h4>
          <p className="muted">这里不需要你理解 Node、Bun 这些术语。你只需要确认项目保存位置，软件会自己去检查是否能运行。</p>
          <label className="field-label wide">
            项目保存位置
            <div className="field-with-action">
              <input
                value={props.settingsDraft.projectRoot}
                onChange={(event) =>
                  props.onSettingsChange((current) => ({
                    ...current,
                    projectRoot: event.target.value
                  }))
                }
                placeholder="/Users/you/Documents/Content Workbench Projects"
              />
              <button className="ghost-button" onClick={() => void props.onPickProjectDirectory()}>
                选择文件夹
              </button>
            </div>
          </label>
          <p className="muted">建议选一个你平时容易找到的位置，比如"文稿"或单独的新文件夹。</p>
          <label className="field-label" style={{ marginTop: 16 }}>
            GitHub 技能库地址
            <input
              value={props.settingsDraft.skillsRepoUrl ?? ""}
              onChange={(event) =>
                props.onSettingsChange((current) => ({
                  ...current,
                  skillsRepoUrl: event.target.value
                }))
              }
              placeholder="https://github.com/your-account/your-skills"
            />
          </label>
          <p className="muted">填入你存放 Skill JSON 文件的 GitHub 仓库地址，然后去"技能"模块点同步按钮即可拉取。</p>
          <article className="panel-card compact-panel">
            <p className="eyebrow">STATUS</p>
            <h3>当前准备情况</h3>
            <p>
              {props.bootstrap?.environment.tools.node.installed
                ? "软件已经找到本机运行组件。"
                : "软件还没找到可用的运行组件，我会继续帮你补齐。"}
            </p>
            <p>
              {props.bootstrap?.environment.tools.chrome.installed
                ? "浏览器能力已经可用。"
                : "浏览器能力还没接好，暂时会影响部分抓取和自动化能力。"}
            </p>
          </article>
        </div>
      ) : null}

      {props.activeSection === "llm" ? (
        <div className="settings-block">
          <div className="section-head">
            <div>
              <p className="eyebrow">CONNECT AI</p>
              <h4>连接文字处理用的 AI</h4>
            </div>
            <button className="ghost-button" onClick={props.onAddProvider}>
              添加
            </button>
          </div>
          <div className="artifact-list">
            <button className="artifact-chip" onClick={() => props.onApplyProviderPreset("gemini")}>
              一键填 Google 官方
            </button>
            <button className="artifact-chip" onClick={() => props.onApplyProviderPreset("claude")}>
              一键填 Claude 官方
            </button>
            <button className="artifact-chip" onClick={() => props.onApplyProviderPreset("openai-compatible")}>
              一键填通用服务
            </button>
          </div>
          <p className="muted">点一下模板，软件会自动填好常见地址和推荐内容。你通常只需要再补连接密钥。</p>
          {props.settingsDraft.providers.map((provider, index) => (
            <div key={`${provider.id}-${index}`} className="provider-card single-column">
              <div className="provider-card-head">
                <strong>{defaultProviderLabel(provider, index)}</strong>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span className="status-pill draft">{providerKindLabel(provider.kind)}</span>
                  {props.settingsDraft.providers.length > 1 && (
                    <button
                      className="provider-delete-btn"
                      onClick={() => props.onRemoveProvider(index)}
                      title="删除此连接"
                    >✕</button>
                  )}
                </div>
              </div>
              <p className="muted">连接名称会自动处理，你通常只需要选服务、填推荐内容版本和连接密钥。</p>
              <div className="provider-form-grid">
                <label className="field-label">
                  你要连接哪家 AI
                  <select value={provider.kind} onChange={(event) => props.onProviderChange(index, { kind: event.target.value as ProviderSecretConfig["kind"] })}>
                    <option value="openai-compatible">通用 AI 服务</option>
                    <option value="anthropic">Claude 官方</option>
                    <option value="gemini">Google 官方</option>
                  </select>
                </label>
                <label className="field-label">
                  推荐内容版本
                  <input value={provider.model ?? ""} onChange={(event) => props.onProviderChange(index, { model: event.target.value })} placeholder="例如: gemini-2.5-pro" />
                </label>
                <label className="field-label wide">
                  服务地址
                  <input value={provider.endpoint ?? ""} onChange={(event) => props.onProviderChange(index, { endpoint: event.target.value })} placeholder="大多数情况下可以留空，或填服务商给你的地址" />
                </label>
                <label className="field-label wide">
                  连接密钥
                  <input
                    type="password"
                    value={provider.apiKey ?? ""}
                    onChange={(event) => props.onProviderChange(index, { apiKey: event.target.value })}
                    placeholder="填入后仅保存在本机"
                  />
                </label>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {props.activeSection === "image" ? (
        <div className="settings-block">
          <div className="section-head">
            <div>
              <p className="eyebrow">CONNECT IMAGE</p>
              <h4>连接出图服务</h4>
            </div>
            <button className="ghost-button" onClick={props.onAddImageProvider}>
              添加
            </button>
          </div>
          <div className="artifact-list">
            <button className="artifact-chip" onClick={() => props.onApplyImageProviderPreset("google-gemini")}>
              一键填 Google 官方
            </button>
            <button className="artifact-chip" onClick={() => props.onApplyImageProviderPreset("openai-images")}>
              一键填 OpenAI 官方
            </button>
            <button className="artifact-chip" onClick={() => props.onApplyImageProviderPreset("openai-compatible")}>
              一键填通用出图服务
            </button>
          </div>
          <p className="muted">推荐先点模板，再填连接密钥。大多数情况下，其他字段都不用自己猜。</p>
          {props.settingsDraft.imageProviders.map((provider, index) => (
            <div key={`${provider.id}-${index}`} className="provider-card single-column">
              <div className="provider-card-head">
                <strong>{defaultImageProviderLabel(provider, index)}</strong>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span className="status-pill draft">{imageKindLabel(provider.kind)}</span>
                  {props.settingsDraft.imageProviders.length > 1 && (
                    <button
                      className="provider-delete-btn"
                      onClick={() => props.onRemoveImageProvider(index)}
                      title="删除此连接"
                    >✕</button>
                  )}
                </div>
              </div>
              <p className="muted">出图连接名称会自动处理，你通常只需要选服务、填图片版本和连接密钥。</p>
              <div className="provider-form-grid">
                <label className="field-label">
                  出图服务
                  <select value={provider.kind} onChange={(event) => props.onImageProviderChange(index, { kind: event.target.value as ImageProviderSecretConfig["kind"] })}>
                    <option value="openai-images">通用出图服务</option>
                    <option value="google-images">Google 官方出图</option>
                  </select>
                </label>
                <label className="field-label">
                  图片大小
                  <input value={provider.size ?? ""} onChange={(event) => props.onImageProviderChange(index, { size: event.target.value })} placeholder="例如: 1536x1024" />
                </label>
                <label className="field-label wide">
                  服务地址
                  <input value={provider.endpoint ?? ""} onChange={(event) => props.onImageProviderChange(index, { endpoint: event.target.value })} placeholder={provider.kind === "google-images" ? "例如: https://generativelanguage.googleapis.com/v1beta" : "没有特殊需求可以留空"} />
                </label>
                <label className="field-label">
                  图片版本
                  <input value={provider.model ?? ""} onChange={(event) => props.onImageProviderChange(index, { model: event.target.value })} placeholder={provider.kind === "google-images" ? "例如: gemini-3-pro-image-preview" : "例如: gpt-image-1"} />
                </label>
                <label className="field-label wide">
                  连接密钥
                  <input
                    type="password"
                    value={provider.apiKey ?? ""}
                    onChange={(event) => props.onImageProviderChange(index, { apiKey: event.target.value })}
                    placeholder="填入后仅保存在本机"
                  />
                </label>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
