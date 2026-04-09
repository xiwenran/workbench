import type { BootstrapState } from "../../../shared/contracts.js";
import { defaultProviderLabel, providerKindLabel } from "../../lib/helpers.js";
import { ContentSourcePicker } from "./shared/ContentSourcePicker.js";

export function NormalizeModule(props: {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  normalizedPreview: string;
  translationPreview: string;
  translationProviderId: string;
  translationLanguage: string;
  translationMode: "quick" | "standard" | "refined";
  onSelectProject: (id: string) => void;
  onTranslationProviderChange: (id: string) => void;
  onTranslationLanguageChange: (value: string) => void;
  onTranslationModeChange: (mode: "quick" | "standard" | "refined") => void;
  onTranslate: () => void;
}) {
  const hasProject = Boolean(props.selectedProjectId);
  const providers = props.bootstrap?.settings.providers ?? [];

  return (
    <div className="normalize-layout">
      <div className="import-header">
        <h2 className="module-title">整理</h2>
        <p className="module-subtitle">规范化正文格式，或将内容翻译为其他语言</p>
      </div>

      <ContentSourcePicker
        bootstrap={props.bootstrap}
        selectedProjectId={props.selectedProjectId}
        onSelectProject={props.onSelectProject}
      />

      <div className="skill-sections">
        {/* 格式规范化 */}
        <div className="skill-section-block">
          <p className="section-label">格式规范化</p>
          {props.normalizedPreview ? (
            <div className="preview-area">
              <pre className="content-preview">{props.normalizedPreview}</pre>
            </div>
          ) : (
            <div className="empty-state">
              <span className="empty-icon">✏️</span>
              <p className="empty-title">还没有整理好的正文</p>
              <p className="empty-desc">先在「导入」模块导入内容，整理结果会自动出现在这里。</p>
            </div>
          )}
        </div>

        {/* 翻译 */}
        <div className="skill-section-block">
          <p className="section-label">翻译</p>
          <div className="form-stack">
            <label className="field-label">
              AI 服务
              <select
                value={props.translationProviderId}
                onChange={(event) => props.onTranslationProviderChange(event.target.value)}
              >
                <option value="">选择 AI 连接</option>
                {providers.map((provider, index) => (
                  <option key={provider.id} value={provider.id}>
                    {defaultProviderLabel(provider, index)} / {providerKindLabel(provider.kind)}
                  </option>
                ))}
              </select>
            </label>
            <label className="field-label">
              目标语言
              <input
                value={props.translationLanguage}
                onChange={(event) => props.onTranslationLanguageChange(event.target.value)}
                placeholder="zh-CN / en-US / ja-JP"
              />
            </label>
            <label className="field-label">
              处理方式
              <select
                value={props.translationMode}
                onChange={(event) =>
                  props.onTranslationModeChange(event.target.value as typeof props.translationMode)
                }
              >
                <option value="quick">快速</option>
                <option value="standard">标准</option>
                <option value="refined">精修</option>
              </select>
            </label>
            <button
              className="primary-button"
              disabled={!hasProject || !props.translationProviderId || !props.normalizedPreview}
              onClick={props.onTranslate}
            >
              开始翻译
            </button>
            {!providers.length && (
              <p className="settings-hint">需要先在「设置」里配置 AI 连接。</p>
            )}
          </div>

          {props.translationPreview ? (
            <div className="preview-area" style={{ marginTop: "12px" }}>
              <pre className="content-preview">{props.translationPreview}</pre>
            </div>
          ) : (
            <p className="muted" style={{ marginTop: "12px", fontSize: "13px" }}>
              翻译完成后显示在这里。
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
