import type { BootstrapState } from "../../../shared/contracts.js";
import { defaultImageProviderLabel, imageKindLabel, toFileUrl } from "../../lib/helpers.js";
import type { VisualPreset } from "../../lib/presets.js";
import { VisualPresetPicker } from "../VisualPresetPicker.js";
import { ComingSoonBadge } from "./shared/ComingSoonBadge.js";
import { ContentSourcePicker } from "./shared/ContentSourcePicker.js";

type VisualKind = "cover" | "infographic" | "xhs" | "illustrator" | "comic";

const VISUAL_SKILLS = [
  { id: "cover" as const, label: "封面图", icon: "🎨", desc: "文章封面配图", available: true },
  { id: "infographic" as const, label: "信息图", icon: "📊", desc: "数据信息可视化", available: true },
  { id: "xhs" as const, label: "小红书图文", icon: "📱", desc: "小红书图文卡片", available: true },
  { id: "illustrator" as const, label: "文章插图", icon: "🖼", desc: "按章节生成配图", available: true },
  { id: "comic" as const, label: "漫画", icon: "🎭", desc: "分格漫画风配图", available: true },
  { id: "slide" as const, label: "幻灯片", icon: "📑", desc: "演示文稿（见发布模块）", available: false },
];

export function VisualModule(props: {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  visualKind: VisualKind;
  visualProviderId: string;
  visualPreset: VisualPreset;
  visualCardCount: string;
  visualImagePath: string;
  visualImagePaths: string[];
  visualPreviewPath: string;
  visualPromptPreview: string;
  onSelectProject: (id: string) => void;
  onVisualKindChange: (kind: VisualKind) => void;
  onVisualProviderChange: (id: string) => void;
  onVisualPresetChange: (preset: VisualPreset) => void;
  onVisualCardCountChange: (value: string) => void;
  onGenerateVisual: () => void;
  onCompressImage: () => void;
}) {
  const hasProject = Boolean(props.selectedProjectId);
  const imageProviders = props.bootstrap?.settings.imageProviders ?? [];
  const selectedSkill = VISUAL_SKILLS.find((s) => s.id === props.visualKind);
  const isMultiImage = props.visualKind === "illustrator" || props.visualKind === "comic";
  const hasMultiImages = props.visualImagePaths.length > 1;

  return (
    <div className="visual-layout">
      {/* 左侧边栏：标题 + 内容源 + 类型选择列表 */}
      <div className="visual-sidebar">
        <div className="visual-sidebar-header">
          <h2 className="module-title">生成图片</h2>
          <p className="module-subtitle">选择类型生成专业配图</p>
        </div>

        <div className="visual-sidebar-source">
          <ContentSourcePicker
            bootstrap={props.bootstrap}
            selectedProjectId={props.selectedProjectId}
            onSelectProject={props.onSelectProject}
          />
        </div>

        <div className="visual-type-list">
          {VISUAL_SKILLS.map((skill) => (
            <button
              key={skill.id}
              className={[
                "visual-type-item",
                skill.available && props.visualKind === skill.id ? "active" : "",
                !skill.available ? "coming" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              onClick={() => {
                if (skill.available) props.onVisualKindChange(skill.id as VisualKind);
              }}
              disabled={!skill.available}
              title={skill.desc}
            >
              <span className="visual-type-icon">{skill.icon}</span>
              <div className="visual-type-body">
                <span className="visual-type-name">{skill.label}</span>
                <span className="visual-type-desc">{skill.desc}</span>
              </div>
              {!skill.available && <ComingSoonBadge />}
            </button>
          ))}
        </div>
      </div>

      {/* 右侧主区域：配置 + 预览 */}
      <div className="visual-main">
        {selectedSkill?.available ? (
          <>
            {/* 配置区 */}
            <div className="visual-config-section">
              <p className="section-label">{selectedSkill.icon} {selectedSkill.label} · 配置</p>

              <label className="field-label">
                出图服务
                <select
                  value={props.visualProviderId}
                  onChange={(event) => props.onVisualProviderChange(event.target.value)}
                >
                  <option value="">选择出图连接</option>
                  {imageProviders.map((provider, index) => (
                    <option key={provider.id} value={provider.id}>
                      {defaultImageProviderLabel(provider, index)} / {imageKindLabel(provider.kind)}
                    </option>
                  ))}
                </select>
              </label>

              <div className="field-label">
                效果方向
                <VisualPresetPicker
                  preset={props.visualPreset}
                  onChange={props.onVisualPresetChange}
                />
              </div>

              {props.visualKind === "xhs" && (
                <label className="field-label">
                  卡片数量
                  <input
                    type="number"
                    min="1"
                    max="12"
                    value={props.visualCardCount}
                    onChange={(event) => props.onVisualCardCountChange(event.target.value)}
                  />
                </label>
              )}

              <div className="visual-config-actions">
                <button
                  className="primary-button"
                  disabled={!hasProject || !props.visualProviderId}
                  onClick={props.onGenerateVisual}
                >
                  生成图片
                </button>

                {props.visualImagePath && !isMultiImage && (
                  <button
                    className="ghost-button small"
                    onClick={props.onCompressImage}
                    title="压缩图片至 1200px 以内"
                  >
                    压缩图片
                  </button>
                )}
              </div>

              {!imageProviders.length && (
                <p className="settings-hint">需要先在「设置」里配置出图服务。</p>
              )}
              {!hasProject && (
                <p className="settings-hint">需要先在「内容库」选择内容。</p>
              )}
            </div>

            {/* 预览区 */}
            <div className="visual-preview-section">
              <p className="section-label">预览</p>
              {hasMultiImages ? (
                <div className="multi-image-grid fade-in">
                  {props.visualImagePaths.map((p, i) => (
                    <div key={p} className="multi-image-cell">
                      <img src={toFileUrl(p)} alt={`panel ${i + 1}`} />
                      <span className="multi-image-label">{i + 1}</span>
                    </div>
                  ))}
                </div>
              ) : props.visualImagePath ? (
                <div className="art-frame fade-in">
                  <img src={toFileUrl(props.visualImagePath)} alt="generated visual" />
                </div>
              ) : props.visualPreviewPath ? (
                <div className="art-frame fade-in">
                  <img src={toFileUrl(props.visualPreviewPath)} alt="visual preview" />
                </div>
              ) : (
                <div className="empty-state">
                  <span className="empty-icon">🖼</span>
                  <p className="empty-title">生成后显示在这里</p>
                  <p className="empty-desc">
                    {isMultiImage
                      ? "将按内容章节生成多张图片（最多 6 张）。"
                      : "配置好出图服务，点「生成图片」即可。"}
                  </p>
                </div>
              )}
              {props.visualPromptPreview && (
                <details className="prompt-details">
                  <summary>生成说明</summary>
                  <pre>{props.visualPromptPreview}</pre>
                </details>
              )}
            </div>
          </>
        ) : (
          <div className="coming-panel">
            <span className="coming-panel-icon">{selectedSkill?.icon}</span>
            <p className="coming-panel-title">{selectedSkill?.label}</p>
            <p className="coming-panel-desc">此功能正在开发中，V2 版本上线后可用。</p>
            <ComingSoonBadge />
          </div>
        )}
      </div>
    </div>
  );
}
