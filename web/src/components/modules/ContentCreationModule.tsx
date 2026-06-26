/**
 * 内容做图 模块
 *
 * 把 5 种 visualKind（xhs/信息图/封面/漫画/文章配图）拆成独立工具入口。
 * 核心生成逻辑完全复用 VisualModule 的 catalog-driven 实现，不重写。
 */
import { useEffect, useMemo, useState } from "react";

import type { SkillCatalog } from "@core/skill-catalog-types.js";
import type { BootstrapState } from "../../shared/contracts.js";
import type { VisualHistoryItem } from "../VisualArtifactsPanel.js";
import { defaultImageProviderLabel, imageKindLabel, toFileUrl } from "../../lib/helpers.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";
import { VisualArtifactsPanel } from "../VisualArtifactsPanel.js";
import { VisualCatalogForm } from "../VisualCatalogForm.js";
import { ConfirmDialog } from "../ConfirmDialog.js";

// ── 工具定义 ────────────────────────────────────────────────────

type VisualKind = "cover" | "infographic" | "xhs" | "illustrator" | "comic";

const TOOLS: {
  kind: VisualKind;
  skillName: string;
  icon: string;
  name: string;
  desc: string;
}[] = [
  { kind: "xhs", skillName: "baoyu-xhs-images", icon: "📱", name: "小红书卡片", desc: "多图卡片，直接发布" },
  { kind: "infographic", skillName: "baoyu-infographic", icon: "📊", name: "信息图", desc: "数据可视化，长图" },
  { kind: "cover", skillName: "baoyu-cover-image", icon: "🎨", name: "封面图", desc: "公众号、文章封面" },
  { kind: "comic", skillName: "baoyu-comic", icon: "🎭", name: "知识漫画", desc: "漫画式知识卡" },
  { kind: "illustrator", skillName: "baoyu-article-illustrator", icon: "🖼", name: "文章配图", desc: "正文配图，风格统一" },
];

const PRESET_PREVIEW_ALIASES: Record<string, string> = {
  dark: "dark-atmospheric",
  dramatic: "dark-atmospheric",
  editorial: "editorial-infographic",
  duotone: "bold-editorial",
  cinematic: "bold-editorial",
  pixel: "pixel-art"
};

// ── 辅助函数 ────────────────────────────────────────────────────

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
    const value = resolvePresetPreviewValue(dim, preset);
    if (!value) continue;
    return toFileUrl(`${screenshotBase}/${dim.screenshotDir}/${value}.webp`);
  }
  return "";
}

function resolvePresetPreviewValue(
  dim: SkillCatalog["dimensions"][number],
  preset: SkillCatalog["quickPresets"][number]
): string {
  const direct = preset.dimensions[dim.key];
  if (direct) return direct;

  const optionValues = dim.options.map((optionItem) => optionItem.value).filter(Boolean);
  const presetValues = Object.values(preset.dimensions);
  const matchedValue = presetValues.find((value) => optionValues.includes(value));
  if (matchedValue) return matchedValue;

  const presetTokens = new Set(
    [preset.id, ...presetValues]
      .join("-")
      .split(/[^a-z0-9]+/i)
      .filter((token) => token.length >= 3)
  );
  for (const token of presetTokens) {
    const aliased = PRESET_PREVIEW_ALIASES[token];
    if (aliased && optionValues.includes(aliased)) return aliased;
  }
  return (
    optionValues.find((value) =>
      value.split("-").some((token) => token.length >= 4 && presetTokens.has(token))
    ) ?? ""
  );
}

function validate(catalog: SkillCatalog, values: Record<string, string>): string[] {
  return catalog.dimensions
    .filter((dim) => dim.required && !values[dim.key])
    .map((dim) => dim.label);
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

// ── Props ────────────────────────────────────────────────────────

export interface ContentCreationModuleProps {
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
  onCatalogVisualGenerated: (input: { imagePaths: string[]; promptFilePaths: string[] }) => void;
  onSelectHistoryItem: (item: VisualHistoryItem) => void;
  onShowToast: (msg: string) => void;
  onError: (msg: string) => void;
  onBusyChange: (label: string) => void;
  onCompressImage: () => void;
}

// ── 组件 ────────────────────────────────────────────────────────

export function ContentCreationModule(props: ContentCreationModuleProps) {
  const [catalogs, setCatalogs] = useState<SkillCatalog[]>([]);
  const [loadingCatalogs, setLoadingCatalogs] = useState(true);
  const [catalogLoadError, setCatalogLoadError] = useState(false);
  const [catalogRetryKey, setCatalogRetryKey] = useState(0);
  const [activePresetId, setActivePresetId] = useState<string | undefined>();
  const [generating, setGenerating] = useState(false);
  const [visualExtra, setVisualExtra] = useState("");
  const [confirmGenerateCount, setConfirmGenerateCount] = useState<number | null>(null);

  // 加载 catalogs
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
    return () => { active = false; };
  }, [catalogRetryKey]);

  // kind 切换时重置 preset
  const currentTool = TOOLS.find((t) => t.kind === props.visualKind) ?? TOOLS[0]!;
  const currentSkillName = currentTool.skillName;
  const currentProjectName =
    props.bootstrap?.projects.find((project) => project.id === props.selectedProjectId)?.name ?? "";

  useEffect(() => {
    setActivePresetId(undefined);
  }, [currentSkillName]);

  const currentCatalog = useMemo(
    () => catalogs.find((c) => c.skillName === currentSkillName) ?? null,
    [catalogs, currentSkillName]
  );

  const hasProject = Boolean(props.selectedProjectId);
  const imageProviders = props.bootstrap?.settings.imageProviders ?? [];
  const hasMultiImages = props.visualImagePaths.length > 1;

  const dimensionValues: Record<string, string> =
    props.catalogDimensions[currentSkillName] ??
    (currentCatalog ? defaultDimensions(currentCatalog) : {});
  const aspectRatio =
    props.catalogAspectRatios[currentSkillName] ??
    (currentCatalog ? defaultAspectRatio(currentCatalog) : "");

  const presetPreviewPath = buildPresetPreviewPath(
    currentCatalog,
    props.bootstrap?.screenshotBase ?? "",
    activePresetId
  );

  const isMultiImage = Boolean(currentCatalog?.multiImage);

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

  return (
    <div className="cc-shell">
      {/* ── 左侧：工具列表 ── */}
      <aside className="cc-sidebar">
        <div className="cc-sidebar__section">
          <p className="cc-sidebar__label">选择类型</p>
          <div className="cc-sidebar__tools">
            {TOOLS.map((tool) => {
              const catalog = catalogs.find((c) => c.skillName === tool.skillName);
              const active = props.visualKind === tool.kind;
              return (
                <button
                  key={tool.kind}
                  className={`cc-tool-card${active ? " is-active" : ""}`}
                  onClick={() => props.onVisualKindChange(tool.kind)}
                >
                  <span className="cc-tool-card__icon">{tool.icon}</span>
                  <span className="cc-tool-card__body">
                    <span className="cc-tool-card__name">{tool.name}</span>
                    <span className="cc-tool-card__desc">
                      {catalog
                        ? `${catalog.multiImage ? "多图" : "单图"} · ${catalog.quickPresets.length} 个预设`
                        : tool.desc}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="cc-sidebar__section cc-sidebar__section--history">
          <p className="cc-sidebar__label">历史产物</p>
          <VisualArtifactsPanel
            history={props.visualHistory}
            activeTimestamp={props.activeHistoryTimestamp}
            onSelect={props.onSelectHistoryItem}
          />
        </div>
      </aside>

      {/* ── 中间：预览画布 ── */}
      <main className="cc-stage">
        <div className="cc-stage__header">
          <div className="cc-stage__header-main">
            <span className="cc-stage__tool-icon">{currentTool.icon}</span>
            <span className="cc-stage__tool-name">{currentTool.name}</span>
          </div>
          <span className="cc-stage__project">
            当前项目：{currentProjectName || "未选择"}
          </span>
        </div>

        <div className="cc-stage__body">
          <section className="cc-stage__preset-preview">
            <div className="cc-stage__preset-preview__left">
              {currentCatalog && (
                <div className="cc-stage__section-head">
                  <div>
                    <h3>预设选择</h3>
                    <p>先选一个接近的样式，再看预览效果。</p>
                  </div>
                </div>
              )}
              {currentCatalog && (
                <div className="cc-preset-grid" role="list" aria-label="预设选择">
                  {currentCatalog.quickPresets.map((preset) => {
                    const active = preset.id === activePresetId;
                    const summary = Object.entries(preset.dimensions)
                      .slice(0, 2)
                      .map(([key, value]) => {
                        const dimension = currentCatalog.dimensions.find((item) => item.key === key);
                        const option = dimension?.options.find((item) => item.value === value);
                        return option?.label ?? value;
                      })
                      .join(" · ");
                    const previewPath = buildPresetPreviewPath(
                      currentCatalog,
                      props.bootstrap?.screenshotBase ?? "",
                      preset.id
                    );
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`cc-preset-card${active ? " is-active" : ""}`}
                        onClick={() => handleApplyPreset(preset.id, preset.dimensions)}
                        title={preset.description ?? preset.label}
                      >
                        <span className="cc-preset-card__preview">
                          {previewPath ? (
                            <img src={previewPath} alt={`${preset.label} 预览`} />
                          ) : (
                            <span className="cc-preset-card__preview-placeholder">{currentTool.icon}</span>
                          )}
                        </span>
                        <span className="cc-preset-card__body">
                          <span className="cc-preset-card__title">{preset.label}</span>
                          {preset.description ? (
                            <span className="cc-preset-card__desc">{preset.description}</span>
                          ) : null}
                          {summary ? (
                            <span className="cc-preset-card__meta">{summary}</span>
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="cc-stage__preset-preview__right">
              <div className="cc-preview-canvas">
                {loadingCatalogs ? (
                  <div className="cc-preview-placeholder">
                    <span className="cc-preview-placeholder__icon">⏳</span>
                    <p>正在加载配置…</p>
                  </div>
                ) : catalogLoadError ? (
                  <div className="cc-preview-placeholder">
                    <p>加载失败</p>
                    <button
                      className="studio-btn-ghost-sm"
                      onClick={() => setCatalogRetryKey((k) => k + 1)}
                    >
                      重试
                    </button>
                  </div>
                ) : hasMultiImages && !presetPreviewPath ? (
                  <div className="cc-multi-grid fade-in">
                    {props.visualImagePaths.map((p, i) => (
                      <div key={p} className="cc-multi-cell">
                        <img src={toFileUrl(p)} alt={`图片 ${i + 1}`} />
                        <span className="cc-multi-label">{i + 1}</span>
                      </div>
                    ))}
                  </div>
                ) : presetPreviewPath ? (
                  <div className="cc-art-frame fade-in">
                    <img src={presetPreviewPath} alt="预设预览" />
                  </div>
                ) : props.visualImagePath ? (
                  <div className="cc-art-frame fade-in">
                    <img src={toFileUrl(props.visualImagePath)} alt="生成结果" />
                  </div>
                ) : props.visualPreviewPath ? (
                  <div className="cc-art-frame fade-in">
                    <img src={toFileUrl(props.visualPreviewPath)} alt="预览" />
                  </div>
                ) : (
                  <div className="cc-preview-placeholder">
                    <span className="cc-preview-placeholder__icon">{currentTool.icon}</span>
                    <p className="cc-preview-placeholder__title">生成后显示在这里</p>
                    <p className="cc-preview-placeholder__desc">
                      {isMultiImage
                        ? "将按内容章节生成多张图片"
                        : `配置出图服务后，点「开始生成」`}
                    </p>
                  </div>
                )}
              </div>
            </div>
          </section>

          {currentCatalog && (
            <>
              <section className="cc-stage__settings">
                <div className="cc-stage__section-head">
                  <div>
                    <h3>个性设置</h3>
                    <p>细调画面内容，让结果更贴近这次要做的图。</p>
                  </div>
                </div>

                <div className="cc-stage__settings-grid">
                  <div className="cc-stage__settings-scroll">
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

                  <aside className="cc-stage__settings-aside">
                    <label className="cc-params__field-label">
                      补充要求（可选）
                      <textarea
                        className="cc-params__extra-input"
                        rows={6}
                        value={visualExtra}
                        onChange={(e) => setVisualExtra(e.target.value)}
                        disabled={generating}
                        maxLength={300}
                        placeholder="本次生成的额外要求，如「色调更温暖」"
                      />
                    </label>
                  </aside>
                </div>
              </section>

              <section className="cc-stage__action-bar">
                <div className="cc-stage__action-bar-main">
                  <label className="cc-params__field-label">
                    出图服务
                    <select
                      className="cc-params__provider-select"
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

                  <div className="cc-params__actions">
                    <button
                      className="studio-btn-primary-lg"
                      disabled={!hasProject || !props.visualProviderId || generating}
                      onClick={handleGenerate}
                    >
                      {generating ? "生成中…" : "开始生成"}
                    </button>

                    <div className="cc-params__secondary">
                      <button
                        className="studio-btn-ghost-sm"
                        onClick={handleClear}
                        disabled={generating}
                      >
                        清空参数
                      </button>
                      {props.visualImagePath && !isMultiImage && (
                        <button
                          className="studio-btn-ghost-sm"
                          onClick={props.onCompressImage}
                        >
                          压缩图片
                        </button>
                      )}
                    </div>
                  </div>

                  {!imageProviders.length && (
                    <p className="cc-params__hint">需要先在「设置」里配置出图服务</p>
                  )}
                  {!hasProject && (
                    <p className="cc-params__hint">需要先选择一个项目</p>
                  )}
                </div>
              </section>
            </>
          )}
        </div>

        {props.visualPromptPreview && (
          <details className="cc-prompt-details">
            <summary>生成说明</summary>
            <pre>{props.visualPromptPreview}</pre>
          </details>
        )}

        {/* 生成记录 */}
        <div className="cc-history-bar">
          <span className="cc-history-bar__label">生成记录</span>
          <span className="cc-history-bar__value">
            {props.visualHistory.length === 0
              ? "还没有记录"
              : `共 ${props.visualHistory.length} 次 · 最新 ${new Date(
                  props.visualHistory[props.visualHistory.length - 1]?.timestamp ?? Date.now()
                ).toLocaleString("zh-CN", {
                  month: "2-digit",
                  day: "2-digit",
                  hour: "2-digit",
                  minute: "2-digit"
                })}`}
          </span>
        </div>
      </main>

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
    </div>
  );
}
