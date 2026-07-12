import type { Dispatch, SetStateAction } from "react";
import type { AppSettings, ImageProviderSecretConfig, ProviderSecretConfig } from "@core/types.js";
import type { BootstrapState } from "../shared/contracts.js";
import type { SettingsSection } from "../lib/helpers.js";
import { defaultImageProviderLabel, defaultProviderLabel, imageKindLabel, providerKindLabel } from "../lib/helpers.js";

export function SettingsEditor(props: {
  activeSection: SettingsSection;
  bootstrap: BootstrapState | null;
  settingsDraft: AppSettings;
  onSettingsChange: Dispatch<SetStateAction<AppSettings>>;
  onPickProjectDirectory: () => Promise<void>;
  onApplyProviderPreset: (
    template: "gemini" | "claude" | "openai-compatible" | "claude-cli" | "codex-cli" | "volcano-ark"
  ) => void;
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
          <h4>软件会自动使用你电脑上已有的工具</h4>
          <p className="muted">确认项目保存位置后，软件会自动检查电脑准备情况。</p>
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
                placeholder="~/Documents/Content Workbench Projects"
              />
              <button className="ghost-button" onClick={() => void props.onPickProjectDirectory()}>
                选择文件夹
              </button>
            </div>
          </label>
          <p className="muted">建议选择常用文件夹，例如「文稿」，或专门新建一个文件夹。</p>
          <label className="field-label settings-editor__repo-field">
            技能配置地址（GitHub 链接）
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
          <p className="muted">填入存放技能配置文件的 GitHub 地址后，可以在「技能」页面同步最新配置。</p>
          <article className="panel-card compact-panel">
            <p className="eyebrow">当前状态</p>
            <h3>当前准备情况</h3>
            <p>
              {props.bootstrap?.environment.tools.node.installed
                ? "电脑已经装好了跑程序需要的组件（Node.js）。"
                : "电脑还没装好跑程序需要的组件（Node.js），部分功能可能无法使用。"}
            </p>
            <p>
              {props.bootstrap?.environment.tools.chrome.installed
              ? "浏览器已经连接好，可以正常抓取网页内容。"
              : "浏览器还没连接上，暂时无法抓取网页内容，部分工具会受影响。"}
            </p>
          </article>
        </div>
      ) : null}

      {props.activeSection === "llm" ? (
        <div className="settings-block">
          <div className="section-head">
            <div>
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
            <button className="artifact-chip" onClick={() => props.onApplyProviderPreset("claude-cli")}>
              一键填 Claude 本机订阅
            </button>
            <button className="artifact-chip" onClick={() => props.onApplyProviderPreset("codex-cli")}>
              一键填 Codex 本机订阅
            </button>
            <button className="artifact-chip" onClick={() => props.onApplyProviderPreset("volcano-ark")}>
              一键填 火山方舟
            </button>
          </div>
          <p className="muted">选择模板后，软件会自动填好常见的网址和推荐设置，通常你只需要再填一个连接密码（API Key）。</p>
          {props.settingsDraft.providers.map((provider, index) => (
            <div key={`${provider.id}-${index}`} className="provider-card single-column">
              <div className="provider-card-head">
                <strong>{defaultProviderLabel(provider, index)}</strong>
                <div className="provider-card-head__meta">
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
              <p className="muted">连接名称会自动处理，通常你只需要选好服务、填一下模型版本和连接密码（API Key）。</p>
              <div className="provider-form-grid">
                <label className="field-label">
                  用哪家 AI
                  <select value={provider.kind} onChange={(event) => props.onProviderChange(index, { kind: event.target.value as ProviderSecretConfig["kind"] })}>
                    <option value="openai-compatible">通用 AI 服务</option>
                    <option value="anthropic">Claude 官方</option>
                    <option value="gemini">Google 官方</option>
                    <option value="claude-cli">Claude 订阅（用本机 Claude）</option>
                    <option value="codex-cli">Codex 订阅（用本机 Codex）</option>
                  </select>
                </label>
                <label className="field-label">
                  模型版本
                  <input value={provider.model ?? ""} onChange={(event) => props.onProviderChange(index, { model: event.target.value })} placeholder="例如: gemini-2.5-pro" />
                </label>
                {provider.kind !== "claude-cli" && provider.kind !== "codex-cli" && (
                  <>
                    <label className="field-label wide">
                      服务网址（选填）
                      <input value={provider.endpoint ?? ""} onChange={(event) => props.onProviderChange(index, { endpoint: event.target.value })} placeholder="大多数情况下可以留空，或填写服务商提供的网址" />
                    </label>
                    <label className="field-label wide">
                      连接密码（API Key）
                      <input
                        type="password"
                        value={provider.apiKey ?? ""}
                        onChange={(event) => props.onProviderChange(index, { apiKey: event.target.value })}
                        placeholder="填入后仅保存在本机"
                      />
                    </label>
                  </>
                )}
                {provider.kind === "claude-cli" && (
                  <p className="muted" style={{gridColumn: "1 / -1"}}>直接用你电脑上已登录的 Claude 账号，不用再填密码。请确认你已经在电脑终端（Terminal）里登录过 Claude。</p>
                )}
                {provider.kind === "codex-cli" && (
                  <p className="muted" style={{gridColumn: "1 / -1"}}>直接用你电脑上已登录的 Codex 账号，不用再填密码。请确认你已经在电脑终端（Terminal）里登录过 Codex（能运行 `codex` 命令）。</p>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {props.activeSection === "image" ? (
        <div className="settings-block">
          <div className="section-head">
            <div>
              <h4>连接生成图片用的服务</h4>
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
          <p className="muted">推荐先选择模板，再填一下连接密码（API Key）。大多数情况下，其他字段不用自己猜着填。</p>
          {props.settingsDraft.imageProviders.map((provider, index) => (
            <div key={`${provider.id}-${index}`} className="provider-card single-column">
              <div className="provider-card-head">
                <strong>{defaultImageProviderLabel(provider, index)}</strong>
                <div className="provider-card-head__meta">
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
              <p className="muted">连接名称会自动处理，通常你只需要选好服务、填一下图片版本和连接密码（API Key）。</p>
              <div className="provider-form-grid">
                <label className="field-label">
                  用哪家出图服务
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
                  服务网址（选填）
                  <input value={provider.endpoint ?? ""} onChange={(event) => props.onImageProviderChange(index, { endpoint: event.target.value })} placeholder={provider.kind === "google-images" ? "例如: https://generativelanguage.googleapis.com/v1beta" : "没有特殊需求可以留空"} />
                </label>
                <label className="field-label">
                  图片版本
                  <input value={provider.model ?? ""} onChange={(event) => props.onImageProviderChange(index, { model: event.target.value })} placeholder={provider.kind === "google-images" ? "例如: gemini-3-pro-image-preview" : "例如: gpt-image-1"} />
                </label>
                <label className="field-label wide">
                  连接密码（API Key）
                  <input
                    type="password"
                    value={provider.apiKey ?? ""}
                    onChange={(event) => props.onImageProviderChange(index, { apiKey: event.target.value })}
                    placeholder="填入后仅保存在本机"
                  />
                </label>
                {provider.kind === "openai-images" && (
                  <label className="field-label wide" style={{flexDirection: "row", alignItems: "center", gap: "8px"}}>
                    <input
                      type="checkbox"
                      checked={provider.useChatEndpoint ?? false}
                      onChange={(event) => props.onImageProviderChange(index, { useChatEndpoint: event.target.checked })}
                    />
                    如果这个服务不支持直接生成图片，勾选这里（改用聊天对话的方式生成图片）
                  </label>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
