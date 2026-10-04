import type { Dispatch, SetStateAction } from "react";
import type { AppSettings, ImageProviderSecretConfig, ProviderSecretConfig } from "@core/types.js";
import type { BootstrapState } from "../shared/contracts.js";
import type { SettingsSection } from "../lib/helpers.js";
import { defaultImageProviderLabel, defaultProviderLabel, imageKindLabel, providerKindLabel } from "../lib/helpers.js";
import {
  IMAGE_MODEL_OPTIONS_GENERIC,
  IMAGE_MODEL_OPTIONS_VOLCANO,
  IMAGE_SIZE_OPTIONS,
  TEXT_MODEL_OPTIONS_GENERIC,
  TEXT_MODEL_OPTIONS_VOLCANO,
  isVolcanoEndpoint
} from "../lib/presets.js";

const CUSTOM_OPTION_VALUE = "__custom__";

/** 可枚举字段的下拉 + 自定义输入：值命中选项列表时显示对应选项，否则自动落到「自定义…」并回填文本框 */
function SelectOrCustomField(props: {
  label: string;
  value: string;
  options: string[];
  onChange: (value: string) => void;
  placeholder?: string;
  wide?: boolean;
}) {
  const { label, value, options, onChange, placeholder, wide } = props;
  const selectValue = options.includes(value) ? value : CUSTOM_OPTION_VALUE;
  return (
    <label className={`field-label${wide ? " wide" : ""}`}>
      {label}
      <select
        value={selectValue}
        onChange={(event) => {
          const next = event.target.value;
          onChange(next === CUSTOM_OPTION_VALUE ? "" : next);
        }}
      >
        {options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
        <option value={CUSTOM_OPTION_VALUE}>自定义…</option>
      </select>
      {selectValue === CUSTOM_OPTION_VALUE && (
        <input value={value} onChange={(event) => onChange(event.target.value)} placeholder={placeholder} />
      )}
    </label>
  );
}

export function SettingsEditor(props: {
  activeSection: SettingsSection;
  bootstrap: BootstrapState | null;
  settingsDraft: AppSettings;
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
            旧版工作流配置地址（GitHub 链接）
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
          <p className="muted">此地址用于旧版 JSON 工作流配置同步。Codex 原生技能请在「技能管理」中按工作目录查看；登记来源不会安装技能。</p>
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
          <div className="settings-block__actions">
            <button className="ghost-button" onClick={props.onAddProvider}>
              添加
            </button>
          </div>
          <div className="artifact-list">
            <button className="artifact-chip" onClick={() => props.onApplyProviderPreset("claude-cli")}>
              一键填 Claude 本机订阅
            </button>
            <button className="artifact-chip" onClick={() => props.onApplyProviderPreset("codex-cli")}>
              一键填 Codex 本机订阅
            </button>
            <button className="artifact-chip" onClick={() => props.onApplyProviderPreset("openai-compatible")}>
              新建兼容 API 连接
            </button>
          </div>
          <p className="muted">使用备用连接时，请按服务商说明填写兼容 API 的网址、模型和连接密码。</p>
          {props.settingsDraft.providers.map((provider, index) => {
            const isCliKind = provider.kind === "claude-cli" || provider.kind === "codex-cli";
            const textModelOptions = isVolcanoEndpoint(provider.endpoint) ? TEXT_MODEL_OPTIONS_VOLCANO : TEXT_MODEL_OPTIONS_GENERIC;
            return (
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
                <p className="muted">
                  {isCliKind
                    ? "连接名称会自动处理，选好服务即可，不需要再填其他内容。"
                    : "连接名称会自动处理，通常你只需要选好服务、选一下模型版本、填一下连接密码（API Key）。"}
                </p>
                <div className="provider-form-grid">
                  <label className="field-label">
                    用哪家 AI
                    <select value={provider.kind} onChange={(event) => props.onProviderChange(index, { kind: event.target.value as ProviderSecretConfig["kind"] })}>
                      <option value="openai-compatible">通用 AI 服务</option>
                      <option value="claude-cli">Claude 订阅（用本机 Claude）</option>
                      <option value="codex-cli">Codex 订阅（用本机 Codex）</option>
                    </select>
                  </label>
                  {!isCliKind && (
                    <>
                      <SelectOrCustomField
                        label="模型版本"
                        value={provider.model ?? ""}
                        options={textModelOptions}
                        onChange={(value) => props.onProviderChange(index, { model: value })}
                        placeholder="例如: gpt-4o"
                      />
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
                    <p className="muted" style={{ gridColumn: "1 / -1" }}>直接用你电脑上已登录的 Claude 账号，不用再填密码、不用选模型版本。请确认你已经在电脑终端（Terminal）里登录过 Claude。</p>
                  )}
                  {provider.kind === "codex-cli" && (
                    <p className="muted" style={{ gridColumn: "1 / -1" }}>直接用你电脑上已登录的 Codex 账号，不用再填密码、不用选模型版本。请确认你已经在电脑终端（Terminal）里登录过 Codex（能运行 `codex` 命令）。</p>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {props.activeSection === "image" ? (
        <div className="settings-block">
          <label className="field-label wide settings-default-provider">
            默认出图连接
            <select
              value={props.settingsDraft.defaultImageProviderId ?? props.settingsDraft.imageProviders[0]?.id ?? ""}
              onChange={(event) => props.onSettingsChange((current) => ({ ...current, defaultImageProviderId: event.target.value }))}
            >
              {props.settingsDraft.imageProviders.map((provider, index) => (
                <option key={provider.id} value={provider.id}>{defaultImageProviderLabel(provider, index)}</option>
              ))}
            </select>
          </label>
          {props.settingsDraft.defaultImageProviderId && !props.settingsDraft.imageProviders.some((provider) => provider.id === props.settingsDraft.defaultImageProviderId) ? (
            <p role="alert" className="preset-manager__error">默认出图连接已不存在，请重新选择。</p>
          ) : null}
          <div className="settings-block__actions">
            <button className="ghost-button" onClick={props.onAddImageProvider}>
              添加备用连接
            </button>
          </div>
          <div className="artifact-list">
            <button className="artifact-chip" onClick={() => props.onApplyImageProviderPreset("codex-cli")}>
              一键填 Codex 本机订阅
            </button>
            <button className="artifact-chip" onClick={() => props.onApplyImageProviderPreset("openai-compatible")}>
              新建兼容 API 连接
            </button>
          </div>
          <p className="muted">本机 Codex 无需连接密码。备用连接请填写服务商提供的兼容 API 地址、模型和密码。</p>
          {props.settingsDraft.imageProviders.map((provider, index) => {
            const isGoogle = provider.kind === "google-images";
            const isCodexCli = provider.kind === "codex-cli";
            const imageModelOptions = isVolcanoEndpoint(provider.endpoint) ? IMAGE_MODEL_OPTIONS_VOLCANO : IMAGE_MODEL_OPTIONS_GENERIC;
            return (
              <div key={`${provider.id}-${index}`} className="provider-card single-column">
                <div className="provider-card-head">
                  <strong>{defaultImageProviderLabel(provider, index)}</strong>
                  <div className="provider-card-head__meta">
                    <span className="status-pill draft">{isGoogle ? "旧连接 · Google 官方出图" : imageKindLabel(provider.kind)}</span>
                    {props.settingsDraft.imageProviders.length > 1 && (
                      <button
                        className="provider-delete-btn"
                        onClick={() => props.onRemoveImageProvider(index)}
                        title="删除此连接"
                      >✕</button>
                    )}
                  </div>
                </div>
                <p className="muted">
                  {isCodexCli
                    ? "连接名称会自动处理，选好服务即可，不需要再填其他内容。"
                    : "连接名称会自动处理，通常你只需要选好服务、选一下图片版本、填一下连接密码（API Key）。"}
                </p>
                <div className="provider-form-grid">
                  <label className="field-label">
                    用哪家出图服务
                    <select value={provider.kind} onChange={(event) => props.onImageProviderChange(index, { kind: event.target.value as ImageProviderSecretConfig["kind"] })}>
                      <option value="openai-images">兼容 API 出图服务</option>
                      {isGoogle ? <option value="google-images">Google 官方出图（旧连接）</option> : null}
                      <option value="codex-cli">Codex 订阅（用本机 Codex）</option>
                    </select>
                  </label>
                  {isCodexCli ? (
                    <p className="muted" style={{ gridColumn: "1 / -1" }}>直接用你电脑上已登录的 Codex 账号出图，不用再填密码、不用选图片版本或图片大小。请确认你已经在电脑终端（Terminal）里登录过 Codex（能运行 `codex` 命令）。</p>
                  ) : (
                    <>
                      {isGoogle ? (
                        <label className="field-label">
                          图片版本
                          <input value={provider.model ?? ""} onChange={(event) => props.onImageProviderChange(index, { model: event.target.value })} placeholder="例如: gemini-3-pro-image-preview" />
                        </label>
                      ) : (
                        <SelectOrCustomField
                          label="图片版本"
                          value={provider.model ?? ""}
                          options={imageModelOptions}
                          onChange={(value) => props.onImageProviderChange(index, { model: value })}
                          placeholder="例如: gpt-image-1"
                        />
                      )}
                      <SelectOrCustomField
                        label="图片大小"
                        value={provider.size ?? ""}
                        options={IMAGE_SIZE_OPTIONS}
                        onChange={(value) => props.onImageProviderChange(index, { size: value })}
                        placeholder="例如: 1536x1024"
                        wide
                      />
                      <label className="field-label wide">
                        服务网址
                        <input value={provider.endpoint ?? ""} onChange={(event) => props.onImageProviderChange(index, { endpoint: event.target.value })} placeholder={isGoogle ? "原有 Google 服务网址" : "填写兼容 API 地址"} />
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
                    </>
                  )}
                  {provider.kind === "openai-images" && (
                    <label className="field-label wide checkbox-field">
                      <input
                        type="checkbox"
                        checked={provider.useChatEndpoint ?? false}
                        onChange={(event) => props.onImageProviderChange(index, { useChatEndpoint: event.target.checked })}
                      />
                      <span>如果这个服务不支持直接生成图片，勾选这里（改用聊天对话的方式生成图片）</span>
                    </label>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
