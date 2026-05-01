import { useState } from "react";

import type { BootstrapState } from "../../../shared/contracts.js";
import { defaultProviderLabel, providerKindLabel } from "../../lib/helpers.js";
import type { NextStepModule } from "../../../shared/project-stage.js";

const TARGET_LANGUAGES = [
  { value: "zh-CN", label: "中文" },
  { value: "zh-TW", label: "繁体中文" },
  { value: "en-US", label: "英文" },
  { value: "ja-JP", label: "日语 (日本語)" },
  { value: "ko-KR", label: "韩语 (한국어)" },
  { value: "fr-FR", label: "法语 (Français)" },
  { value: "de-DE", label: "德语 (Deutsch)" },
  { value: "es-ES", label: "西班牙语 (Español)" },
  { value: "pt-BR", label: "葡萄牙语 (Português)" },
  { value: "ar", label: "阿拉伯语 (العربية)" },
];

type RightTab = "translate" | "enhance";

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
  onTranslate: (extra: string) => void;
  onCopyNormalized: () => void;
  enhancedPreview: string;
  enhanceQuotes: boolean;
  enhanceSpacing: boolean;
  enhanceEmphasis: boolean;
  onEnhanceQuotesChange: (value: boolean) => void;
  onEnhanceSpacingChange: (value: boolean) => void;
  onEnhanceEmphasisChange: (value: boolean) => void;
  onEnhance: () => void;
  onGotoModule?: (module: NextStepModule) => void;
}) {
  const [translateExtra, setTranslateExtra] = useState("");
  const [activeTab, setActiveTab] = useState<RightTab>("translate");

  const hasProject = Boolean(props.selectedProjectId);
  const providers = props.bootstrap?.settings.providers ?? [];
  const stats = countWords(props.normalizedPreview);
  const transStats = countWords(props.translationPreview);
  const enhanceStats = countWords(props.enhancedPreview);

  const hasNormalized = Boolean(props.normalizedPreview);

  return (
    <div className="studio-normalize-shell">
      <div className="studio-normalize-header">
        <h2 className="module-title">整理</h2>
        <p className="module-subtitle">规范化正文格式，或将内容翻译为其他语言</p>
      </div>

      <div className="studio-normalize-grid">
        {/* 左栏：整理后正文 */}
        <section className="studio-normalize-pane">
          <div className="studio-normalize-pane__header">
            <span className="studio-normalize-pane__title">整理后正文</span>
            <div className="studio-normalize-pane__meta">
              {stats.chars > 0 && (
                <span className="studio-normalize-pane__count">
                  {stats.chars} 字 · {stats.lines} 行
                </span>
              )}
              {props.enhancedPreview && (
                <span className="studio-normalize-chip">已优化</span>
              )}
            </div>
          </div>

          {hasNormalized ? (
            <>
              <pre className="studio-normalize-textarea" aria-label="整理后正文">
                {props.normalizedPreview}
              </pre>
              <div className="studio-normalize-pane__actions">
                <button className="studio-btn-ghost" onClick={props.onCopyNormalized}>
                  复制正文
                </button>
              </div>
            </>
          ) : (
            <div className="studio-normalize-empty">
              <span className="studio-normalize-empty__icon">✏️</span>
              <p className="studio-normalize-empty__title">还没有整理好的正文</p>
              <p className="studio-normalize-empty__desc">
                先在「导入」模块导入内容，整理结果会自动出现在这里。
              </p>
              {props.onGotoModule && (
                <button
                  className="studio-btn-outline"
                  onClick={() => props.onGotoModule?.("import")}
                >
                  去导入
                </button>
              )}
            </div>
          )}
        </section>

        {/* 右栏：翻译 / 排版优化 */}
        <section className="studio-normalize-pane">
          <div className="studio-normalize-tabs">
            <button
              className={`studio-normalize-tab ${activeTab === "translate" ? "is-active" : ""}`}
              onClick={() => setActiveTab("translate")}
            >
              翻译结果
              {transStats.chars > 0 && (
                <span className="studio-normalize-tab__count">{transStats.chars}</span>
              )}
            </button>
            <button
              className={`studio-normalize-tab ${activeTab === "enhance" ? "is-active" : ""}`}
              onClick={() => setActiveTab("enhance")}
            >
              排版优化
              {enhanceStats.chars > 0 && (
                <span className="studio-normalize-tab__count">{enhanceStats.chars}</span>
              )}
            </button>
          </div>

          {activeTab === "translate" && (
            <div className="studio-normalize-tab-body">
              <div className="studio-normalize-fields">
                <label className="studio-normalize-field">
                  <span className="studio-normalize-field__label">AI 服务</span>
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
                <label className="studio-normalize-field">
                  <span className="studio-normalize-field__label">目标语言</span>
                  <select
                    value={props.translationLanguage}
                    onChange={(event) => props.onTranslationLanguageChange(event.target.value)}
                  >
                    {TARGET_LANGUAGES.map((l) => (
                      <option key={l.value} value={l.value}>
                        {l.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="studio-normalize-field">
                  <span className="studio-normalize-field__label">处理方式</span>
                  <select
                    value={props.translationMode}
                    onChange={(event) =>
                      props.onTranslationModeChange(
                        event.target.value as typeof props.translationMode
                      )
                    }
                  >
                    <option value="quick">快速 — 速度优先</option>
                    <option value="standard">标准 — 均衡处理</option>
                    <option value="refined">精修 — 质量优先</option>
                  </select>
                </label>
              </div>

              {props.translationPreview ? (
                <pre className="studio-normalize-textarea" aria-label="翻译结果">
                  {props.translationPreview}
                </pre>
              ) : (
                <div className="studio-normalize-empty studio-normalize-empty--slim">
                  <p className="studio-normalize-empty__desc">
                    配置好目标语言，点击下方「开始翻译」即可生成。
                  </p>
                </div>
              )}
            </div>
          )}

          {activeTab === "enhance" && (
            <div className="studio-normalize-tab-body">
              <div className="studio-normalize-checks">
                <label className="studio-normalize-check">
                  <input
                    type="checkbox"
                    checked={props.enhanceQuotes}
                    onChange={(event) => props.onEnhanceQuotesChange(event.target.checked)}
                  />
                  <span>替换 ASCII 引号为全角引号</span>
                </label>
                <label className="studio-normalize-check">
                  <input
                    type="checkbox"
                    checked={props.enhanceSpacing}
                    onChange={(event) => props.onEnhanceSpacingChange(event.target.checked)}
                  />
                  <span>自动补齐中英文间距</span>
                </label>
                <label className="studio-normalize-check">
                  <input
                    type="checkbox"
                    checked={props.enhanceEmphasis}
                    onChange={(event) => props.onEnhanceEmphasisChange(event.target.checked)}
                  />
                  <span>修正 CJK 强调符号格式</span>
                </label>
              </div>

              {props.enhancedPreview ? (
                <pre className="studio-normalize-textarea" aria-label="排版优化结果">
                  {props.enhancedPreview}
                </pre>
              ) : (
                <div className="studio-normalize-empty studio-normalize-empty--slim">
                  <p className="studio-normalize-empty__desc">
                    勾选需要的规则后，点击下方「格式化」生成结果。
                  </p>
                </div>
              )}

              <div className="studio-normalize-tab-actions">
                <button
                  className="studio-btn-outline"
                  disabled={!hasProject || !hasNormalized}
                  onClick={props.onEnhance}
                >
                  格式化
                </button>
              </div>
            </div>
          )}
        </section>
      </div>

      {/* 底部：自定义要求 + 主按钮 */}
      <footer className="studio-normalize-footer">
        {activeTab === "translate" && (
          <div className="studio-normalize-extra">
            <label className="studio-normalize-field__label">自定义要求（可选）</label>
            <textarea
              className="studio-normalize-extra__input"
              rows={2}
              value={translateExtra}
              onChange={(event) => setTranslateExtra(event.target.value)}
              maxLength={300}
              placeholder="本次翻译的额外要求，如「语气更口语化」「保留专有名词不翻译」，仅本次有效"
            />
          </div>
        )}

        <div className="studio-normalize-footer__actions">
          {activeTab === "translate" && (
            <button
              className="studio-btn-primary-lg"
              disabled={!hasProject || !props.translationProviderId || !hasNormalized}
              onClick={() => props.onTranslate(translateExtra)}
            >
              开始翻译
            </button>
          )}
          <button
            className="studio-btn-outline"
            disabled={!hasNormalized}
            onClick={() => props.onGotoModule?.("visual")}
          >
            去生成图片
          </button>
        </div>

        {activeTab === "translate" && !providers.length && (
          <p className="studio-normalize-hint">需要先在「设置」里配置 AI 连接。</p>
        )}
      </footer>
    </div>
  );
}
