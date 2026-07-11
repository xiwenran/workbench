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
import { ContentCreationModule, CONTENT_CREATION_TOOLS } from "./components/modules/ContentCreationModule.js";
import { HistoryModule } from "./components/modules/HistoryModule.js";
import { TextToolsModule, TEXT_TOOLS, type TextToolKind } from "./components/modules/TextToolsModule.js";
import { PlaceholderModule } from "./components/PlaceholderModule.js";
import type { VisualHistoryItem } from "./components/VisualArtifactsPanel.js";
import type { SkillRunProgress, WorkbenchSkill } from "./shared/contracts.js";
import { deriveProjectStage } from "./shared/project-stage.js";
import {
  createDraftImageProviderId,
  createDraftProviderId
} from "./lib/studio-copy.js";

// ── 导航类型 ────────────────────────────────────────────────────

/** 顶级分组 */
type NavGroup = "content-creation" | "ai-image" | "text-tools" | "publish" | "settings";

/** 各分组下的子页面 */
type AppModule =
  | "library"
  | "import"
  | "normalize"
  | "visual"
  | "publish"
  | "skills"
  | "settings"
  | "content-creation"   // 内容做图（新）
  | "history"            // 历史记录（新，P4-6 第二单）
  | "ai-image"           // AI 出图（占位）
  | "text-tools"         // 文字工具（占位）
  | "publish-tools";     // 发布（占位）

type ImportMode = "text" | "markdown" | "url" | "youtube" | "x";
type VisualKind = "cover" | "infographic" | "xhs" | "illustrator" | "comic";

// ── 导航配置 ────────────────────────────────────────────────────

/** 「即将上线」占位分组（内容做图已展开为直接工具项，不在此列表中） */
const PLACEHOLDER_NAV_GROUPS: {
  id: NavGroup;
  icon: string;
  label: string;
  module: AppModule;
}[] = [
  { id: "ai-image", icon: "🤖", label: "AI 出图", module: "ai-image" },
  { id: "publish", icon: "📢", label: "发布", module: "publish-tools" },
];

export function App() {
  const [bootstrap, setBootstrap] = useState<BootstrapState | null>(null);
  const [groups, setGroups] = useState<ProjectGroup[]>([]);
  const [settingsDraft, setSettingsDraft] = useState<AppSettings>(
    defaultSettingsDraft(EMPTY_SETTINGS, "")
  );
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [activeModule, setActiveModule] = useState<AppModule>("content-creation");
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
  const [textToolKind, setTextToolKind] = useState<TextToolKind>("translate");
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
        if (preferredProjectId !== undefined) {
          return preferredProjectId;
        }
        if (current && next.projects.some((project) => project.id === current)) {
          return current;
        }
        return next.projects[0]?.id || "";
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
    setVisualImagePath("");
    setVisualImagePaths([]);
    setVisualHistory([]);
    setActiveHistoryTimestamp(null);

    const projects = bootstrap_?.projects ?? [];
    const project = projects.find((p) => p.id === projectId) ?? null;
    if (!project) {
      setNormalizedPreview("");
      setTranslationPreview("");
      setVisualPromptPreview("");
      setVisualPreviewPath("");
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
        setActiveModule("content-creation");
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
      showToast(`「${newProjectName}」已创建`);
    });
  }

  async function handleCreateGroup(name: string) {
    const nextName = name.trim();
    if (!nextName) return;
    await withBusy("正在创建分类", async () => {
      const group = await getWorkbenchApi().createProjectGroup({ name: nextName });
      setGroups((current) => [...current, group]);
      showToast(`分类「${nextName}」已创建`);
    });
  }

  async function handleRenameGroup(id: string, name: string) {
    const nextName = name.trim();
    if (!nextName) return;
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

  async function handleRevealProject(projectId: string) {
    const project = bootstrap?.projects.find((item) => item.id === projectId);
    if (!project) return;
    await withBusy("正在打开项目位置", async () => {
      await getWorkbenchApi().revealPath(project.path);
      showToast("已打开项目位置");
    });
  }

  async function handleRemoveProject(projectId: string) {
    const currentProjects = bootstrap?.projects ?? [];
    const remainingProjects = currentProjects.filter((project) => project.id !== projectId);
    const nextSelectedProjectId =
      projectId === selectedProjectId ? (remainingProjects[0]?.id ?? "") : selectedProjectId;

    await withBusy("正在移除项目", async () => {
      const result = await getWorkbenchApi().removeProject({ projectId });
      const next = await refreshBootstrap(nextSelectedProjectId);
      if (nextSelectedProjectId === "") {
        await hydrateProjectPreview("", next);
      }
      showToast(`「${result.removedProject.name}」已从列表移除`);
    });
  }

  async function handleDeleteProject(projectId: string) {
    const currentProjects = bootstrap?.projects ?? [];
    const remainingProjects = currentProjects.filter((project) => project.id !== projectId);
    const nextSelectedProjectId =
      projectId === selectedProjectId ? (remainingProjects[0]?.id ?? "") : selectedProjectId;

    await withBusy("正在删除项目", async () => {
      const result = await getWorkbenchApi().deleteProject({ projectId });
      const next = await refreshBootstrap(nextSelectedProjectId);
      if (nextSelectedProjectId === "") {
        await hydrateProjectPreview("", next);
      }
      showToast(`「${result.deletedProject.name}」已删除，文件夹已移到废纸篓`);
    });
  }

  function applyProviderPreset(
    template: "gemini" | "claude" | "openai-compatible" | "claude-cli" | "codex-cli" | "volcano-ark"
  ) {
    let nextProvider: ProviderSecretConfig;
    if (template === "claude-cli") {
      nextProvider = {
        id: createDraftProviderId(),
        kind: "claude-cli",
        label: "Claude 本机订阅",
        model: "sonnet",
      };
    } else if (template === "codex-cli") {
      nextProvider = {
        id: createDraftProviderId(),
        kind: "codex-cli",
        label: "Codex 本机订阅",
        model: "",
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
    }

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

  // splash screen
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

  // ── 渲染 ────────────────────────────────────────────────────────

  return (
    <div className="app-shell-v2">
      {/* ── 左侧导航 ── */}
      <nav className="nav-rail">
        {/* 品牌标识 */}
        <div className="nav-rail__brand">
          <span className="nav-rail__brand-mark">✦</span>
          <span className="nav-rail__brand-name">工作台</span>
        </div>

        {/* 功能分组 */}
        <div className="nav-rail__groups">
          <p className="nav-rail__section-label">功能</p>

          {/* 内容做图：分组标题 + 直接展开 5 个工具项（合并原「选择类型」列） */}
          <div className="cc-sidebar__section">
            <p className="nav-rail__group-title">🎨 内容做图</p>
            <div className="cc-sidebar__tools">
              {CONTENT_CREATION_TOOLS.map((tool) => {
                const active = activeModule === "content-creation" && visualKind === tool.kind;
                return (
                  <button
                    key={tool.kind}
                    className={`cc-tool-card${active ? " is-active" : ""}`}
                    onClick={() => {
                      setActiveModule("content-creation");
                      setVisualKind(tool.kind);
                    }}
                  >
                    <span className="cc-tool-card__icon">{tool.icon}</span>
                    <span className="cc-tool-card__body">
                      <span className="cc-tool-card__name">{tool.name}</span>
                      <span className="cc-tool-card__desc">{tool.desc}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 文字工具：分组标题 + 直接展开 6 个工具项（P4-3，做实，去掉「即将上线」占位） */}
          <div className="cc-sidebar__section">
            <p className="nav-rail__group-title">✍️ 文字工具</p>
            <div className="cc-sidebar__tools">
              {TEXT_TOOLS.map((tool) => {
                const active = activeModule === "text-tools" && textToolKind === tool.kind;
                return (
                  <button
                    key={tool.kind}
                    className={`cc-tool-card${active ? " is-active" : ""}`}
                    onClick={() => {
                      setActiveModule("text-tools");
                      setTextToolKind(tool.kind);
                    }}
                  >
                    <span className="cc-tool-card__icon">{tool.icon}</span>
                    <span className="cc-tool-card__body">
                      <span className="cc-tool-card__name">{tool.name}</span>
                      <span className="cc-tool-card__desc">{tool.desc}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 历史记录：合并原「历史产物」+「生成记录」，带回收站式管理 */}
          <button
            className={`nav-rail__group-btn${activeModule === "history" ? " is-active" : ""}`}
            onClick={() => setActiveModule("history")}
          >
            <span className="nav-rail__group-icon">🗂</span>
            <span className="nav-rail__group-label">历史记录</span>
          </button>

          {/* 其余「即将上线」占位分组 */}
          {PLACEHOLDER_NAV_GROUPS.map((group) => (
            <button
              key={group.id}
              className={`nav-rail__group-btn${activeModule === group.module ? " is-active" : ""} is-placeholder`}
              onClick={() => setActiveModule(group.module)}
            >
              <span className="nav-rail__group-icon">{group.icon}</span>
              <span className="nav-rail__group-label">{group.label}</span>
              <span className="nav-rail__coming-soon">即将上线</span>
            </button>
          ))}
        </div>

        {/* 底部：连接状态 + 设置 */}
        <div className="nav-rail__footer">
          <div className="nav-rail__connection-dots">
            <span
              className={`nav-rail__dot${readyProviderCount > 0 ? " is-on" : ""}`}
              title={`AI 连接${readyProviderCount > 0 ? "已就绪" : "未配置"}`}
            />
            <span
              className={`nav-rail__dot${readyImageProviderCount > 0 ? " is-on" : ""}`}
              title={`出图服务${readyImageProviderCount > 0 ? "已就绪" : "未配置"}`}
            />
            <span className="nav-rail__dot-label">
              {readyProviderCount > 0 || readyImageProviderCount > 0 ? "已连接" : "未连接"}
            </span>
          </div>
          <button
            className={`nav-rail__settings-btn${activeModule === "settings" ? " is-active" : ""}`}
            onClick={() => setActiveModule("settings")}
            title="设置"
          >
            <span className="nav-rail__settings-icon">⚙</span>
            <span className="nav-rail__settings-label">设置</span>
          </button>
        </div>
      </nav>

      {/* ── 主内容区 ── */}
      <main className="main-stage">
        {/* 全局提示 */}
        {toast && <div className="toast-message">{toast}</div>}
        {busyLabel && <div className="busy-banner">{busyLabel}</div>}
        {error && (
          <div className="error-banner">
            <span>{error}</span>
            <button className="error-dismiss" onClick={() => setError("")}>✕</button>
          </div>
        )}

        {/* ── 页面内容 ── */}
        <div className="main-stage__content" key={activeModule}>

          {/* 内容做图（P4-2，做实） */}
          {activeModule === "content-creation" && (
            <ContentCreationModule
              bootstrap={bootstrap}
              selectedProjectId={selectedProjectId}
              visualKind={visualKind}
              visualProviderId={visualProviderId}
              visualImagePath={visualImagePath}
              visualImagePaths={visualImagePaths}
              visualPreviewPath={visualPreviewPath}
              visualPromptPreview={visualPromptPreview}
              articleContext={normalizedPreview}
              catalogDimensions={catalogDimensions}
              catalogAspectRatios={catalogAspectRatios}
              onSelectProject={setSelectedProjectId}
              onVisualKindChange={setVisualKind}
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
              onShowToast={showToast}
              onError={(msg) => setError(humanizeErrorMessage(msg))}
              onBusyChange={setBusyLabel}
              onCompressImage={() => void handleCompressImage()}
            />
          )}

          {/* 历史记录（P4-6 第二单，做实） */}
          {activeModule === "history" && (
            <HistoryModule
              bootstrap={bootstrap}
              selectedProjectId={selectedProjectId}
              onShowToast={showToast}
              onError={(msg) => setError(humanizeErrorMessage(msg))}
            />
          )}

          {/* AI 出图（占位） */}
          {activeModule === "ai-image" && (
            <PlaceholderModule
              icon="🤖"
              title="AI 出图"
              description="即将上线 — 通过中转站接入各类 AI 出图服务，一键生成创意图片"
            />
          )}

          {/* 文字工具（P4-3，做实） */}
          {activeModule === "text-tools" && (
            <TextToolsModule
              bootstrap={bootstrap}
              selectedProjectId={selectedProjectId}
              activeKind={textToolKind}
              onShowToast={showToast}
              onError={(msg) => setError(humanizeErrorMessage(msg))}
              onBusyChange={setBusyLabel}
            />
          )}

          {/* 发布（占位） */}
          {activeModule === "publish-tools" && (
            <PlaceholderModule
              icon="📢"
              title="发布"
              description="即将上线 — 一键发布到小红书、公众号、微博、X 等平台"
            />
          )}

          {/* 设置 */}
          {activeModule === "settings" && (
            <SettingsModule
              bootstrap={bootstrap}
              selectedProjectId={selectedProjectId}
              newProjectName={newProjectName}
              onSelectProject={setSelectedProjectId}
              onNewProjectNameChange={setNewProjectName}
              onCreateProject={() => void handleCreateProject()}
              onRemoveProject={(projectId) => void handleRemoveProject(projectId)}
              onDeleteProject={(projectId) => void handleDeleteProject(projectId)}
              onManageProject={(projectId) => void handleRevealProject(projectId)}
              settingsDraft={settingsDraft}
              activeSection={activeSettingsSection}
              selectedImageProvider={
                settingsDraft.imageProviders.find((p) => p.id === visualProviderId) ??
                settingsDraft.imageProviders[0] ??
                null
              }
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
    </div>
  );
}
