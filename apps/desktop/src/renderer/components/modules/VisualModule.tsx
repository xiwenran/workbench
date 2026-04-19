import { useEffect, useMemo, useState } from "react";

import type { SkillCatalog } from "../../../../../../packages/core/src/skill-catalog-types.js";
import type { BootstrapState } from "../../../shared/contracts.js";
import { defaultImageProviderLabel, imageKindLabel, toFileUrl } from "../../lib/helpers.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";
import { VisualArtifactsPanel } from "../VisualArtifactsPanel.js";
import { VisualCatalogForm } from "../VisualCatalogForm.js";
import { VisualQuickPresets } from "../VisualQuickPresets.js";
import type { VisualHistoryItem } from "../VisualArtifactsPanel.js";
import { ContentSourcePicker } from "./shared/ContentSourcePicker.js";

type VisualKind = "cover" | "infographic" | "xhs" | "illustrator" | "comic";

// skillName → 本地 VisualKind 的映射（用于与外层 state 兼容）
const SKILL_TO_KIND: Record<string, VisualKind> = {
  "baoyu-cover-image": "cover",
  "baoyu-infographic": "infographic",
  "baoyu-xhs-images": "xhs",
  "baoyu-comic": "comic",
  "baoyu-article-illustrator": "illustrator"
};

const KIND_TO_SKILL: Record<VisualKind, string> = {
  cover: "baoyu-cover-image",
  infographic: "baoyu-infographic",
  xhs: "baoyu-xhs-images",
  comic: "baoyu-comic",
  illustrator: "baoyu-article-illustrator"
};

const KIND_ICONS: Record<VisualKind, string> = {
  cover: "🎨",
  infographic: "📊",
  xhs: "📱",
  illustrator: "🖼",
  comic: "🎭"
};

function defaultAspectRatio(catalog: SkillCatalog): string {
  const withFlag = catalog.aspectRatios.find((ar) => ar.default);
  return withFlag?.value ?? catalog.aspectRatios[0]?.value ?? "";
}

function defaultDimensions(catalog: SkillCatalog): Record<string, string> {
  const out: Record<string, string> = {};
  for (const dim of catalog.dimensions) {
    if (dim.default) out[dim.key] = dim.default;
  }
  return out;
}

export interface VisualModuleProps {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  visualKind: VisualKind;
  visualProviderId: string;
  visualImagePath: string;
  visualImagePaths: string[];
  visualPreviewPath: string;
  visualPromptPreview: string;
  visualHistory: VisualHistoryItem[];
  activeHistoryTimestamp: number | null;
  articleContext: string;
  catalogDimensions: Record<string, Record<string, string>>;
  catalogAspectRatios: Record<string, string>;
  onSelectProject: (id: string) => void;
  onVisualKindChange: (kind: VisualKind) => void;
  onVisualProviderChange: (id: string) => void;
  onCatalogDimensionChange: (skillName: string, key: string, value: string) => void;
  onCatalogDimensionsBulkSet: (skillName: string, dimensions: Record<string, string>) => void;
  onCatalogAspectRatioChange: (skillName: string, value: string) => void;
  onClearCatalogDimensions: (skillName: string) => void;
  onCatalogVisualGenerated: (input: {
    imagePaths: string[];
    promptFilePaths: string[];
  }) => void;
  onSelectHistoryItem: (item: VisualHistoryItem) => void;
  onShowToast: (msg: string) => void;
  onError: (msg: string) => void;
  onBusyChange: (label: string) => void;
  onCompressImage: () => void;
}

export function VisualModule(props: VisualModuleProps) {
  const [catalogs, setCatalogs] = useState<SkillCatalog[]>([]);
  const [loadingCatalogs, setLoadingCatalogs] = useState(true);
  const [catalogLoadError, setCatalogLoadError] = useState(false);
  const [activePresetId, setActivePresetId] = useState<string | undefined>();
  const [generating, setGenerating] = useState(false);
  const [catalogRetryKey, setCatalogRetryKey] = useState(0);
  const [visualExtra, setVisualExtra] = useState("");

  useEffect(() => {
    let active = true;
    setCatalogLoadError(false);
    void (async () => {
      try {
        setLoadingCatalogs(true);
        const list = await getWorkbenchApi().listVisualCatalogs();
        if (active) setCatalogs(list);
      } catch (cause) {
        if (active) setCatalogLoadError(true);
        const message = cause instanceof Error ? cause.message : String(cause);
        props.onError(message);
      } finally {
        if (active) setLoadingCatalogs(false);
      }
    })();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalogRetryKey]);

  const currentSkillName = KIND_TO_SKILL[props.visualKind];
  const currentCatalog = useMemo(
    () => catalogs.find((c) => c.skillName === currentSkillName) ?? null,
    [catalogs, currentSkillName]
  );

  // 切换 skill 时，重置 activePresetId
  useEffect(() => {
    setActivePresetId(undefined);
  }, [currentSkillName]);

  const hasProject = Boolean(props.selectedProjectId);
  const imageProviders = props.bootstrap?.settings.imageProviders ?? [];
  const hasMultiImages = props.visualImagePaths.length > 1;

  const dimensionValues: Record<string, string> =
    props.catalogDimensions[currentSkillName] ??
    (currentCatalog ? defaultDimensions(currentCatalog) : {});
  const aspectRatio =
    props.catalogAspectRatios[currentSkillName] ??
    (currentCatalog ? defaultAspectRatio(currentCatalog) : "");

  function handleDimensionChange(key: string, value: string) {
    if (!currentCatalog) return;
    setActivePresetId(undefined);
    props.onCatalogDimensionChange(currentCatalog.skillName, key, value);
  }

  function handleAspectRatioChange(value: string) {
    if (!currentCatalog) return;
    props.onCatalogAspectRatioChange(currentCatalog.skillName, value);
  }

  function handleApplyPreset(presetId: string, dimensions: Record<string, string>) {
    if (!currentCatalog) return;
    props.onCatalogDimensionsBulkSet(currentCatalog.skillName, dimensions);
    setActivePresetId(presetId);
  }

  function handleClear() {
    if (!currentCatalog) return;
    props.onClearCatalogDimensions(currentCatalog.skillName);
    setActivePresetId(undefined);
  }

  function validate(catalog: SkillCatalog, values: Record<string, string>): string[] {
    const missing: string[] = [];
    for (const dim of catalog.dimensions) {
      if (dim.required && !values[dim.key]) missing.push(dim.label);
    }
    return missing;
  }

  function estimateImageCount(catalog: SkillCatalog, values: Record<string, string>): number {
    if (!catalog.multiImage) return 1;
    const spec = catalog.multiImageSpec;
    if (spec?.countKey) {
      const parsed = Number.parseInt(values[spec.countKey] ?? "", 10);
      if (!Number.isNaN(parsed) && parsed > 0) return parsed;
    }
    // 无 countKey 的场景按章节自动，预估取 max
    return spec?.maxCount ?? 1;
  }

  async function handleGenerate() {
    if (!currentCatalog || !hasProject) return;
    const missing = validate(currentCatalog, dimensionValues);
    if (missing.length) {
      props.onError(`请补齐必填项：${missing.join("、")}`);
      return;
    }

    const estimated = estimateImageCount(currentCatalog, dimensionValues);
    if (estimated > 3) {
      const ok = window.confirm(`将调用 ${estimated} 次出图服务，是否继续？`);
      if (!ok) return;
    }

    setGenerating(true);
    props.onBusyChange("图片生成中，通常需要 15-60 秒...");
    try {
      const result = await getWorkbenchApi().runCatalogVisualSkill({
        skillName: currentCatalog.skillName,
        dimensions: dimensionValues,
        projectId: props.selectedProjectId,
        providerId: props.visualProviderId || undefined,
        aspectRatio: aspectRatio || undefined,
        articleContext: props.articleContext || undefined,
        extraRequirements: visualExtra.trim() || undefined
      });
      props.onCatalogVisualGenerated({
        imagePaths: result.imagePaths,
        promptFilePaths: result.promptFilePaths
      });
      props.onShowToast("图片生成成功 ✓");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      props.onError(message);
    } finally {
      setGenerating(false);
      props.onBusyChange("");
    }
  }

  const isMultiImage = Boolean(currentCatalog?.multiImage);

  return (
    <div className="visual-layout">
      <VisualArtifactsPanel
        history={props.visualHistory}
        activeTimestamp={props.activeHistoryTimestamp}
        onSelect={props.onSelectHistoryItem}
      />

      <div className="visual-sidebar">
        <div className="visual-sidebar-header">
          <h2 className="module-title">视觉生成</h2>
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
          {loadingCatalogs && (
            <div className="settings-hint" style={{ padding: "12px" }}>
              正在加载类型...
            </div>
          )}
          {!loadingCatalogs && catalogLoadError && (
            <div style={{ padding: "12px" }}>
              <p className="settings-hint" style={{ marginBottom: 8 }}>加载失败</p>
              <button
                className="ghost-button small"
                onClick={() => setCatalogRetryKey((k) => k + 1)}
              >
                重试
              </button>
            </div>
          )}
          {catalogs.map((catalog) => {
            const kind = SKILL_TO_KIND[catalog.skillName];
            if (!kind) return null;
            const icon = KIND_ICONS[kind] ?? "🎨";
            const active = props.visualKind === kind;
            return (
              <button
                key={catalog.skillName}
                className={`visual-type-item${active ? " active" : ""}`}
                onClick={() => props.onVisualKindChange(kind)}
                title={catalog.displayName}
              >
                <span className="visual-type-icon">{icon}</span>
                <div className="visual-type-body">
                  <span className="visual-type-name">{catalog.displayName}</span>
                  <span className="visual-type-desc">
                    {catalog.multiImage ? "多图" : "单图"} ·{" "}
                    {catalog.quickPresets.length} 个预设
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      <div className="visual-main">
        {currentCatalog ? (
          <>
            <div className="visual-config-section">
              <p className="section-label">
                {KIND_ICONS[props.visualKind]} {currentCatalog.displayName} · 配置
              </p>

              <label className="field-label">
                出图服务
                <select
                  className="field-input"
                  value={props.visualProviderId}
                  onChange={(event) => props.onVisualProviderChange(event.target.value)}
                >
                  <option value="">选择出图连接</option>
                  {imageProviders.map((provider, index) => (
                    <option key={provider.id} value={provider.id}>
                      {defaultImageProviderLabel(provider, index)} /{" "}
                      {imageKindLabel(provider.kind)}
                    </option>
                  ))}
                </select>
              </label>

              <VisualQuickPresets
                catalog={currentCatalog}
                onApply={handleApplyPreset}
                activePresetId={activePresetId}
              />

              <VisualCatalogForm
                catalog={currentCatalog}
                values={dimensionValues}
                aspectRatio={aspectRatio}
                screenshotBase={props.bootstrap?.screenshotBase ?? ""}
                onValueChange={handleDimensionChange}
                onAspectRatioChange={handleAspectRatioChange}
                disabled={generating}
              />

              <div className="extra-requirements-block">
                <label className="field-label">自定义要求（可选）</label>
                <textarea
                  className="extra-requirements-input"
                  rows={2}
                  value={visualExtra}
                  onChange={(e) => setVisualExtra(e.target.value)}
                  disabled={generating}
                  placeholder="本次生成的额外要求，如「色调更温暖」「背景留白多一些」，仅本次有效"
                />
              </div>

              <div className="visual-config-actions">
                <button
                  className="primary-button"
                  disabled={!hasProject || !props.visualProviderId || generating}
                  onClick={() => void handleGenerate()}
                >
                  {generating ? "生成中..." : "生成图片"}
                </button>

                <button
                  className="ghost-button small"
                  onClick={handleClear}
                  disabled={generating}
                  title="清空当前类型的所有维度选择"
                >
                  清空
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
                      ? "将按内容章节生成多张图片。"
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
            <span className="coming-panel-icon">⏳</span>
            <p className="coming-panel-title">加载中</p>
            <p className="coming-panel-desc">正在加载视觉类型配置。</p>
          </div>
        )}
      </div>
    </div>
  );
}
