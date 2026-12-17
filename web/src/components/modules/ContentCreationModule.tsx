/**
 * 内容做图 模块
 *
 * 把 6 种 visualKind（xhs/信息图/封面/漫画/文章配图/PPT）拆成独立工具入口。
 * 核心生成逻辑完全复用 VisualModule 的 catalog-driven 实现，不重写。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { WorkbenchSelect } from "../WorkbenchSelect.js";

import type { SkillCatalog, SkillQuickPreset } from "@core/skill-catalog-types.js";
import type { BootstrapState } from "../../shared/contracts.js";
import { isProjectMissing, MISSING_PROJECT_HINT, toFileUrl } from "../../lib/helpers.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";
import { getVisibleQuickPresets } from "../../lib/presets.js";
import { projectContentApi, type ProjectContentItem } from "../../lib/project-content-api.js";
import { VisualCatalogForm } from "../VisualCatalogForm.js";
import { ConfirmDialog } from "../ConfirmDialog.js";

// ── 工具定义 ────────────────────────────────────────────────────

export type VisualKind = "cover" | "infographic" | "xhs" | "illustrator" | "comic" | "slides";

/** 内容做图工具（导航栏与本模块共用同一份定义） */
export const CONTENT_CREATION_TOOLS: {
  kind: VisualKind;
  skillName: string;
  icon: string;
  name: string;
  desc: string;
}[] = [
  { kind: "xhs", skillName: "tuyan-cards", icon: "📱", name: "小红书卡片", desc: "多图卡片，直接发布" },
  { kind: "infographic", skillName: "tuyan-infographic", icon: "📊", name: "信息图", desc: "数据可视化，长图" },
  { kind: "cover", skillName: "tuyan-cover", icon: "🎨", name: "封面图", desc: "公众号、文章封面" },
  { kind: "comic", skillName: "tuyan-comic", icon: "🎭", name: "知识漫画", desc: "漫画式知识卡" },
  { kind: "illustrator", skillName: "tuyan-illustration", icon: "🖼", name: "文章配图", desc: "正文配图，风格统一" },
  { kind: "slides", skillName: "tuyan-slides", icon: "📑", name: "PPT 幻灯片", desc: "按文章生成图片型演示文稿" },
];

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

function buildPresetPreviewPath(catalog: SkillCatalog | null, preset: SkillQuickPreset | undefined): string {
  if (!catalog || !preset) return "";
  return catalog.dimensions.flatMap((dimension) => dimension.options.filter((option) => option.value === preset.dimensions[dimension.key])).find((option) => option.previewUrl)?.previewUrl ?? "";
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

function PresetCanvasPreview({ path }: { path: string }) {
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [retryCount, setRetryCount] = useState(0);
  const imageSrc = retryCount === 0 ? path : `${path}${path.includes("?") ? "&" : "?"}retry=${retryCount}`;

  return (
    <div className="cc-canvas-preset-preview">
      {status === "error" ? (
        <div className="cc-preview-placeholder" role="alert">
          <p>预设图片加载失败。</p>
          <button type="button" className="studio-btn-ghost-sm" onClick={() => {
            setRetryCount((count) => count + 1);
            setStatus("loading");
          }}>重试预览</button>
        </div>
      ) : (
        <>
          <div className="cc-art-frame">
            <img src={imageSrc} alt="版式示意" onLoad={() => setStatus("ready")} onError={() => setStatus("error")} />
          </div>
          {status === "loading" && <p className="cc-canvas-preset-preview__caption" role="status">正在加载版式示意…</p>}
        </>
      )}
      <p className="cc-canvas-preset-preview__caption">版式示意 · 仅说明信息结构，实际结果由生成内容决定</p>
    </div>
  );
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
  articleContext: string;
  sourceMode?: "project" | "paste";
  pasteText?: string;
  restoredSourceText?: string | null;
  historyNotice?: string;
  historyRecordId?: string;
  historyExtraRequirements?: string;
  historicalPptxPath?: string;
  onSourceModeChange?: (mode: "project" | "paste") => void;
  onPasteTextChange?: (text: string) => void;
  onEditRestoredSource?: () => void;
  onImportClick?: () => void;
  catalogDimensions: Record<string, Record<string, string>>;
  catalogAspectRatios: Record<string, string>;
  onSelectProject: (id: string) => void;
  onVisualKindChange: (kind: VisualKind) => void;
  onCatalogDimensionChange: (skillName: string, key: string, value: string) => void;
  onCatalogDimensionsBulkSet: (skillName: string, dimensions: Record<string, string>) => void;
  onCatalogAspectRatioChange: (skillName: string, value: string) => void;
  onClearCatalogDimensions: (skillName: string) => void;
  onCatalogVisualGenerated: (input: { projectId: string; skillName: string; imagePaths: string[]; promptFilePaths: string[]; pptxPath?: string }) => void;
  onClearGeneratedResults?: () => void;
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
  const [pptxPath, setPptxPath] = useState("");
  const [projectContents, setProjectContents] = useState<{ projectId: string; items: ProjectContentItem[] } | null>(null);
  const [selectedContentId, setSelectedContentId] = useState("");
  const [selectedContent, setSelectedContent] = useState<{ projectId: string; id: string; text: string } | null>(null);
  const [contentError, setContentError] = useState("");
  const previousProjectId = useRef(props.selectedProjectId);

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
  const currentTool =
    CONTENT_CREATION_TOOLS.find((t) => t.kind === props.visualKind) ?? CONTENT_CREATION_TOOLS[0]!;
  const currentSkillName = currentTool.skillName;
  const currentProjectName =
    props.bootstrap?.projects.find((project) => project.id === props.selectedProjectId)?.name ?? "";
  const projectMissing = isProjectMissing(props.bootstrap, props.selectedProjectId);

  useEffect(() => {
    setActivePresetId(undefined);
    setPptxPath("");
  }, [currentSkillName]);

  useEffect(() => {
    if (!props.historyRecordId) return;
    setVisualExtra(props.historyExtraRequirements ?? "");
    setActivePresetId(undefined);
  }, [props.historyRecordId]);

  useEffect(() => {
    if (previousProjectId.current === props.selectedProjectId) return;
    previousProjectId.current = props.selectedProjectId;
    setPptxPath("");
  }, [props.selectedProjectId]);

  useEffect(() => {
    let active = true;
    setProjectContents(null);
    setSelectedContentId("");
    setSelectedContent(null);
    setContentError("");
    if (!props.selectedProjectId || projectMissing) return () => { active = false; };
    void projectContentApi.list(props.selectedProjectId).then((items) => {
      if (!active) return;
      const textItems = items.filter((item) => item.kind === "text");
      setProjectContents({ projectId: props.selectedProjectId, items: textItems });
      setSelectedContentId(textItems.find((item) => item.id === "normalized")?.id ?? textItems[0]?.id ?? "");
    }).catch((cause) => {
      if (active) setContentError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => { active = false; };
  }, [props.selectedProjectId, projectMissing]);

  useEffect(() => {
    let active = true;
    setSelectedContent(null);
    if (!props.selectedProjectId || projectMissing || !selectedContentId || projectContents?.projectId !== props.selectedProjectId ||
        !projectContents.items.some((item) => item.id === selectedContentId)) return () => { active = false; };
    void projectContentApi.get(props.selectedProjectId, selectedContentId).then(({ text }) => {
      if (!active) return;
      if (text === undefined) throw new Error("所选内容没有可读取的正文");
      setSelectedContent({ projectId: props.selectedProjectId, id: selectedContentId, text });
      setContentError("");
    }).catch((cause) => {
      if (active) setContentError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => { active = false; };
  }, [props.selectedProjectId, projectMissing, selectedContentId, projectContents]);

  const currentCatalog = useMemo(
    () => catalogs.find((c) => c.skillName === currentSkillName) ?? null,
    [catalogs, currentSkillName]
  );
  const visiblePresets = currentCatalog
    ? getVisibleQuickPresets(currentCatalog, props.bootstrap?.settings.visualPresetPrefs)
    : [];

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
    visiblePresets.find((preset) => preset.id === activePresetId)
  );

  const isMultiImage = Boolean(currentCatalog?.multiImage);
  const displayedPptxPath = props.historicalPptxPath || pptxPath;
  const sourceMode = props.sourceMode ?? "project";
  const sourceText = projectMissing ? "" : sourceMode === "paste" ? (props.pasteText ?? "") :
    (props.restoredSourceText ?? (selectedContent?.projectId === props.selectedProjectId && selectedContent.id === selectedContentId ? selectedContent.text : ""));
  const sourceDisplayText = sourceText.replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, "").trim();
  const sourceTitle = sourceDisplayText.split("\n").find((line) => line.trim())?.replace(/^#+\s*/, "").slice(0, 80) || currentProjectName;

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
    if (!currentCatalog || !hasProject || projectMissing || !sourceText.trim() || props.historyNotice) return;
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
        articleContext: sourceText,
        sourceMode,
        extraRequirements: visualExtra.trim() || undefined
      });
      props.onCatalogVisualGenerated({
        projectId: props.selectedProjectId,
        skillName: currentCatalog.skillName,
        imagePaths: result.imagePaths,
        promptFilePaths: result.promptFilePaths,
        pptxPath: result.pptxPath
      });
      if (result.pptxPath) setPptxPath(result.pptxPath);
      props.onShowToast(result.pptxPath ? "PPT 幻灯片生成成功" : "图片生成成功");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      props.onError(message);
    } finally {
      setGenerating(false);
      props.onBusyChange("");
    }
  }

  function handleGenerate() {
    if (!currentCatalog || !hasProject || projectMissing) return;
    const estimated = estimateImageCount(currentCatalog, dimensionValues);
    if (estimated > 3) {
      setConfirmGenerateCount(estimated);
      return;
    }
    void runGenerate();
  }

  return (
    <div className="cc-shell">
      {/* ── 左侧：预设 / 个性设置（原最右列，本轮移到画布左侧；大图预览已移到中间画布区） ── */}
      <aside className="cc-paramcol">
        <div className="cc-paramcol__settings cc-paramcol__source">
          <div className="cc-stage__section-head"><div><h3>内容来源</h3><p>确认这次要做图的内容</p></div></div>
          <label className="cc-params__field-label">
            选择项目
            <WorkbenchSelect
              label="选择项目"
              value={props.selectedProjectId}
              disabled={generating}
              options={[
                { value: "", label: "请选择项目" },
                ...(projectMissing ? [{ value: props.selectedProjectId, label: `${currentProjectName || "当前项目"}（文件夹不存在）`, disabled: true }] : []),
                ...(props.bootstrap?.projects ?? []).filter((project) => project.status !== "missing").map((project) => ({ value: project.id, label: project.name })),
              ]}
              onChange={(value) => props.onSelectProject(value)}
            />
          </label>
          {projectMissing && <p className="cc-params__hint" role="alert">{MISSING_PROJECT_HINT}</p>}
          <label className="cc-params__field-label">
            本次内容
            <WorkbenchSelect
              label="本次内容"
              value={sourceMode === "paste" ? "new" : selectedContentId}
              disabled={generating || !hasProject || projectMissing}
              options={[
                { value: "", label: "选择一条内容", disabled: true },
                ...(projectContents?.projectId === props.selectedProjectId ? projectContents.items : []).map((item) => ({
                  value: item.id,
                  label: `${item.title} · ${item.status === "confirmed" ? "确认成品" : "项目文本"}`,
                })),
                { value: "new", label: "输入新内容" },
              ]}
              onChange={(value) => {
                if (value === "new") props.onSourceModeChange?.("paste");
                else {
                  setSelectedContentId(value);
                  props.onSourceModeChange?.("project");
                }
              }}
            />
          </label>
          {sourceMode === "paste" ? (
            <textarea className="cc-params__extra-input tt-input-textarea" rows={7} value={props.pasteText ?? ""} onChange={(event) => props.onPasteTextChange?.(event.target.value)} disabled={generating} placeholder="输入或粘贴这次要做图的内容…" aria-label="输入新内容" />
          ) : null}
          <label className="cc-params__field-label">
            制作要求（可选）
            <textarea className="cc-params__extra-input" rows={4} value={visualExtra} onChange={(event) => setVisualExtra(event.target.value)} disabled={generating} maxLength={300} placeholder="本次生成的额外要求，如「色调更温暖」" />
          </label>
          {contentError && !projectMissing && sourceMode === "project" && <p className="cc-params__hint" role="alert">读取项目内容失败：{contentError}</p>}
          {props.restoredSourceText != null && (
            <button type="button" className="studio-btn-ghost-sm" onClick={props.onEditRestoredSource} disabled={generating}>编辑这份内容</button>
          )}
          {sourceText.trim() ? (
            <p className="cc-params__hint">{props.restoredSourceText !== null && props.restoredSourceText !== undefined ? "历史记录内容" : sourceMode === "paste" ? "输入新内容" : "已有内容"}：{sourceTitle || "无标题"} · {sourceText.length} 字<br />{sourceDisplayText.slice(0, 110)}{sourceDisplayText.length > 110 ? "…" : ""}</p>
          ) : !projectMissing && <p className="cc-params__hint">当前没有可用内容，请选择一条内容或输入新内容。</p>}
          <button type="button" className="studio-btn-ghost-sm" onClick={props.onImportClick} disabled={generating}>导入新内容</button>
          {props.historyNotice && <p className="cc-params__hint" role="alert">{props.historyNotice}<br /><button type="button" className="studio-btn-ghost-sm" onClick={() => props.onSourceModeChange?.(sourceMode)}>使用当前内容与默认参数继续</button></p>}
        </div>
        <div className="cc-paramcol__presets">
          <div className="cc-stage__section-head">
            <div>
              <h3>预设选择</h3>
              <p>选择内容结构，查看版式示意。</p>
            </div>
          </div>

          {currentCatalog ? (
            <div className="cc-preset-grid" role="list" aria-label="预设选择">
              {visiblePresets.map((preset) => {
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
                                    preset
                  );
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      className={`cc-preset-card${active ? " is-active" : ""}`}
                      onClick={() => handleApplyPreset(preset.id, preset.dimensions)}
                      title={preset.description ?? preset.label}
                    >
                      {active && <span className="cc-preset-card__badge">✓</span>}
                      <span className="cc-preset-card__preview">
                        {previewPath ? (
                          <img
                            src={previewPath}
                            alt={`${preset.label} 预览`}
                            style={previewPath.startsWith("/workflow-previews/") ? { objectFit: "contain" } : undefined}
                          />
                        ) : (
                          <span className="cc-preset-card__preview-placeholder">{currentTool.icon}</span>
                        )}
                      </span>
                      <span className="cc-preset-card__body">
                        <span className="cc-preset-card__title">{preset.label}</span>
                        {summary ? (
                          <span className="cc-preset-card__meta">{summary}</span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
            </div>
          ) : (
            <p className="cc-params__hint">正在加载预设…</p>
          )}
        </div>

        <div className="cc-paramcol__settings">
          <div className="cc-stage__section-head">
            <div>
              <h3>个性设置</h3>
              
            </div>
          </div>

          {currentCatalog ? (
            <>
              <VisualCatalogForm
                catalog={currentCatalog}
                values={dimensionValues}
                aspectRatio={aspectRatio}
                onValueChange={handleDimensionChange}
                onAspectRatioChange={handleAspectRatioChange}
                disabled={generating}
              />

            </>
          ) : (
            <p className="cc-params__hint">正在加载配置…</p>
          )}
        </div>
      </aside>

      {/* ── 右侧：生成画布主区 ── */}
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

        <div className="cc-stage__canvas">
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
            ) : displayedPptxPath ? (
              <div className="cc-preview-placeholder">
                <span className="cc-preview-placeholder__icon">📑</span>
                <p className="cc-preview-placeholder__title">文件已生成</p>
                <p className="cc-preview-placeholder__desc">PPTX 已保存到项目的 visuals 文件夹。</p>
                <button
                  className="studio-btn-ghost-sm"
                  type="button"
                  onClick={() => void getWorkbenchApi().revealPath(displayedPptxPath).catch((cause) => props.onError(cause instanceof Error ? cause.message : String(cause)))}
                >
                  打开所在文件夹
                </button>
              </div>
            ) : hasMultiImages ? (
              <div className="cc-multi-grid fade-in">
                {props.visualImagePaths.map((p, i) => (
                  <div key={p} className="cc-multi-cell">
                    <img src={toFileUrl(p)} alt={`图片 ${i + 1}`} />
                    <span className="cc-multi-label">{i + 1}</span>
                  </div>
                ))}
              </div>
            ) : props.visualImagePath ? (
              <div className="cc-art-frame fade-in">
                <img src={toFileUrl(props.visualImagePath)} alt="生成结果" />
              </div>
            ) : props.visualPreviewPath ? (
              <div className="cc-art-frame fade-in">
                <img src={toFileUrl(props.visualPreviewPath)} alt="预览" />
              </div>
            ) : presetPreviewPath ? (
              <PresetCanvasPreview key={presetPreviewPath} path={presetPreviewPath} />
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

          {props.visualPromptPreview && (
            <details className="cc-prompt-details">
              <summary>生成说明</summary>
              <pre>{props.visualPromptPreview}</pre>
            </details>
          )}
        </div>

        {/* 生成操作栏，固定在主区底部；出图服务自动使用设置页配置的默认项 */}
        <section className="cc-stage__action-bar">
          <div className="cc-stage__action-bar-main">
            <div className="cc-params__actions">
              <button
                className="studio-btn-primary-lg"
                disabled={!currentCatalog || !hasProject || projectMissing || !props.visualProviderId || generating || !sourceText.trim() || Boolean(props.historyNotice)}
                onClick={handleGenerate}
              >
                {generating ? "生成中…" : "开始生成"}
              </button>

              <div className="cc-params__secondary">
                <button
                  className="studio-btn-ghost-sm"
                  onClick={handleClear}
                  disabled={generating || !currentCatalog}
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
