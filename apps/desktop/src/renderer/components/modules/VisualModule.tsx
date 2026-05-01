import { useEffect, useMemo, useState } from "react";

import type { SkillCatalog } from "../../../../../../packages/core/src/skill-catalog-types.js";
import type { BootstrapState } from "../../../shared/contracts.js";
import type { NextStepModule } from "../../../shared/project-stage.js";
import { deriveProjectStage } from "../../../shared/project-stage.js";
import { defaultImageProviderLabel, imageKindLabel, toFileUrl } from "../../lib/helpers.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";
import { VisualArtifactsPanel } from "../VisualArtifactsPanel.js";
import { VisualCatalogForm } from "../VisualCatalogForm.js";
import { VisualQuickPresets } from "../VisualQuickPresets.js";
import type { VisualHistoryItem } from "../VisualArtifactsPanel.js";
import { ProjectContextCard } from "../ProjectContextCard.js";
import { ConfirmDialog } from "../ConfirmDialog.js";

type VisualKind = "cover" | "infographic" | "xhs" | "illustrator" | "comic";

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

function buildPresetPreviewPath(
  catalog: SkillCatalog | null,
  screenshotBase: string,
  presetId: string | undefined
): string {
  if (!catalog || !screenshotBase || !presetId) return "";
  const preset = catalog.quickPresets.find((item) => item.id === presetId);
  if (!preset) return "";

  for (const dim of catalog.dimensions) {
    if (!dim.screenshotDir) continue;
    const value = preset.dimensions[dim.key];
    if (!value) continue;
    return `file://${screenshotBase}/${dim.screenshotDir}/${value}.webp`;
  }

  return "";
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
  onGotoModule?: (module: NextStepModule) => void;
}

export function VisualModule(props: VisualModuleProps) {
  const [catalogs, setCatalogs] = useState<SkillCatalog[]>([]);
  const [loadingCatalogs, setLoadingCatalogs] = useState(true);
  const [catalogLoadError, setCatalogLoadError] = useState(false);
  const [activePresetId, setActivePresetId] = useState<string | undefined>();
  const [generating, setGenerating] = useState(false);
  const [catalogRetryKey, setCatalogRetryKey] = useState(0);
  const [visualExtra, setVisualExtra] = useState("");
  const [confirmGenerateCount, setConfirmGenerateCount] = useState<number | null>(null);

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

  const selectedProjectName =
    props.bootstrap?.projects.find((p) => p.id === props.selectedProjectId)?.name ?? "";
  const presetPreviewPath = buildPresetPreviewPath(
    currentCatalog,
    props.bootstrap?.screenshotBase ?? "",
    activePresetId
  );

  const derivedStage = deriveProjectStage({
    hasImportedSource: Boolean(props.articleContext),
    hasNormalized: Boolean(props.articleContext),
    hasTranslated: false,
    hasVisual: Boolean(props.visualImagePath) || props.visualImagePaths.length > 0,
    hasPublished: false
  });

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
    return spec?.maxCount ?? 1;
  }

  async function runGenerate() {
    if (!currentCatalog || !hasProject) return;
    const missing = validate(currentCatalog, dimensionValues);
    if (missing.length) {
      props.onError(`请补齐必填项：${missing.join("、")}`);
      return;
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
      props.onShowToast("图片生成成功");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      props.onError(message);
    } finally {
      setGenerating(false);
      props.onBusyChange("");
    }
  }

  function handleGenerate() {
    if (!currentCatalog || !hasProject) return;
    const estimated = estimateImageCount(currentCatalog, dimensionValues);
    if (estimated > 3) {
      setConfirmGenerateCount(estimated);
      return;
    }
    void runGenerate();
  }

  const isMultiImage = Boolean(currentCatalog?.multiImage);

  const kindCards = catalogs
    .map((catalog) => {
      const kind = SKILL_TO_KIND[catalog.skillName];
      if (!kind) return null;
      const icon = KIND_ICONS[kind] ?? "🎨";
      const active = props.visualKind === kind;
      return (
        <button
          key={catalog.skillName}
          className={`studio-visual-kind-card${active ? " is-active" : ""}`}
          onClick={() => props.onVisualKindChange(kind)}
          title={catalog.displayName}
        >
          <span className="studio-visual-kind-card__icon">{icon}</span>
          <span className="studio-visual-kind-card__body">
            <span className="studio-visual-kind-card__name">{catalog.displayName}</span>
            <span className="studio-visual-kind-card__desc">
              {catalog.multiImage ? "多图" : "单图"} · {catalog.quickPresets.length} 个预设
            </span>
          </span>
        </button>
      );
    })
    .filter(Boolean);

  return (
    <>
      <div className="studio-visual-shell">
        <aside className="studio-visual-rail">
          <div className="studio-visual-rail__section">
            <p className="studio-visual-rail__label">图片类型</p>
            <div className="studio-visual-rail__kinds">
              {loadingCatalogs && (
                <div className="studio-visual-rail__hint">正在加载类型…</div>
              )}
              {!loadingCatalogs && catalogLoadError && (
                <div className="studio-visual-rail__hint">
                  <div className="studio-visual-rail__hint-title">加载失败</div>
                  <button
                    className="studio-btn-ghost-sm"
                    onClick={() => setCatalogRetryKey((k) => k + 1)}
                  >
                    重试
                  </button>
                </div>
              )}
              {kindCards}
            </div>
          </div>

          <div className="studio-visual-rail__section studio-visual-rail__history">
            <p className="studio-visual-rail__label">历史产物</p>
            <VisualArtifactsPanel
              history={props.visualHistory}
              activeTimestamp={props.activeHistoryTimestamp}
              onSelect={props.onSelectHistoryItem}
            />
          </div>
        </aside>

        <main className="studio-visual-stage">
          <ProjectContextCard projectName={selectedProjectName} stage={derivedStage} />

          <div className="studio-visual-preview-canvas">
            {hasMultiImages && !presetPreviewPath ? (
              <div className="studio-visual-multi-grid fade-in">
                {props.visualImagePaths.map((p, i) => (
                  <div key={p} className="studio-visual-multi-cell">
                    <img src={toFileUrl(p)} alt={`panel ${i + 1}`} />
                    <span className="studio-visual-multi-label">{i + 1}</span>
                  </div>
                ))}
              </div>
            ) : presetPreviewPath ? (
              <div className="art-frame fade-in">
                <img src={presetPreviewPath} alt="预设预览" />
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
              <div className="studio-visual-empty">
                <span className="studio-visual-empty__icon">🖼</span>
                <p className="studio-visual-empty__title">生成后显示在这里</p>
                <p className="studio-visual-empty__desc">
                  {isMultiImage
                    ? "将按内容章节生成多张图片。"
                    : "配置好出图服务，点「开始生成图片」即可。"}
                </p>
              </div>
            )}
          </div>

          {props.visualPromptPreview && (
            <details className="prompt-details">
              <summary>生成说明</summary>
              <pre>{props.visualPromptPreview}</pre>
            </details>
          )}
        </main>

        <aside className="studio-visual-params">
          {currentCatalog ? (
            <>
              <div className="studio-visual-params__header">
                <span className="studio-visual-params__icon">{KIND_ICONS[props.visualKind]}</span>
                <span className="studio-visual-params__title">{currentCatalog.displayName}</span>
              </div>

              <div className="studio-visual-params__block">
                <VisualQuickPresets
                  catalog={currentCatalog}
                  onApply={handleApplyPreset}
                  activePresetId={activePresetId}
                />
              </div>

              <div className="studio-visual-params__block">
                <VisualCatalogForm
                  catalog={currentCatalog}
                  values={dimensionValues}
                  aspectRatio={aspectRatio}
                  screenshotBase={props.bootstrap?.screenshotBase ?? ""}
                  onValueChange={handleDimensionChange}
                  onAspectRatioChange={handleAspectRatioChange}
                  disabled={generating}
                />
              </div>

              <div className="studio-visual-params__block">
                <label className="studio-visual-field-label">自定义要求（可选）</label>
                <textarea
                  className="studio-visual-extra-input"
                  rows={2}
                  value={visualExtra}
                  onChange={(e) => setVisualExtra(e.target.value)}
                  disabled={generating}
                  maxLength={300}
                  placeholder="本次生成的额外要求，如「色调更温暖」「背景留白多一些」"
                />
              </div>

              <div className="studio-visual-params__block">
                <label className="studio-visual-field-label">
                  出图服务
                  <select
                    className="studio-visual-provider-select"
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
              </div>

              <div className="studio-visual-params__actions">
                <button
                  className="studio-btn-primary-lg"
                  disabled={!hasProject || !props.visualProviderId || generating}
                  onClick={handleGenerate}
                >
                  {generating ? "生成中…" : "开始生成图片"}
                </button>
                <button
                  className="studio-btn-outline"
                  onClick={() => props.onGotoModule?.("publish")}
                  disabled={!props.visualImagePath && props.visualImagePaths.length === 0}
                >
                  去发布
                </button>
                <div className="studio-visual-params__secondary">
                  <button
                    className="studio-btn-ghost-sm"
                    onClick={handleClear}
                    disabled={generating}
                    title="清空当前类型的所有维度选择"
                  >
                    清空
                  </button>
                  {props.visualImagePath && !isMultiImage && (
                    <button
                      className="studio-btn-ghost-sm"
                      onClick={props.onCompressImage}
                      title="压缩图片至 1200px 以内"
                    >
                      压缩图片
                    </button>
                  )}
                </div>
              </div>

              {!imageProviders.length && (
                <p className="settings-hint">需要先在「设置」里配置出图服务。</p>
              )}
              {!hasProject && (
                <p className="settings-hint">需要先在「内容库」选择内容。</p>
              )}
            </>
          ) : (
            <div className="studio-visual-loading">
              <span className="studio-visual-loading__icon">⏳</span>
              <p className="studio-visual-loading__title">加载中</p>
              <p className="studio-visual-loading__desc">正在加载视觉类型配置。</p>
            </div>
          )}
        </aside>
      </div>

      <section className="studio-visual-bottom">
        <div className="studio-visual-bottom__label">生成记录</div>
        <div className="studio-visual-bottom__body">
          {props.visualHistory.length === 0 ? (
            <span className="studio-visual-bottom__empty">还没有生成记录</span>
          ) : (
            <span className="studio-visual-bottom__count">
              共 {props.visualHistory.length} 次生成 · 最新{" "}
              {new Date(
                props.visualHistory[props.visualHistory.length - 1]?.timestamp ?? Date.now()
              ).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
            </span>
          )}
        </div>
      </section>
      <ConfirmDialog
        open={confirmGenerateCount !== null}
        title="确认批量出图"
        message={`这次会调用 ${confirmGenerateCount ?? 0} 次出图服务，继续生成吗？`}
        confirmLabel="继续生成"
        onCancel={() => setConfirmGenerateCount(null)}
        onConfirm={() => {
          setConfirmGenerateCount(null);
          void runGenerate();
        }}
      />
    </>
  );
}
