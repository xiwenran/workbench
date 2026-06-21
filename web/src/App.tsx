import { startTransition, useEffect, useRef, useState } from "react";

import type {
  AppSettings,
  ImageProviderSecretConfig,
  ProviderSecretConfig
} from "@core/types.js";
import type { BootstrapState, ProjectGroup } from "./shared/contracts.js";
import type { SettingsSection } from "./lib/helpers.js";
import {
  defaultImageProviderLabel,
  defaultProviderLabel,
  humanizeErrorMessage
} from "./lib/helpers.js";
import {
  buildImageProviderPreset,
  buildProviderPreset,
  defaultSettingsDraft,
  EMPTY_SETTINGS,
  extensionTemplate,
  imageProviderTemplate,
  imagineRunnerTemplate,
  initialImageProviderId,
  initialProviderId,
  providerTemplate,
  resolveVisualPreset,
  type VisualPreset
} from "./lib/presets.js";
import { getWorkbenchApi, waitForWorkbenchApi } from "./lib/workbench-api.js";
import { LibraryModule } from "./components/modules/LibraryModule.js";
import { ImportModule } from "./components/modules/ImportModule.js";
import { NormalizeModule } from "./components/modules/NormalizeModule.js";
import { VisualModule } from "./components/modules/VisualModule.js";
import { PublishModule } from "./components/modules/PublishModule.js";
import { SettingsModule } from "./components/modules/SettingsModule.js";
import SkillsModule from "./components/modules/SkillsModule.js";
import type { VisualHistoryItem } from "./components/VisualArtifactsPanel.js";
import type { SkillRunProgress, WorkbenchSkill } from "./shared/contracts.js";
import { ProjectWorkflowBar } from "./components/ProjectWorkflowBar.js";
import { ModuleRightPanel } from "./components/ModuleRightPanel.js";
import { ProjectSummaryCard } from "./components/ProjectSummaryCard.js";
import { NextStepCard } from "./components/NextStepCard.js";
import { deriveProjectStage, getNextStepAction, type NextStepModule } from "./shared/project-stage.js";
import {
  createDraftImageProviderId,
  createDraftProviderId
} from "./lib/studio-copy.js";

type AppModule = "library" | "import" | "normalize" | "visual" | "publish" | "skills" | "settings";
type ImportMode = "text" | "markdown" | "url" | "youtube" | "x";
type VisualKind = "cover" | "infographic" | "xhs" | "illustrator" | "comic";

const MODULES: { id: AppModule; icon: string; label: string }[] = [
  { id: "library", icon: "📚", label: "内容库" },
  { id: "import", icon: "📥", label: "导入" },
  { id: "normalize", icon: "✏️", label: "整理" },
  { id: "visual", icon: "🎨", label: "视觉" },
  { id: "publish", icon: "📢", label: "发布" },
  { id: "skills", icon: "⚡", label: "技能" },
];

export function App() {
  const [bootstrap, setBootstrap] = useState<BootstrapState | null>(null);
  const [groups, setGroups] = useState<ProjectGroup[]>([]);
  const [settingsDraft, setSettingsDraft] = useState<AppSettings>(
    defaultSettingsDraft(EMPTY_SETTINGS, "")
  );
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [activeModule, setActiveModule] = useState<AppModule>("library");
  const [loading, setLoading] = useState(true);
  const [busyLabel, setBusyLabel] = useState("");
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const toastTimerRef = useRef<number | null>(null);

  function showToast(msg: string) {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast("");
      toastTimerRef.current = null;
    }, 2400);
  }

  // Content
  const [search, setSearch] = useState("");
  const [newProjectName, setNewProjectName] = useState("新内容项目");

  // Import
  const [sourceMode, setSourceMode] = useState<ImportMode>("text");
  const [sourceText, setSourceText] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [pickedFilePath, setPickedFilePath] = useState("");

  // Normalize / translate / format
  const [normalizedPreview, setNormalizedPreview] = useState("");
  const [translationPreview, setTranslationPreview] = useState("");
  const [translationProviderId, setTranslationProviderId] = useState("");
  const [translationLanguage, setTranslationLanguage] = useState("zh-CN");
  const [translationMode, setTranslationMode] = useState<"quick" | "standard" | "refined">("standard");
  const [enhanceQuotes, setEnhanceQuotes] = useState(false);
  const [enhanceSpacing, setEnhanceSpacing] = useState(true);
  const [enhanceEmphasis, setEnhanceEmphasis] = useState(true);
  const [enhancedPreview, setEnhancedPreview] = useState("");

  // Visual
  const [visualPromptPreview, setVisualPromptPreview] = useState("");
  const [visualPreviewPath, setVisualPreviewPath] = useState("");
  const [visualKind, setVisualKind] = useState<VisualKind>("cover");
  const [visualProviderId, setVisualProviderId] = useState("");
  const [visualPreset, setVisualPreset] = useState<VisualPreset>("editorial");
  const [visualCardCount, setVisualCardCount] = useState("6");
  const [visualImagePath, setVisualImagePath] = useState("");
  const [visualImagePaths, setVisualImagePaths] = useState<string[]>([]);
  const [visualHistory, setVisualHistory] = useState<VisualHistoryItem[]>([]);
  const [activeHistoryTimestamp, setActiveHistoryTimestamp] = useState<number | null>(null);
  const [catalogDimensions, setCatalogDimensions] = useState<
    Record<string, Record<string, string>>
  >(() => {
    try {
      const raw = localStorage.getItem("catalogDimensions");
      return raw ? (JSON.parse(raw) as Record<string, Record<string, string>>) : {};
    } catch {
      return {};
    }
  });
  const [catalogAspectRatios, setCatalogAspectRatios] = useState<Record<string, string>>(
    () => {
      try {
        const raw = localStorage.getItem("catalogAspectRatios");
        return raw ? (JSON.parse(raw) as Record<string, string>) : {};
      } catch {
        return {};
      }
    }
  );

  useEffect(() => {
    try {
      localStorage.setItem("catalogDimensions", JSON.stringify(catalogDimensions));
    } catch {
      // ignore quota / serialization errors
    }
  }, [catalogDimensions]);

  useEffect(() => {
    try {
      localStorage.setItem("catalogAspectRatios", JSON.stringify(catalogAspectRatios));
    } catch {
      // ignore
    }
  }, [catalogAspectRatios]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  function setCatalogDimension(skillName: string, key: string, value: string) {
    setCatalogDimensions((current) => ({
      ...current,
      [skillName]: {
        ...(current[skillName] ?? {}),
        [key]: value
      }
    }));
  }

  function setCatalogDimensionsBulk(skillName: string, dimensions: Record<string, string>) {
    setCatalogDimensions((current) => ({
      ...current,
      [skillName]: { ...dimensions }
    }));
  }

  function setCatalogAspectRatio(skillName: string, value: string) {
    setCatalogAspectRatios((current) => ({
      ...current,
      [skillName]: value
    }));
  }

  function clearCatalogDimensions(skillName: string) {
    setCatalogDimensions((current) => {
      const next = { ...current };
      delete next[skillName];
      return next;
    });
  }

  // Publish / export
  const [htmlExportPath, setHtmlExportPath] = useState("");
  const [exportLanguage, setExportLanguage] = useState("source");

  // Settings
  const [activeSettingsSection, setActiveSettingsSection] = useState<SettingsSection>("workspace");
  const [settingsTestPrompt, setSettingsTestPrompt] = useState(
    "A warm editorial-style cover image for a Chinese content creator workspace, clean typography, soft natural lighting."
  );
  const [settingsTestImagePath, setSettingsTestImagePath] = useState("");

  // Vendor (kept for SettingsEditor compatibility, not exposed in UI)
  const [vendorImportSource] = useState("/path/to/baoyu-skills");

  // Skills
  const [skills, setSkills] = useState<WorkbenchSkill[]>([]);
  const [runningSkillId, setRunningSkillId] = useState<string | null>(null);
  const [skillProgress, setSkillProgress] = useState<SkillRunProgress[]>([]);
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);

  async function refreshBootstrap(preferredProjectId?: string) {
    const workbenchApi = await waitForWorkbenchApi();
    const next = await workbenchApi.bootstrap();
    startTransition(() => {
      setBootstrap(next);
      setGroups(next.groups ?? []);
      setSettingsDraft(defaultSettingsDraft(next.settings, next.settings.projectRoot || ""));
      setTranslationProviderId((current) => current || initialProviderId(next.settings));
      setVisualProviderId((current) => current || initialImageProviderId(next.settings));
      setSelectedProjectId((current) => {
        if (preferredProjectId) {
          return preferredProjectId;
        }
        return current || next.projects[0]?.id || "";
      });
    });
    return next;
  }

  function updateBootstrapProjects(
    updater: (projects: BootstrapState["projects"]) => BootstrapState["projects"]
  ) {
    setBootstrap((current) => {
      if (!current) {
        return current;
      }

      return {
        ...current,
        projects: updater(current.projects)
      };
    });
  }

  async function hydrateProjectPreview(projectId: string, bootstrap_: BootstrapState | null) {
    const projects = bootstrap_?.projects ?? [];
    const project = projects.find((p) => p.id === projectId) ?? null;
    if (!project) {
      setNormalizedPreview("");
      setTranslationPreview("");
      setVisualPromptPreview("");
      setVisualPreviewPath("");
      setVisualImagePath("");
      setHtmlExportPath("");
      return;
    }

    const readIfExists = async (filePath: string) => {
      try {
        return await getWorkbenchApi().readTextFile(filePath);
      } catch {
        return "";
      }
    };

    const normalized = await readIfExists(`${project.path}/content/normalized.md`);
    const translated =
      translationLanguage && translationLanguage !== "source"
        ? await readIfExists(`${project.path}/translations/${translationLanguage}/translation.md`)
        : "";
    const prompt = await readIfExists(`${project.path}/visual/${visualKind}/prompt.txt`);
    setNormalizedPreview(normalized);
    setTranslationPreview(translated);
    setVisualPromptPreview(prompt);

    const htmlPath = `${project.path}/exports/article.html`;
    const visualPath = `${project.path}/visual/${visualKind}/preview.svg`;
    const generatedPngPath = `${project.path}/visual/${visualKind}/generated.png`;
    const generatedSvgPath = `${project.path}/visual/${visualKind}/generated.svg`;

    try {
      await getWorkbenchApi().readTextFile(htmlPath);
      setHtmlExportPath(htmlPath);
    } catch {
      setHtmlExportPath("");
    }

    try {
      await getWorkbenchApi().readTextFile(visualPath);
      setVisualPreviewPath(visualPath);
    } catch {
      setVisualPreviewPath("");
    }

    try {
      await getWorkbenchApi().readTextFile(generatedPngPath);
      setVisualImagePath(generatedPngPath);
    } catch {
      try {
        await getWorkbenchApi().readTextFile(generatedSvgPath);
        setVisualImagePath(generatedSvgPath);
      } catch {
        setVisualImagePath("");
      }
    }
  }

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        setLoading(true);
        const next = await refreshBootstrap();
        if (!active) return;
        if (!next.settings.projectRoot) {
          setActiveModule("settings");
        }
        await hydrateProjectPreview(next.projects[0]?.id ?? "", next);
        // 加载缓存的技能列表
        try {
          const cached = await getWorkbenchApi().listSkills();
          if (active) setSkills(cached);
        } catch {
          // 技能缓存不存在时忽略
        }
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        setError(humanizeErrorMessage(message));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, []);

  // 监听 skill 进度推送
  useEffect(() => {
    const onProgress = (progress: SkillRunProgress) => {
      setSkillProgress((prev) => {
        const idx = prev.findIndex((p) => p.stepIndex === progress.stepIndex && p.skillId === progress.skillId);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = progress;
          return next;
        }
        return [...prev, progress];
      });
    };
    getWorkbenchApi().onSkillProgress(onProgress);
    return () => {
      getWorkbenchApi().offSkillProgress(onProgress);
    };
  }, []);

  useEffect(() => {
    void hydrateProjectPreview(selectedProjectId, bootstrap);
  }, [selectedProjectId, bootstrap, translationLanguage, visualKind]);

  async function withBusy<T>(label: string, action: () => Promise<T>) {
    try {
      setBusyLabel(label);
      setError("");
      return await action();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(humanizeErrorMessage(message));
      throw cause;
    } finally {
      setBusyLabel("");
    }
  }

  async function handleSaveSettings() {
    await withBusy("正在保存设置", async () => {
      const sanitized: AppSettings = {
        projectRoot: settingsDraft.projectRoot.trim(),
        providers: settingsDraft.providers
          .filter((p) => (p.apiKey ?? "").trim() || p.model?.trim() || p.endpoint?.trim())
          .map((p, i) => ({
            ...p,
            id: p.id.trim() || `provider-${i + 1}`,
            label: defaultProviderLabel(p, i)
          })),
        imageProviders: settingsDraft.imageProviders
          .filter((p) => (p.apiKey ?? "").trim() || p.model?.trim() || p.endpoint?.trim())
          .map((p, i) => ({
            ...p,
            id: p.id.trim() || `image-provider-${i + 1}`,
            label: defaultImageProviderLabel(p, i)
          })),
        imagineRunner: settingsDraft.imagineRunner,
        extensions: settingsDraft.extensions.filter((e) => e.url.trim()),
        skillsRepoUrl: settingsDraft.skillsRepoUrl,
        autoPublish: settingsDraft.autoPublish
      };

      await getWorkbenchApi().saveSettings(sanitized);
      const next = await refreshBootstrap(selectedProjectId);
      setTranslationProviderId(initialProviderId(next.settings));
      setVisualProviderId(initialImageProviderId(next.settings));
      if (next.settings.projectRoot.trim()) {
        setActiveModule("library");
      }
      showToast("设置已保存");
    });
  }

  async function handleCreateProject() {
    await withBusy("正在创建内容", async () => {
      const project = await getWorkbenchApi().createProject({
        name: newProjectName,
        primaryLanguage: "zh-CN"
      });
      await refreshBootstrap(project.id);
      setSelectedProjectId(project.id);
      setActiveModule("import");
      showToast(`「${newProjectName}」已创建`);
    });
  }

  async function handleCreateGroup(name: string) {
    const nextName = name.trim();
    if (!nextName) {
      return;
    }

    await withBusy("正在创建分类", async () => {
      const group = await getWorkbenchApi().createProjectGroup({ name: nextName });
      setGroups((current) => [...current, group]);
      showToast(`分类「${nextName}」已创建`);
    });
  }

  async function handleRenameGroup(id: string, name: string) {
    const nextName = name.trim();
    if (!nextName) {
      return;
    }

    await withBusy("正在重命名分类", async () => {
      await getWorkbenchApi().renameProjectGroup({ id, name: nextName });
      setGroups((current) =>
        current.map((group) => (group.id === id ? { ...group, name: nextName } : group))
      );
      showToast("分类已重命名");
    });
  }

  async function handleDeleteGroup(id: string) {
    await withBusy("正在删除分类", async () => {
      await getWorkbenchApi().deleteProjectGroup({ id });
      setGroups((current) => current.filter((group) => group.id !== id));
      updateBootstrapProjects((projects) =>
        projects.map((project) =>
          project.groupId === id ? { ...project, groupId: null } : project
        )
      );
      showToast("分类已删除");
    });
  }

  async function handleMoveToGroup(projectId: string, groupId: string | null) {
    await withBusy("正在移动项目", async () => {
      await getWorkbenchApi().moveProjectToGroup({ projectId, groupId });
      updateBootstrapProjects((projects) =>
        projects.map((project) =>
          project.id === projectId ? { ...project, groupId } : project
        )
      );
      showToast(groupId ? "项目已移动到分类" : "项目已移到未分类");
    });
  }

  async function handlePickMarkdown() {
    const picked = await getWorkbenchApi().pickMarkdownFile();
    if (!picked) return;
    setPickedFilePath(picked.path);
    setSourceMode("markdown");
    setSourceText(picked.content);
  }

  async function handlePickProjectDirectory() {
    const picked = await getWorkbenchApi().pickProjectDirectory();
    if (!picked) return;
    setSettingsDraft((current) => ({ ...current, projectRoot: picked.path }));
  }

  function applyProviderPreset(template: "gemini" | "claude" | "openai-compatible" | "claude-cli") {
    let nextProvider: ProviderSecretConfig;
    if (template === "claude-cli") {
      nextProvider = {
        id: createDraftProviderId(),
        kind: "claude-cli",
        label: "Claude 本机订阅",
        model: "sonnet",
      };
    } else {
      nextProvider = {
        ...buildProviderPreset(template, 0),
        id: createDraftProviderId()
      };
    }

    setSettingsDraft((current) => {
      const nextProviders = [...current.providers];
      nextProviders[0] = nextProvider;
      return { ...current, providers: nextProviders };
    });
    setTranslationProviderId(nextProvider.id);
    setActiveSettingsSection("llm");
  }

  function applyImageProviderPreset(template: "google-gemini" | "openai-images" | "openai-compatible") {
    const nextProvider = {
      ...buildImageProviderPreset(template, 0),
      id: createDraftImageProviderId()
    };

    setSettingsDraft((current) => {
      const nextProviders = [...current.imageProviders];
      nextProviders[0] = nextProvider;
      return { ...current, imageProviders: nextProviders };
    });
    setVisualProviderId(nextProvider.id);
    setActiveSettingsSection("image");
  }

  async function ingestProjectSource(input: { type: ImportMode; content?: string; url?: string }) {
    await withBusy("正在导入内容", async () => {
      const result =
        input.type === "url" || input.type === "youtube" || input.type === "x"
          ? await getWorkbenchApi().ingestSource({
              projectId: selectedProjectId,
              type: input.type,
              url: input.url?.trim() || ""
            })
          : await getWorkbenchApi().ingestSource({
              projectId: selectedProjectId,
              type: input.type as "text" | "markdown",
              content: input.content || ""
            });

      const normalized = await getWorkbenchApi().readTextFile(result.normalizedPath);
      setNormalizedPreview(normalized);
      await refreshBootstrap(selectedProjectId);
      setActiveModule("normalize");
    });
  }

  async function handleIngestSource() {
    await ingestProjectSource(
      sourceMode === "url"
        ? { type: "url", url: sourceUrl }
        : { type: sourceMode, content: sourceText }
    );
  }

  async function handleIngestYoutube(url: string) {
    await withBusy("正在提取 YouTube 字幕...", async () => {
      const result = await getWorkbenchApi().ingestSource({
        projectId: selectedProjectId,
        type: "youtube",
        url
      });
      const normalized = await getWorkbenchApi().readTextFile(result.normalizedPath);
      setNormalizedPreview(normalized);
      await refreshBootstrap(selectedProjectId);
      showToast("YouTube 字幕导入成功");
      setActiveModule("normalize");
    });
  }

  async function handleIngestX(url: string) {
    await withBusy("正在提取 X 帖子...", async () => {
      const result = await getWorkbenchApi().ingestSource({
        projectId: selectedProjectId,
        type: "x",
        url
      });
      const normalized = await getWorkbenchApi().readTextFile(result.normalizedPath);
      setNormalizedPreview(normalized);
      await refreshBootstrap(selectedProjectId);
      showToast("X 帖子导入成功");
      setActiveModule("normalize");
    });
  }

  async function handlePickMarkdownAndIngest() {
    const picked = await getWorkbenchApi().pickMarkdownFile();
    if (!picked) return;
    setPickedFilePath(picked.path);
    setSourceMode("markdown");
    setSourceText(picked.content);
    await ingestProjectSource({ type: "markdown", content: picked.content });
  }

  async function handleEnhance() {
    if (!selectedProjectId) return;
    await withBusy("正在格式化 Markdown...", async () => {
      const result = await getWorkbenchApi().enhanceContent({
        projectId: selectedProjectId,
        quotes: enhanceQuotes,
        spacing: enhanceSpacing,
        emphasis: enhanceEmphasis
      });
      setEnhancedPreview(result.text);
      showToast("格式化完成");
    });
  }

  async function handleTranslate(extraRequirements?: string) {
    if (!selectedProjectId || !translationProviderId) return;
    await withBusy("正在翻译内容", async () => {
      const result = await getWorkbenchApi().translateProject({
        projectId: selectedProjectId,
        providerId: translationProviderId,
        targetLanguage: translationLanguage,
        mode: translationMode,
        extraRequirements: extraRequirements?.trim() || undefined
      });
      const translated = await getWorkbenchApi().readTextFile(result.outputPath);
      setTranslationPreview(translated);
      setExportLanguage(translationLanguage);
      await refreshBootstrap(selectedProjectId);
      showToast("翻译完成");
    });
  }

  async function handleGenerateVisual() {
    if (!selectedProjectId) return;
    setError("");
    try {
      setBusyLabel("正在准备提示词...");
      const resolvedPreset = resolveVisualPreset(visualPreset);
      setBusyLabel("图片生成中，通常需要 15-60 秒...");
      const result = await getWorkbenchApi().generateVisual({
        projectId: selectedProjectId,
        kind: visualKind,
        providerId: visualProviderId || undefined,
        options: {
          mood: resolvedPreset.mood,
          style: resolvedPreset.style,
          cardCount: Number.parseInt(visualCardCount, 10) || 6
        }
      });
      setBusyLabel("正在保存结果...");
      const prompt = await getWorkbenchApi().readTextFile(result.promptPath);
      setVisualPromptPreview(prompt);
      setVisualPreviewPath(result.previewPath);
      setVisualImagePath(result.imagePath);
      setVisualImagePaths(result.imagePaths);
      await refreshBootstrap(selectedProjectId);
      showToast("图片生成成功");
      setActiveModule("publish");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(humanizeErrorMessage(message));
    } finally {
      setBusyLabel("");
    }
  }

  async function handleExportHtml() {
    if (!selectedProjectId) return;
    await withBusy("正在导出网页结果", async () => {
      const result = await getWorkbenchApi().exportHtml({
        projectId: selectedProjectId,
        language: exportLanguage === "source" ? undefined : exportLanguage
      });
      setHtmlExportPath(result.outputPath);
      await refreshBootstrap(selectedProjectId);
      showToast("网页已导出");
    });
  }

  // autoPublish toggle 防抖：避免快速连点多次 saveSettings
  const autoPublishSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  function handleAutoPublishChange(enabled: boolean) {
    const next = { ...settingsDraft, autoPublish: enabled };
    setSettingsDraft(next);
    if (autoPublishSaveTimer.current) clearTimeout(autoPublishSaveTimer.current);
    autoPublishSaveTimer.current = setTimeout(() => {
      void getWorkbenchApi().saveSettings(next);
    }, 400);
  }

  async function handlePublishTo(platform: "x" | "wechat" | "weibo") {
    const content = normalizedPreview.trim();
    if (!content) return;

    const platformConfig = {
      x: {
        url: "https://x.com/compose/post",
        copy: content.slice(0, 280),
        toast: "已复制内容（280 字限制），正在打开 X"
      },
      wechat: {
        url: "https://mp.weixin.qq.com/",
        copy: content,
        toast: "已复制正文，正在打开微信公众号后台"
      },
      weibo: {
        url: "https://weibo.com/",
        copy: content.slice(0, 2000),
        toast: "已复制内容，正在打开微博"
      }
    };

    // 实验性自动发布：通过浏览器连接自动填写表单，默认不自动提交。
    if (settingsDraft.autoPublish && selectedProjectId) {
      showToast("正在连接浏览器并自动填写内容...");
      try {
        const result = await getWorkbenchApi().publishToPlatform({
          projectId: selectedProjectId,
          platform,
          content,
          imagePath: visualImagePath || undefined
        });
        if (result.mode === "cli") {
          showToast("已在浏览器中自动填写，请检查后手动点击发布");
          return;
        }
      } catch {
        // fallthrough to V1
      }
      // autoPublish 失败：静默切 V1，toast 由 V1 统一展示（避免双 toast 覆盖）
    }

    // V1 fallback：复制到剪贴板 + 打开平台
    const cfg = platformConfig[platform];
    await navigator.clipboard.writeText(cfg.copy);
    await getWorkbenchApi().openExternal(cfg.url);
    showToast(cfg.toast);
  }

  async function handleCompressImage() {
    if (!visualImagePath) return;
    await withBusy("正在压缩图片...", async () => {
      const result = await getWorkbenchApi().compressImage({ imagePath: visualImagePath });
      const saved = Math.round((1 - result.compressedSize / result.originalSize) * 100);
      setVisualImagePath(result.outputPath);
      showToast(`压缩完成，节省 ${saved}%`);
    });
  }

  async function handleSyncSkills() {
    setIsSyncing(true);
    try {
      const result = await getWorkbenchApi().syncSkills();
      setSkills(result.skills);
      setLastSyncedAt(new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }));
      showToast(`同步完成，共 ${result.count} 个技能`);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(humanizeErrorMessage(message));
    } finally {
      setIsSyncing(false);
    }
  }

  async function handleRunSkill(skillId: string, projectId: string) {
    setRunningSkillId(skillId);
    setSkillProgress([]);
    try {
      await getWorkbenchApi().runSkill({ skillId, projectId });
      showToast("技能运行完成");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(humanizeErrorMessage(message));
    } finally {
      setRunningSkillId(null);
    }
  }

  async function handleGenerateSettingsTestImage() {
    const providerId = visualProviderId || settingsDraft.imageProviders[0]?.id;
    if (!providerId) {
      setError("请先连接一个出图服务。");
      return;
    }
    const result = await withBusy("正在生成测试图", () =>
      getWorkbenchApi().generateTestImage({ providerId, prompt: settingsTestPrompt })
    );
    setSettingsTestImagePath(result.outputPath);
  }

  function updateProvider(index: number, patch: Partial<ProviderSecretConfig>) {
    setSettingsDraft((current) => ({
      ...current,
      providers: current.providers.map((p, i) => (i === index ? { ...p, ...patch } : p))
    }));
  }

  function updateImageProvider(index: number, patch: Partial<ImageProviderSecretConfig>) {
    setSettingsDraft((current) => ({
      ...current,
      imageProviders: current.imageProviders.map((p, i) => (i === index ? { ...p, ...patch } : p))
    }));
  }

  function updateImagineRunner(patch: Partial<NonNullable<AppSettings["imagineRunner"]>>) {
    setSettingsDraft((current) => ({
      ...current,
      imagineRunner: {
        ...(current.imagineRunner ??
          imagineRunnerTemplate(current.projectRoot || bootstrap?.settings.projectRoot || "")),
        ...patch
      }
    }));
  }

  function updateExtension(index: number, url: string) {
    setSettingsDraft((current) => ({
      ...current,
      extensions: current.extensions.map((e, i) => (i === index ? { ...e, url } : e))
    }));
  }

  function removeProvider(index: number) {
    setSettingsDraft((current) => ({
      ...current,
      providers: current.providers.filter((_, i) => i !== index)
    }));
  }

  function removeImageProvider(index: number) {
    setSettingsDraft((current) => ({
      ...current,
      imageProviders: current.imageProviders.filter((_, i) => i !== index)
    }));
  }

  const readyProviderCount = bootstrap?.environment.providers.readyCount ?? 0;
  const readyImageProviderCount = bootstrap?.environment.imageProviders.readyCount ?? 0;

  const derivedStage = deriveProjectStage({
    hasImportedSource: Boolean(sourceText || pickedFilePath || sourceUrl || normalizedPreview),
    hasNormalized: Boolean(normalizedPreview),
    hasTranslated: Boolean(translationPreview),
    hasVisual: Boolean(visualImagePath) || visualImagePaths.length > 0,
    hasPublished: Boolean(htmlExportPath)
  });

  const selectedProjectName =
    bootstrap?.projects.find((p) => p.id === selectedProjectId)?.name ?? "";

  function handleGotoModule(module: NextStepModule) {
    setActiveModule(module);
  }

  const selectedImageProviderDraft =
    settingsDraft.imageProviders.find((p) => p.id === visualProviderId) ??
    settingsDraft.imageProviders[0] ??
    null;

  if (loading) {
    return (
      <div className="splash-screen">
        <div className="splash-card">
          <div className="splash-logo">✦</div>
          <h1 className="splash-title">内容工作台</h1>
          <div className="splash-loader">
            <span /><span /><span />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={`app-shell${activeModule === "visual" ? " app-shell--immersive" : ""}`}>
      <nav className="module-rail">
        {MODULES.map((m) => (
          <button
            key={m.id}
            className={`module-btn ${activeModule === m.id ? "active" : ""}`}
            onClick={() => setActiveModule(m.id)}
            title={m.label}
          >
            <span className="module-icon">{m.icon}</span>
            <span className="module-label">{m.label}</span>
          </button>
        ))}
        <div className="rail-spacer" />
        <button
          className={`module-btn ${activeModule === "settings" ? "active" : ""}`}
          onClick={() => setActiveModule("settings")}
          title="设置"
        >
          <span className="module-icon">⚙</span>
          <span className="module-label">设置</span>
        </button>
        <div className="connection-dots">
          <span className={readyProviderCount > 0 ? "cdot on" : "cdot"} title="AI 连接" />
          <span className={readyImageProviderCount > 0 ? "cdot on" : "cdot"} title="出图服务" />
        </div>
      </nav>

      <main className="module-stage">
        {toast && <div className="toast-message">{toast}</div>}
        {busyLabel && <div className="busy-banner">{busyLabel}</div>}
        {error && (
          <div className="error-banner">
            <span>{error}</span>
            <button className="error-dismiss" onClick={() => setError("")}>✕</button>
          </div>
        )}

        <ProjectWorkflowBar
          projectName={selectedProjectName}
          stage={derivedStage}
          onGotoModule={handleGotoModule}
        />

        <div className={`module-content${["visual","publish","skills","settings"].includes(activeModule) ? " module-flush" : ""}`} key={activeModule}>
          {activeModule === "library" && (
            <LibraryModule
              bootstrap={bootstrap}
              groups={groups}
              selectedProjectId={selectedProjectId}
              search={search}
              newProjectName={newProjectName}
              normalizedPreview={normalizedPreview}
              visualImagePath={visualImagePath}
              htmlExportPath={htmlExportPath}
              onSearchChange={setSearch}
              onNewProjectNameChange={setNewProjectName}
              onCreateProject={() => void handleCreateProject()}
              onCreateGroup={(name) => void handleCreateGroup(name)}
              onRenameGroup={(id, name) => void handleRenameGroup(id, name)}
              onDeleteGroup={(id) => void handleDeleteGroup(id)}
              onMoveToGroup={(projectId, groupId) => void handleMoveToGroup(projectId, groupId)}
              onSelectProject={setSelectedProjectId}
              onRevealProject={(path) => void getWorkbenchApi().revealPath(path)}
              onGoImport={() => setActiveModule("import")}
              onGoNormalize={() => setActiveModule("normalize")}
              onGoVisual={() => setActiveModule("visual")}
              onGoPublish={() => setActiveModule("publish")}
              onGotoModule={handleGotoModule}
            />
          )}

          {activeModule === "import" && (
            <ImportModule
              selectedProjectId={selectedProjectId}
              sourceMode={sourceMode}
              sourceText={sourceText}
              sourceUrl={sourceUrl}
              pickedFilePath={pickedFilePath}
              onSourceModeChange={setSourceMode}
              onSourceTextChange={setSourceText}
              onSourceUrlChange={setSourceUrl}
              onPickMarkdown={() => void handlePickMarkdown()}
              onPickMarkdownAndIngest={() => void handlePickMarkdownAndIngest()}
              onIngestSource={() => void handleIngestSource()}
              onIngestYoutube={(url) => void handleIngestYoutube(url)}
              onIngestX={(url) => void handleIngestX(url)}
              onGotoModule={handleGotoModule}
            />
          )}

          {activeModule === "normalize" && (
            <NormalizeModule
              bootstrap={bootstrap}
              selectedProjectId={selectedProjectId}
              normalizedPreview={normalizedPreview}
              translationPreview={translationPreview}
              translationProviderId={translationProviderId}
              translationLanguage={translationLanguage}
              translationMode={translationMode}
              onSelectProject={setSelectedProjectId}
              onTranslationProviderChange={setTranslationProviderId}
              onTranslationLanguageChange={setTranslationLanguage}
              onTranslationModeChange={setTranslationMode}
              onTranslate={(extra) => void handleTranslate(extra)}
              onCopyNormalized={() => {
                void navigator.clipboard.writeText(normalizedPreview);
                showToast("已复制正文到剪贴板");
              }}
              enhancedPreview={enhancedPreview}
              enhanceQuotes={enhanceQuotes}
              enhanceSpacing={enhanceSpacing}
              enhanceEmphasis={enhanceEmphasis}
              onEnhanceQuotesChange={setEnhanceQuotes}
              onEnhanceSpacingChange={setEnhanceSpacing}
              onEnhanceEmphasisChange={setEnhanceEmphasis}
              onEnhance={() => void handleEnhance()}
              onGotoModule={handleGotoModule}
            />
          )}

          {activeModule === "visual" && (
            <VisualModule
              bootstrap={bootstrap}
              selectedProjectId={selectedProjectId}
              visualKind={visualKind}
              visualProviderId={visualProviderId}
              visualImagePath={visualImagePath}
              visualImagePaths={visualImagePaths}
              visualPreviewPath={visualPreviewPath}
              visualPromptPreview={visualPromptPreview}
              visualHistory={visualHistory}
              activeHistoryTimestamp={activeHistoryTimestamp}
              articleContext={normalizedPreview}
              catalogDimensions={catalogDimensions}
              catalogAspectRatios={catalogAspectRatios}
              onSelectProject={setSelectedProjectId}
              onVisualKindChange={setVisualKind}
              onVisualProviderChange={setVisualProviderId}
              onCatalogDimensionChange={setCatalogDimension}
              onCatalogDimensionsBulkSet={setCatalogDimensionsBulk}
              onCatalogAspectRatioChange={setCatalogAspectRatio}
              onClearCatalogDimensions={clearCatalogDimensions}
              onCatalogVisualGenerated={({ imagePaths, promptFilePaths }) => {
                setVisualImagePaths(imagePaths);
                setVisualImagePath(imagePaths[0] ?? "");
                const timestamp = Date.now();
                setVisualHistory((prev) => [...prev, { imagePaths, kind: visualKind, timestamp }]);
                setActiveHistoryTimestamp(timestamp);
                void (async () => {
                  const promptPath = promptFilePaths[0];
                  if (!promptPath) {
                    setVisualPromptPreview("");
                    return;
                  }
                  try {
                    const prompt = await getWorkbenchApi().readTextFile(promptPath);
                    setVisualPromptPreview(prompt);
                  } catch {
                    setVisualPromptPreview("");
                  }
                })();
                void refreshBootstrap(selectedProjectId);
              }}
              onSelectHistoryItem={(item) => {
                setVisualImagePaths(item.imagePaths);
                setVisualImagePath(item.imagePaths[0] ?? "");
                setActiveHistoryTimestamp(item.timestamp);
              }}
              onShowToast={showToast}
              onError={(msg) => setError(humanizeErrorMessage(msg))}
              onBusyChange={setBusyLabel}
              onCompressImage={() => void handleCompressImage()}
              onGotoModule={handleGotoModule}
            />
          )}

          {activeModule === "publish" && (
            <PublishModule
              bootstrap={bootstrap}
              selectedProjectId={selectedProjectId}
              normalizedPreview={normalizedPreview}
              translationPreview={translationPreview}
              translationLanguage={translationLanguage}
              visualImagePath={visualImagePath}
              htmlExportPath={htmlExportPath}
              exportLanguage={exportLanguage}
              onSelectProject={setSelectedProjectId}
              onExportLanguageChange={setExportLanguage}
              onExportHtml={() => void handleExportHtml()}
              onRevealPath={(path) => void getWorkbenchApi().revealPath(path)}
              onCopyNormalized={() => void navigator.clipboard.writeText(normalizedPreview)}
              onShowToast={showToast}
              autoPublish={settingsDraft.autoPublish ?? false}
              onAutoPublishChange={handleAutoPublishChange}
              onPublishTo={(platform) => void handlePublishTo(platform)}
            />
          )}

          {activeModule === "skills" && (
            <SkillsModule
              skills={skills}
              projects={bootstrap?.projects ?? []}
              selectedProjectId={selectedProjectId}
              runningSkillId={runningSkillId}
              skillProgress={skillProgress}
              onSyncSkills={() => void handleSyncSkills()}
              onRunSkill={(skillId, projectId) => void handleRunSkill(skillId, projectId)}
              isSyncing={isSyncing}
              lastSyncedAt={lastSyncedAt}
            />
          )}

          {activeModule === "settings" && (
            <SettingsModule
              bootstrap={bootstrap}
              settingsDraft={settingsDraft}
              activeSection={activeSettingsSection}
              selectedImageProvider={selectedImageProviderDraft}
              settingsTestPrompt={settingsTestPrompt}
              settingsTestImagePath={settingsTestImagePath}
              onSectionChange={setActiveSettingsSection}
              onSettingsChange={setSettingsDraft}
              onPickProjectDirectory={() => handlePickProjectDirectory()}
              onApplyProviderPreset={applyProviderPreset}
              onApplyImageProviderPreset={applyImageProviderPreset}
              onProviderChange={updateProvider}
              onImageProviderChange={updateImageProvider}
              onImagineRunnerChange={updateImagineRunner}
              onExtensionChange={updateExtension}
              onAddProvider={() =>
                setSettingsDraft((current) => ({
                  ...current,
                  providers: [...current.providers, providerTemplate(current.providers.length + 1)]
                }))
              }
              onAddImageProvider={() =>
                setSettingsDraft((current) => ({
                  ...current,
                  imageProviders: [
                    ...current.imageProviders,
                    imageProviderTemplate(current.imageProviders.length + 1)
                  ]
                }))
              }
              onAddExtension={() =>
                setSettingsDraft((current) => ({
                  ...current,
                  extensions: [...current.extensions, extensionTemplate(current.extensions.length + 1)]
                }))
              }
              onRemoveProvider={removeProvider}
              onRemoveImageProvider={removeImageProvider}
              onSaveSettings={() => void handleSaveSettings()}
              onSettingsTestPromptChange={setSettingsTestPrompt}
              onGenerateSettingsTestImage={() => void handleGenerateSettingsTestImage()}
              onOpenImageSettings={() => setActiveSettingsSection("image")}
              onOpenLlmSettings={() => setActiveSettingsSection("llm")}
            />
          )}
        </div>
      </main>

      {activeModule !== "visual" && selectedProjectId && (
        <ModuleRightPanel>
          <ProjectSummaryCard
            projectName={selectedProjectName}
            stage={derivedStage}
            counts={{
              normalizedChars: normalizedPreview.length,
              translatedChars: translationPreview.length,
              visualCount: visualImagePaths.length || (visualImagePath ? 1 : 0),
              exported: Boolean(htmlExportPath)
            }}
          />
          {activeModule === "library" && selectedProjectId && (() => {
            const selected = bootstrap?.projects.find((p) => p.id === selectedProjectId);
            const projectPath = selected?.path ?? "";
            const nextAction = getNextStepAction(derivedStage);
            return (
              <>
                <NextStepCard
                  action={nextAction}
                  onTrigger={() => handleGotoModule(nextAction.module)}
                />
                <button
                  className="studio-library-reveal-btn"
                  disabled={!projectPath}
                  onClick={() => {
                    if (projectPath) {
                      void getWorkbenchApi().revealPath(projectPath);
                    }
                  }}
                >
                  在访达中打开
                </button>
              </>
            );
          })()}
        </ModuleRightPanel>
      )}
    </div>
  );
}
