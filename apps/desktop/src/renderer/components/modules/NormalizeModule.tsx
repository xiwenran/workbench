import type { BootstrapState } from "../../../shared/contracts.js";
import { defaultProviderLabel, providerKindLabel } from "../../lib/helpers.js";
import { ContentSourcePicker } from "./shared/ContentSourcePicker.js";

const TARGET_LANGUAGES = [
  { value: "zh-CN", label: "简体中文" },
  { value: "zh-TW", label: "繁体中文" },
  { value: "en-US", label: "英语 (English)" },
  { value: "ja-JP", label: "日语 (日本語)" },
  { value: "ko-KR", label: "韩语 (한국어)" },
  { value: "fr-FR", label: "法语 (Français)" },
  { value: "de-DE", label: "德语 (Deutsch)" },
  { value: "es-ES", label: "西班牙语 (Español)" },
  { value: "pt-BR", label: "葡萄牙语 (Português)" },
  { value: "ar", label: "阿拉伯语 (العربية)" },
];

function countWords(text: string): { chars: number; lines: number } {
  const trimmed = text.trim();
  if (!trimmed) return { chars: 0, lines: 0 };
  return {
    chars: trimmed.replace(/\s/g, "").length,
    lines: trimmed.split("\n").length,
  };
}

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
  onCopyNormalized: () => void;
  enhanceMode: "polish" | "summarize" | "expand";
  enhanceProviderId: string;
  enhancedPreview: string;
  onEnhanceModeChange: (mode: "polish" | "summarize" | "expand") => void;
  onEnhanceProviderChange: (id: string) => void;
  onEnhance: () => void;
}) {
  const hasProject = Boolean(props.selectedProjectId);
  const providers = props.bootstrap?.settings.providers ?? [];
  const stats = countWords(props.normalizedPreview);
  const transStats = countWords(props.translationPreview);
  const enhanceStats = countWords(props.enhancedPreview);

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
          <div className="section-label-row">
            <p className="section-label">格式规范化</p>
            {stats.chars > 0 && (
              <span className="section-stats">{stats.chars} 字 · {stats.lines} 行</span>
            )}
          </div>
          {props.normalizedPreview ? (
            <>
              <div className="preview-area">
                <pre className="content-preview">{props.normalizedPreview}</pre>
              </div>
              <button
                className="ghost-button small"
                onClick={props.onCopyNormalized}
              >
                复制正文
              </button>
            </>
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
          <div className="section-label-row">
            <p className="section-label">翻译</p>
            {transStats.chars > 0 && (
              <span className="section-stats">{transStats.chars} 字</span>
            )}
          </div>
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
              <select
                value={props.translationLanguage}
                onChange={(event) => props.onTranslationLanguageChange(event.target.value)}
              >
                {TARGET_LANGUAGES.map((l) => (
                  <option key={l.value} value={l.value}>{l.label}</option>
                ))}
              </select>
            </label>
            <label className="field-label">
              处理方式
              <select
                value={props.translationMode}
                onChange={(event) =>
                  props.onTranslationModeChange(event.target.value as typeof props.translationMode)
                }
              >
                <option value="quick">快速 — 速度优先</option>
                <option value="standard">标准 — 均衡处理</option>
                <option value="refined">精修 — 质量优先</option>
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
            {!props.normalizedPreview && providers.length > 0 && (
              <p className="settings-hint">需要先在「导入」模块导入内容。</p>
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

        {/* AI 润色 */}
        <div className="skill-section-block">
          <div className="section-label-row">
            <p className="section-label">AI 润色</p>
            {enhanceStats.chars > 0 && (
              <span className="section-stats">{enhanceStats.chars} 字</span>
            )}
          </div>
          <div className="form-stack">
            <label className="field-label">
              AI 服务
              <select
                value={props.enhanceProviderId}
                onChange={(event) => props.onEnhanceProviderChange(event.target.value)}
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
              处理方式
              <select
                value={props.enhanceMode}
                onChange={(event) =>
                  props.onEnhanceModeChange(event.target.value as typeof props.enhanceMode)
                }
              >
                <option value="polish">润色 — 改善表达，保持结构</option>
                <option value="summarize">提炼 — 压缩至核心摘要</option>
                <option value="expand">扩展 — 补充细节与案例</option>
              </select>
            </label>
            <button
              className="primary-button"
              disabled={!hasProject || !props.enhanceProviderId || !props.normalizedPreview}
              onClick={props.onEnhance}
            >
              开始润色
            </button>
            {!providers.length && (
              <p className="settings-hint">需要先在「设置」里配置 AI 连接。</p>
            )}
          </div>
          {props.enhancedPreview && (
            <div className="preview-area" style={{ marginTop: "12px" }}>
              <pre className="content-preview">{props.enhancedPreview}</pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
