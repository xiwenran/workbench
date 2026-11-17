import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { RongjingWorker, confinedFile, imageDimensions, type RongjingWorkerOptions } from "./rongjing-worker.js";
import { RongjingWorkspace } from './rongjing-workspace.js';
import { loadPreparation, saveLocalDraft, readLocalDraft, listLocalDrafts, type DraftInput } from "./zhifa-preparation.js";
import { previewLocalPlan, saveLocalPlan, readLocalPlan, listLocalPlans, type PlanInput } from "./zhifa-planning.js";
import type { TaskDefinition } from "./types.js";
import fs from "node:fs/promises";
import path from "node:path";
import type { VisualEditMetadata } from "./artifact-store.js";

import { htmlToMarkdown, normalizeMarkdown } from "./content-workflows.js";
import { renderSafeHtml, assertYoutubeUrl, assertWebUrl, fetchWebpageText, MAX_WEBPAGE_BYTES } from "./tuyan-text-workflows.js";
import { inspectEnvironment } from "./environment.js";
import { ExtensionRegistry } from "./extension-registry.js";
import { createImageProvider } from "./image-provider-factory.js";
import { createChatProvider } from "./provider-factory.js";
import { CodexNativeWorkflow } from "./codex-native-workflow.js";
import { ProjectStore } from "./project-store.js";
import { BusinessWorkspaceStore, type BusinessWorkspaces } from "./business-workspaces.js";
import { shellQuote } from "./skill-cli-runner.js";
import { listVisualCatalogs as listVisualCatalogDescriptors } from "./skill-catalog-registry.js";
import { SettingsStore } from "./settings-store.js";
import { createShellExecutor, executeShellCommand } from "./system-shell.js";
import { TaskEngine } from "./task-engine.js";
import { TranslationWorkflow } from "./translation-workflow.js";
import type {
  AppSettings,
  ChatProvider,
  EnvironmentSnapshot,
  ExtensionManifest,
  ImageProvider,
  ProjectGroup,
  ProjectRecord,
  ProviderConfig,
  TaskRecord
} from "./types.js";
import { buildVisualPrompt, splitContentPanels } from "./visual-workflow.js";
import { runCatalogVisual } from "./visual-skill-runner.js";
import { mergeSlideImagesToPptx } from "./slide-deck-runner.js";
import {
  listProjectArtifacts as listProjectArtifactEntries,
  listProjectTextToolArtifacts,
  trashArtifactFiles,
  type ProjectArtifactEntry,
  type TextToolArtifactItem
} from "./artifact-store.js";

interface WorkbenchServiceOptions {
  zhifaPreparationModulePath?: string;
  rongjing?: RongjingWorkerOptions;
  nativeWorkflow?: CodexNativeWorkflow;
  appDataDir: string;
  projectsRoot: string;
  workspaceRoot?: string;
  fetchUrl?: (url: string) => Promise<string>;
  chatProviders?: Record<string, ChatProvider>;
  imageProviders?: Record<string, ImageProvider>;
  shellExec?: typeof executeShellCommand;
  /** 解密 apiKey —— main process 传入 safeStorage 解密回调，测试环境可省略 */
  decryptApiKey?: (encrypted: string) => string;
  environmentCandidates?: {
    bun?: string[];
    node?: string[];
    chrome?: string[];
  };
}

interface CreateProjectInput {
  name: string;
  primaryLanguage: string;
}

type SourceInput =
  | {
      projectId: string;
      type: "text" | "markdown";
      content: string;
    }
  | {
      projectId: string;
      type: "url" | "youtube" | "x";
      url: string;
    };

interface ExportHtmlInput {
  projectId: string;
  language?: string;
}

interface TranslateProjectInput {
  projectId: string;
  providerId: string;
  targetLanguage: string;
  mode: "quick" | "standard" | "refined";
  extraRequirements?: string;
}

interface GenerateVisualInput {
  projectId: string;
  kind: "cover" | "infographic" | "xhs" | "illustrator" | "comic";
  providerId?: string;
  options?: {
    mood?: string;
    style?: string;
    cardCount?: number;
  };
}

interface GenerateTestImageInput {
  providerId: string;
  prompt: string;
}

interface GenerateAiImageInput {
  projectId: string;
  prompt: string;
  providerId?: string;
  count: number;
  aspectRatio: "1:1" | "3:2" | "2:3";
}

interface GenerateSlideDeckInput {
  projectId: string;
  providerId?: string;
  style: string;
  slides: number;
  articleContext?: string;
}

async function writeVisualEditMetadata(projectPath: string, metadata: VisualEditMetadata) {
  const firstPath = metadata.imagePaths[0] ?? metadata.pptxPath;
  const timestamp = firstPath && path.basename(firstPath).match(/-(\d{10,})-\d+\.[^.]+$/)?.[1];
  if (!timestamp) throw new Error("无法关联生成记录与编辑参数");
  const editPath = path.join(projectPath, "visuals", `edit-${metadata.skillName}-${timestamp}.json`);
  await fs.writeFile(editPath, JSON.stringify(metadata), "utf8");
  return editPath;
}

interface RunDemoFlowInput {
  imageProviderId?: string;
}

interface RegisterExtensionInput {
  url: string;
  loader: () => Promise<ExtensionManifest>;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "") || "project";
}

function parseFrontmatter(markdown: string) {
  const match = markdown.match(/^---\n([\s\S]*?)\n---\n?/);
  const body = match ? markdown.slice(match[0].length).trim() : markdown.trim();
  const fields = new Map<string, string>();

  if (match) {
    for (const line of match[1].split("\n")) {
      const [key, ...rest] = line.split(":");
      if (!key || rest.length === 0) {
        continue;
      }

      fields.set(key.trim(), rest.join(":").trim());
    }
  }

  return {
    title: fields.get("title") ?? "Untitled",
    summary: fields.get("summary") ?? "",
    body
  };
}

function buildPreviewSvg(title: string, summary: string, kind: GenerateVisualInput["kind"]) {
  const accent = kind === "cover" ? "#d97706" : kind === "infographic" ? "#0f766e" : "#be123c";
  const subtitle = summary.slice(0, 120) || "Content Workbench preview";

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900" viewBox="0 0 1600 900">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#f4efe4"/>
      <stop offset="100%" stop-color="#efe5d0"/>
    </linearGradient>
  </defs>
  <rect width="1600" height="900" fill="url(#bg)"/>
  <circle cx="1320" cy="140" r="180" fill="${accent}" fill-opacity="0.18"/>
  <rect x="88" y="84" width="1424" height="732" rx="44" fill="#fffdfa" stroke="#1f2937" stroke-opacity="0.14"/>
  <text x="132" y="180" font-family="Avenir Next, Helvetica Neue, sans-serif" font-size="28" letter-spacing="4" fill="${accent}">
    CONTENT WORKBENCH / ${kind.toUpperCase()}
  </text>
  <text x="132" y="310" font-family="Iowan Old Style, Georgia, serif" font-size="82" fill="#111827">
    ${escapeXml(title)}
  </text>
  <text x="132" y="420" font-family="Avenir Next, Helvetica Neue, sans-serif" font-size="36" fill="#374151">
    ${escapeXml(subtitle)}
  </text>
  <rect x="132" y="492" width="320" height="8" rx="4" fill="${accent}"/>
</svg>`;
}

function escapeXml(input: string) {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function buildDemoMarkdown() {
  return `# 内容工作台演示项目

这一篇内容用来验证软件是否已经可以正常产出结果。

## 这次要测试什么

- 把一篇内容整理成多种产物
- 生成适合封面图的视觉提示
- 导出一份可以预览的 HTML

## 推荐测试顺序

先导入这篇演示内容，再去视觉生成里做一张封面图，最后去导出产物里预览 HTML。
`;
}

function resolveImageProviderId(settings: AppSettings, requestedId?: string): string | undefined {
  if (requestedId) return requestedId;
  if (settings.defaultImageProviderId) {
    if (!settings.imageProviders.some((provider) => provider.id === settings.defaultImageProviderId)) {
      throw new Error(`默认出图连接已不存在：${settings.defaultImageProviderId}，请在设置中重新选择。`);
    }
    return settings.defaultImageProviderId;
  }
  return settings.imageProviders[0]?.id;
}

/** 在项目内创建输出目录；解析链接后仍须恰好位于项目内对应位置，防止经由项目内链接写到项目外。 */
async function projectOutputDir(projectPath: string, ...segments: string[]): Promise<string> {
  const directory = path.join(projectPath, ...segments);
  await fs.mkdir(directory, { recursive: true });
  const [root, real] = await Promise.all([fs.realpath(projectPath), fs.realpath(directory)]);
  if (path.relative(root, real) !== path.join(...segments)) throw new Error("输出目录指向项目外或包含链接，已停止写入");
  return directory;
}

export class ProjectFileAccessError extends Error {}

export class WorkbenchService {
  #zhifaPreparationModulePath?: string;
  #rongjing?: RongjingWorker;
  readonly rongjingWorkspace: RongjingWorkspace;
  #projectStore: ProjectStore;
  #businessWorkspaceStore: BusinessWorkspaceStore;
  #appDataDir: string;
  #defaultProjectsRoot: string;
  #projectStoreRoot: string;
  #workspaceRoot: string;
  #settingsStore: SettingsStore;
  #taskEngine: TaskEngine;
  #extensionRegistry: ExtensionRegistry;
  #fetchUrl?: (url: string) => Promise<string>;
  #chatProviders: Record<string, ChatProvider>;
  #imageProviders: Record<string, ImageProvider>;
  #shellExec: typeof executeShellCommand;
  #disposeShell?: () => Promise<void>;
  #providers = new Set<ChatProvider | ImageProvider>();
  #stopping?: Promise<void>;
  #nativeWorkflow?: CodexNativeWorkflow;
  #nativeScopeStorage = new AsyncLocalStorage<{ taskId?: string }>();
  #decryptApiKey?: (encrypted: string) => string;
  #environmentCandidates?: WorkbenchServiceOptions["environmentCandidates"];

  constructor(options: WorkbenchServiceOptions) {
    this.#zhifaPreparationModulePath = options.zhifaPreparationModulePath;
    this.#rongjing = options.rongjing ? new RongjingWorker(options.rongjing) : undefined;
    this.rongjingWorkspace = new RongjingWorkspace(this.#rongjing, async id => (await this.getProject(id)).path, async (id, source) => {
      if (!('artifactId' in source)) throw new Error('请选择当前项目中的图片成品');
      const project = await this.getProject(id);
      const artifact = (await this.listProjectArtifacts(id)).find(item => item.id === source.artifactId);
      const images = artifact?.kind === 'visual' ? artifact.imagePaths : artifact?.isImage ? [artifact.path] : [];
      if (!Number.isInteger(source.imageIndex) || source.imageIndex < 0 || !images[source.imageIndex]) throw new Error('请选择当前项目中的图片成品');
      return confinedFile(project.path, images[source.imageIndex]!);
    });
    this.#nativeWorkflow = options.nativeWorkflow;
    if (this.#nativeWorkflow) this.rongjingWorkspace.setImageGenerator(async (projectId, input, signal) => {
      const { rongjingBackgroundPrompt } = await import('./rongjing-background-prompt.js');
      return this.#nativeWorkflow!.image(rongjingBackgroundPrompt(input), { ...this.#nativeScope(projectId), signal });
    });
    this.#appDataDir = options.appDataDir;
    this.#defaultProjectsRoot = options.projectsRoot;
    this.#projectStoreRoot = options.projectsRoot;
    this.#workspaceRoot = options.workspaceRoot ?? process.cwd();
    this.#projectStore = new ProjectStore({
      appDataDir: this.#appDataDir,
      projectsRoot: this.#projectStoreRoot
    });
    this.#businessWorkspaceStore = new BusinessWorkspaceStore({ appDataDir: options.appDataDir, projectsRoot: options.projectsRoot, listProjects: () => this.#projectStore.listProjects() });
    this.#settingsStore = new SettingsStore({
      appDataDir: options.appDataDir
    });
    this.#taskEngine = new TaskEngine();
    this.#extensionRegistry = new ExtensionRegistry();
    this.#fetchUrl = options.fetchUrl;
    this.#chatProviders = options.nativeWorkflow ? {} : options.chatProviders ?? {};
    this.#imageProviders = options.nativeWorkflow ? {} : options.imageProviders ?? {};
    for (const provider of [...Object.values(this.#chatProviders), ...Object.values(this.#imageProviders)]) {
      if (provider.dispose) this.#providers.add(provider);
    }
    const executor = options.shellExec ? undefined : createShellExecutor();
    this.#shellExec = options.shellExec ?? executor!.execute;
    this.#disposeShell = executor?.dispose;
    this.#decryptApiKey = options.decryptApiKey;
    this.#environmentCandidates = options.environmentCandidates;
  }

  dispose(): Promise<void> {
    if (this.#stopping) return this.#stopping;
    this.#taskEngine.stopAccepting();
    return this.#stopping = (async () => {
      await Promise.all([this.rongjingWorkspace.stop(), this.#nativeWorkflow?.dispose(), this.#disposeShell?.(), ...[...this.#providers].map((provider) => provider.dispose?.())]);
      await this.#taskEngine.drain();
      this.#providers.clear();
      this.#projectStore.dispose();
    })();
  }

  #createChatProvider(config: Parameters<typeof createChatProvider>[0], projectId?: string): ChatProvider {
    if (this.#stopping) throw new Error("工作台正在关闭");
    const provider = createChatProvider(config, fetch, this.#nativeWorkflow, () => this.#nativeScope(projectId));
    if (provider.dispose) this.#providers.add(provider);
    return provider;
  }

  #createImageProvider(config: Parameters<typeof createImageProvider>[0], projectId?: string): ImageProvider {
    if (this.#stopping) throw new Error("工作台正在关闭");
    const provider = createImageProvider(config, fetch, this.#nativeWorkflow, () => this.#nativeScope(projectId));
    if (provider.dispose) this.#providers.add(provider);
    return provider;
  }

  #enqueueTask(definition: TaskDefinition): Promise<TaskRecord> {
    return this.#taskEngine.enqueue({ ...definition, run: () => {
      const taskId = this.#taskEngine.getTasks().find((task) => task.status === "running")?.id;
      return this.#nativeScopeStorage.run({ taskId }, () => definition.run());
    } });
  }

  #nativeScope(projectId?: string) {
    const taskId = this.#nativeScopeStorage.getStore()?.taskId;
    return { ...(taskId ? { taskId } : {}), ...(projectId ? { projectId } : {}) };
  }

  /** 解密单个 apiKey —— 若未配置 decryptApiKey 则直接返回原值（兼容测试环境）*/
  #resolveKey(value: string | undefined): string | undefined {
    if (this.#nativeWorkflow) return undefined;
    if (!value || !this.#decryptApiKey) return value;
    return this.#decryptApiKey(value);
  }

  async createProject(input: CreateProjectInput): Promise<ProjectRecord> {
    const store = await this.#resolveProjectStore();
    return store.createProject(input);
  }

  async createProjectGroup(name: string): Promise<ProjectGroup> {
    const store = await this.#resolveProjectStore();
    return store.createProjectGroup(name);
  }

  async renameProjectGroup(id: string, name: string): Promise<void> {
    const store = await this.#resolveProjectStore();
    return store.renameProjectGroup(id, name);
  }

  async deleteProjectGroup(id: string): Promise<void> {
    const store = await this.#resolveProjectStore();
    return store.deleteProjectGroup(id);
  }

  async moveProjectToGroup(projectId: string, groupId: string | null): Promise<void> {
    const store = await this.#resolveProjectStore();
    return store.moveProjectToGroup(projectId, groupId);
  }

  async listProjectGroups(): Promise<ProjectGroup[]> {
    const store = await this.#resolveProjectStore();
    return store.listProjectGroups();
  }

  async listProjects(query?: { query?: string; status?: ProjectRecord["status"] }) {
    return this.#projectStore.listProjects(query);
  }

  async getProject(projectId: string): Promise<ProjectRecord> {
    const project = await this.#businessWorkspaceStore.findBoundProject(projectId);
    if (project) return project;
    return this.#projectStore.getProject(projectId);
  }

  getBusinessWorkspaces(): Promise<BusinessWorkspaces> {
    return this.#businessWorkspaceStore.getBusinessWorkspaces();
  }

  async findConversationProject(cwd: string): Promise<ProjectRecord | undefined> {
    const canonical = await fs.realpath(cwd);
    const projects = [...Object.values(await this.getBusinessWorkspaces()), ...await this.listProjects()];
    for (const project of projects) {
      if (project.status === "missing") continue;
      try { if (await fs.realpath(project.path) === canonical) return project; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return undefined;
  }

  async refreshProject(projectId: string): Promise<ProjectRecord> {
    return this.#projectStore.refreshProject(projectId);
  }

  async removeProject(projectId: string): Promise<ProjectRecord> {
    const store = await this.#resolveProjectStore();
    return store.removeProject(projectId);
  }

  /** 真删除：项目从索引移除，且项目文件夹移入废纸篓（可恢复） */
  async deleteProject(projectId: string): Promise<ProjectRecord> {
    const store = await this.#resolveProjectStore();
    return store.deleteProject(projectId);
  }

  async loadSettings(): Promise<AppSettings> {
    const settings = await this.#settingsStore.load();
    if (!this.#nativeWorkflow) return settings;
    return { ...settings,
      providers: [{ id: "provider-codex", kind: "codex-cli", label: "内置 Codex" }],
      imageProviders: [{ id: "image-provider-codex", kind: "codex-cli", label: "内置 Codex 出图" }],
      defaultImageProviderId: "image-provider-codex"
    };
  }

  async setSidebarVisibility(module: import("./sidebar-navigation.js").SidebarModule, visible: boolean) {
    const result = await this.#settingsStore.update(prior => {
      const hidden = new Set(prior.hiddenSidebarModules);
      if (visible) hidden.delete(module);
      else hidden.add(module);
      return { ...prior, hiddenSidebarModules: [...hidden] };
    });
    return { hiddenSidebarModules: result.hiddenSidebarModules ?? [] };
  }

  async saveSettings(input: AppSettings): Promise<AppSettings> {
    // Dedicated settings routes own these fields, including when another form saves an older snapshot.
    const saved = await this.#settingsStore.update(prior => {
    let persist = { ...input, integrations: prior.integrations, hiddenSidebarModules: prior.hiddenSidebarModules };
    if (this.#nativeWorkflow) {
      if ([...input.providers, ...input.imageProviders].some((entry) => entry.apiKey || entry.endpoint)) {
        throw new Error("内置 Codex 设置不接受 API 密钥或服务地址");
      }
      persist = { ...persist, providers: prior.providers, imageProviders: prior.imageProviders,
        defaultImageProviderId: prior.defaultImageProviderId };
    }
    return persist;
    });
    await this.#resolveProjectStore(saved.projectRoot);
    return this.#nativeWorkflow ? this.loadSettings() : saved;
  }

  async inspectEnvironment(): Promise<EnvironmentSnapshot> {
    const settings = await this.loadSettings();
    const providers: ProviderConfig[] = settings.providers.map((provider) => ({
      id: provider.id,
      kind: provider.kind,
      hasCredential: Boolean(provider.apiKey)
    }));
    const imageProviders = settings.imageProviders.map((provider) => ({
      id: provider.id,
      kind: provider.kind,
      hasCredential: Boolean(provider.apiKey)
    }));

    return inspectEnvironment({
      candidates: this.#environmentCandidates,
      providers,
      imageProviders
    });
  }

  async ingestSource(input: SourceInput): Promise<{
    sourcePath: string;
    normalizedPath: string;
    sourceMarkdown: string;
  }> {
    const project = await this.getProject(input.projectId);
    let sourceMarkdown = "";

    if (input.type === "youtube") {
      assertYoutubeUrl(input.url);
      const { extractYoutubeTranscript } = await import("./youtube-transcript.js");
      const result = await extractYoutubeTranscript(input.url, (u) => this.#loadUrl(u));
      const titleLine = result.title ? `# ${result.title}\n\n` : "";
      sourceMarkdown = `${titleLine}${result.text}`;
      await fs.writeFile(
        path.join(project.path, "sources", "source.url"),
        `${input.url}\n`,
        "utf8"
      );
    } else if (input.type === "x") {
      const { extractXPost } = await import("./x-import.js");
      const result = await extractXPost(input.url, (u) => this.#loadUrl(u));
      const authorLine = result.author ? `> 来自 @${result.author}\n\n` : "";
      sourceMarkdown = `${authorLine}${result.text}`;
      await fs.writeFile(
        path.join(project.path, "sources", "source.url"),
        `${input.url}\n`,
        "utf8"
      );
    } else if (input.type === "url") {
      const html = await this.#loadUrl(input.url);
      sourceMarkdown = htmlToMarkdown(html);
      await fs.writeFile(path.join(project.path, "sources", "source.url"), `${input.url}\n`, "utf8");
    } else if (input.type === "text" || input.type === "markdown") {
      sourceMarkdown = input.content.trim();
    }

    const sourcePath = path.join(project.path, "sources", "source.md");
    const normalizedPath = path.join(project.path, "content", "normalized.md");
    const normalized = normalizeMarkdown({
      content: sourceMarkdown,
      fallbackSlug: slugify(project.name)
    });

    await fs.writeFile(sourcePath, `${sourceMarkdown.trim()}\n`, "utf8");
    await fs.writeFile(normalizedPath, normalized, "utf8");

    return {
      sourcePath,
      normalizedPath,
      sourceMarkdown
    };
  }

  async seedDemoProject(projectId: string): Promise<{
    sourcePath: string;
    normalizedPath: string;
    sourceMarkdown: string;
  }> {
    return this.ingestSource({
      projectId,
      type: "markdown",
      content: buildDemoMarkdown()
    });
  }

  async runDemoFlow(input: RunDemoFlowInput = {}): Promise<{
    project: ProjectRecord;
    normalizedPath: string;
    promptPath: string;
    previewPath: string;
    imagePath: string;
    htmlPath: string;
  }> {
    const project = await this.createProject({
      name: "内容工作台演示项目",
      primaryLanguage: "zh-CN"
    });
    const seeded = await this.seedDemoProject(project.id);
    const visual = await this.generateVisual({
      projectId: project.id,
      kind: "cover",
      providerId: input.imageProviderId,
      options: {
        mood: "warm",
        style: "editorial"
      }
    });
    const html = await this.exportHtml({
      projectId: project.id
    });

    return {
      project,
      normalizedPath: seeded.normalizedPath,
      promptPath: visual.promptPath,
      previewPath: visual.previewPath,
      imagePath: visual.imagePath,
      htmlPath: html.outputPath
    };
  }

  async exportHtml(input: ExportHtmlInput): Promise<{ outputPath: string; task: TaskRecord }> {
    const project = await this.getProject(input.projectId);
    const markdownPath = input.language
      ? path.join(project.path, "translations", input.language, "translation.md")
      : path.join(project.path, "content", "normalized.md");
    const outputPath = path.join(project.path, "exports", "article.html");

    const task = await this.#enqueueTask({
      type: "export",
      title: `Export HTML for ${project.name}`,
      run: async () => {
        await projectOutputDir(project.path, "exports");

        const markdown = await fs.readFile(markdownPath, "utf8");
        const html = renderSafeHtml(markdown);
        await fs.writeFile(outputPath, html, "utf8");
        return {
          summary: "HTML export ready",
          artifacts: [{ label: "HTML export", path: outputPath }]
        };
      }
    });

    if (task.status !== "completed" || !task.artifacts[0]) throw new Error(task.error ?? "导出失败");
    return {
      outputPath: task.artifacts[0].path,
      task
    };
  }

  async exportPptx(input: { projectId: string; language?: string }): Promise<{
    outputPath: string;
    task: TaskRecord;
  }> {
    const project = await this.getProject(input.projectId);
    const markdownPath = input.language
      ? path.join(project.path, "translations", input.language, "translation.md")
      : path.join(project.path, "content", "normalized.md");

    const task = await this.#enqueueTask({
      type: "export",
      title: `Export PPTX for ${project.name}`,
      run: async () => {
        const { exportPptx } = await import("./pptx-export.js");
        const markdown = await fs.readFile(markdownPath, "utf8");
        const outputPath = path.join(project.path, "exports", "slides.pptx");
        await projectOutputDir(project.path, "exports");
        await exportPptx({
          title: project.name,
          content: markdown,
          outputPath
        });
        return {
          summary: "PPTX export ready",
          artifacts: [{ label: "PPTX export", path: outputPath }]
        };
      }
    });

    if (task.status !== "completed" || !task.artifacts[0]) throw new Error(task.error ?? "导出失败");
    return {
      outputPath: task.artifacts[0].path,
      task
    };
  }

  async translateProject(input: TranslateProjectInput): Promise<{
    outputPath: string;
    chunks: string[];
    task: TaskRecord;
  }> {
    const project = await this.getProject(input.projectId);
    const settings = await this.loadSettings();
    const provider =
      this.#chatProviders[input.providerId] ??
      (() => {
        const config = settings.providers.find((item) => item.id === input.providerId);
        return config
          ? this.#createChatProvider({ ...config, apiKey: this.#resolveKey(config.apiKey) }, input.projectId)
          : undefined;
      })();

    if (!provider) {
      throw new Error(`Unknown provider: ${input.providerId}`);
    }

    const sourceContent = await fs.readFile(
      path.join(project.path, "content", "normalized.md"),
      "utf8"
    );
    const workflow = new TranslationWorkflow({ provider });
    let runResult: Awaited<ReturnType<TranslationWorkflow["run"]>> | undefined;

    const task = await this.#enqueueTask({
      type: "transform",
      title: `Translate ${project.name} to ${input.targetLanguage}`,
      run: async () => {
        runResult = await workflow.run({
          projectPath: project.path,
          sourceContent,
          sourceLanguage: project.primaryLanguage,
          targetLanguage: input.targetLanguage,
          mode: input.mode,
          extraRequirements: input.extraRequirements
        });

        return {
          summary: `Translation ready: ${input.targetLanguage}`,
          artifacts: [{ label: "Translation", path: runResult.outputPath }]
        };
      }
    });

    if (!runResult) {
      throw new Error(task.error ?? "翻译任务失败");
    }

    return {
      outputPath: runResult.outputPath,
      chunks: runResult.chunks,
      task
    };
  }

  async generateVisual(input: GenerateVisualInput): Promise<{
    promptPath: string;
    previewPath: string;
    imagePath: string;
    imagePaths: string[];
    task: TaskRecord;
  }> {
    const project = await this.getProject(input.projectId);
    const settings = await this.loadSettings();
    const markdown = await fs.readFile(
      path.join(project.path, "content", "normalized.md"),
      "utf8"
    );
    const frontmatter = parseFrontmatter(markdown);
    let promptPath = "";
    let previewPath = "";
    let imagePath = "";
    const imagePaths: string[] = [];
    let prompt = "";
    const isMultiImage = input.kind === "illustrator" || input.kind === "comic";
    const resolvedProviderId = resolveImageProviderId(settings, input.providerId);
    const resolvedImageProviderConfig = settings.imageProviders.find(
      (item) => item.id === resolvedProviderId
    );
    const imageProvider =
      (resolvedProviderId ? this.#imageProviders[resolvedProviderId] : undefined) ??
      (() => {
        return resolvedImageProviderConfig
          ? this.#createImageProvider({
              ...resolvedImageProviderConfig,
              apiKey: this.#resolveKey(resolvedImageProviderConfig.apiKey)
            }, input.projectId)
          : undefined;
      })();

    if (!imageProvider || !resolvedProviderId) {
      throw new Error("Unknown image provider");
    }

    const task = await this.#enqueueTask({
      type: "generate",
      title: `Generate ${input.kind} visual for ${project.name}`,
      run: async () => {
        const outputDir = await projectOutputDir(project.path, "visual", input.kind);
        previewPath = path.join(outputDir, "preview.svg");
        await fs.writeFile(
          previewPath,
          buildPreviewSvg(frontmatter.title, frontmatter.summary, input.kind),
          "utf8"
        );

        const generateOne = async (p: string, stem: string): Promise<string> => {
            const generated = await imageProvider!.generate({
              prompt: p,
              size: input.kind === "xhs" ? "1024x1536" : "1536x1024"
            });
            const out = path.join(outputDir, `${stem}.${generated.extension}`);
            await fs.writeFile(out, generated.binary);
            return out;
        };

        if (isMultiImage) {
          const panels = splitContentPanels(markdown, 6);
          const panelCount = panels.length || 1;
          for (let i = 0; i < panelCount; i++) {
            const panelPrompt = buildVisualPrompt({
              kind: input.kind,
              title: frontmatter.title,
              summary: frontmatter.summary,
              body: frontmatter.body,
              panelIndex: i,
              panelContent: panels[i] ?? frontmatter.body,
              panelCount,
              options: input.options
            });
            const stem = `generated-${i + 1}`;
            await fs.writeFile(path.join(outputDir, `${stem}-prompt.txt`), panelPrompt, "utf8");
            const out = await generateOne(panelPrompt, stem);
            imagePaths.push(out);
          }
          prompt = `${panelCount} panels generated`;
          promptPath = path.join(outputDir, "generated-1-prompt.txt");
          imagePath = imagePaths[0] ?? "";
        } else {
          prompt = buildVisualPrompt({
            kind: input.kind,
            title: frontmatter.title,
            summary: frontmatter.summary,
            body: frontmatter.body,
            options: input.options
          });
          promptPath = path.join(outputDir, "prompt.txt");
          await fs.writeFile(promptPath, prompt, "utf8");
          imagePath = await generateOne(prompt, "generated");
          imagePaths.push(imagePath);
        }

        return {
          summary: `${input.kind} visual artifacts ready`,
          artifacts: [
            { label: "Prompt", path: promptPath },
            { label: "Preview", path: previewPath },
            { label: "Image", path: imagePath }
          ]
        };
      }
    });

    if (task.status !== "completed") throw new Error(task.error ?? "图片生成失败");
    return {
      promptPath,
      previewPath,
      imagePath,
      imagePaths,
      task
    };
  }

  async generateTestImage(input: GenerateTestImageInput): Promise<{
    outputPath: string;
    providerId: string;
    prompt: string;
  }> {
    const settings = await this.loadSettings();
    const resolvedImageProviderConfig = settings.imageProviders.find(
      (item) => item.id === input.providerId
    );
    const imageProvider =
      this.#imageProviders[input.providerId] ??
      (resolvedImageProviderConfig
        ? this.#createImageProvider({
            ...resolvedImageProviderConfig,
            apiKey: this.#resolveKey(resolvedImageProviderConfig.apiKey)
          })
        : undefined);

    if (!imageProvider) {
      throw new Error(`Unknown image provider: ${input.providerId}`);
    }

    const outputDir = path.join(this.#appDataDir, "smoke-tests", input.providerId);
    await fs.mkdir(outputDir, { recursive: true });
    const promptPath = path.join(outputDir, "prompt.txt");
    await fs.writeFile(promptPath, `${input.prompt.trim()}\n`, "utf8");

    const generated = await imageProvider!.generate({
      prompt: input.prompt,
      size: resolvedImageProviderConfig?.size ?? "1536x1024"
    });
    const outputPath = path.join(outputDir, `generated.${generated.extension}`);
    await fs.writeFile(outputPath, generated.binary);
    return {
      outputPath,
      providerId: input.providerId,
      prompt: input.prompt
    };
  }

  /**
   * AI 出图：只使用用户填写的 prompt，不读取项目文章；项目仅提供产物归属目录。
   * 产物遵循 visuals/ 的既有命名契约，以便历史记录自动扫描并分组。
   */
  async generateAiImages(input: GenerateAiImageInput): Promise<{
    imagePaths: string[];
    promptPaths: string[];
    providerId: string;
  }> {
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new Error("请输入图片描述");
    }
    if (!Number.isInteger(input.count) || input.count < 1 || input.count > 4) {
      throw new Error("生成数量必须为 1 到 4");
    }

    const project = await this.getProject(input.projectId);
    const settings = await this.loadSettings();
    const providerId = resolveImageProviderId(settings, input.providerId);
    const providerConfig = settings.imageProviders.find((item) => item.id === providerId);
    const imageProvider =
      (providerId ? this.#imageProviders[providerId] : undefined) ??
      (providerConfig
        ? this.#createImageProvider({
            ...providerConfig,
            apiKey: this.#resolveKey(providerConfig.apiKey)
          }, input.projectId)
        : undefined);

    if (!providerId || !imageProvider) {
      throw new Error("未找到可用的出图服务");
    }

    const sizeByAspectRatio: Record<GenerateAiImageInput["aspectRatio"], string> = {
      "1:1": "1024x1024",
      "3:2": "1536x1024",
      "2:3": "1024x1536"
    };
    const timestamp = Date.now();
    const visualsDir = path.join(project.path, "visuals");
    const imagePaths: string[] = [];
    const promptPaths: string[] = [];
    const task = await this.#enqueueTask({
      type: "generate",
      title: `AI image generation for ${project.name}`,
      run: async () => {
        await projectOutputDir(project.path, "visuals");
        const stagedPaths: string[] = [];
        try {
          for (let index = 1; index <= input.count; index += 1) {
            const generated = await imageProvider.generate({ prompt, size: sizeByAspectRatio[input.aspectRatio] });
            if (!generated.binary?.byteLength) throw new Error("出图服务没有返回有效图片数据");
            const imagePath = path.join(visualsDir, `ai-image-${timestamp}-${index}.${generated.extension}`);
            const promptPath = path.join(visualsDir, `prompt-ai-image-${timestamp}-${index}.md`);
            const stagedImagePath = path.join(visualsDir, `.ai-image-${timestamp}-${index}.${generated.extension}.staging`);
            const stagedPromptPath = path.join(visualsDir, `.prompt-ai-image-${timestamp}-${index}.md.staging`);
            await fs.writeFile(stagedImagePath, generated.binary);
            await fs.writeFile(stagedPromptPath, `${prompt}\n`, "utf8");
            stagedPaths.push(stagedImagePath, stagedPromptPath);
            if ((await fs.stat(stagedImagePath)).size <= 0) throw new Error(`图片文件写入失败：${imagePath}`);
            imagePaths.push(imagePath);
            promptPaths.push(promptPath);
          }
          for (let index = 0; index < imagePaths.length; index += 1) {
            await fs.rename(stagedPaths[index * 2]!, imagePaths[index]!);
            await fs.rename(stagedPaths[index * 2 + 1]!, promptPaths[index]!);
            if ((await fs.stat(imagePaths[index]!)).size <= 0) throw new Error(`图片文件发布失败：${imagePaths[index]}`);
          }
        } catch (cause) {
          await Promise.all(stagedPaths.map(async (stagedPath) => { await fs.unlink(stagedPath).catch(() => undefined); }));
          throw cause;
        }
        return {
          summary: "AI image artifacts ready",
          artifacts: imagePaths.map((item) => ({ label: "Image", path: item }))
        };
      }
    });

    if (task.status !== "completed") {
      throw new Error(task.error ?? "图片生成失败");
    }
    if (imagePaths.length !== input.count) {
      throw new Error("图片生成未产出完整结果");
    }
    return { imagePaths, promptPaths, providerId };
  }

  /**
   * tuyan-slides 接入：读取 normalized.md，逐页调用当前图片服务，最后把已落盘图片
   * 合并为 PPTX。这里不复用旧的 exportPptx 内容排版路径。
   */
  async generateSlideDeck(input: GenerateSlideDeckInput): Promise<{
    imagePaths: string[];
    promptFilePaths: string[];
    pptxPath: string;
    task: TaskRecord;
  }> {
    if (!Number.isInteger(input.slides) || input.slides < 3 || input.slides > 8) {
      throw new Error("幻灯片页数必须为 3 到 8");
    }
    const project = await this.getProject(input.projectId);
    const normalizedPath = path.join(project.path, "content", "normalized.md");
    let markdown: string;
    try {
      markdown = input.articleContext ?? await fs.readFile(normalizedPath, "utf8");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`无法读取项目内容 ${normalizedPath}：${message}`);
    }
    if (!markdown.trim()) throw new Error("项目内容为空，无法生成 PPT 幻灯片");

    const settings = await this.loadSettings();
    const providerId = resolveImageProviderId(settings, input.providerId);
    const providerConfig = settings.imageProviders.find((item) => item.id === providerId);
    const imageProvider =
      (providerId ? this.#imageProviders[providerId] : undefined) ??
      (providerConfig ? this.#createImageProvider({ ...providerConfig, apiKey: this.#resolveKey(providerConfig.apiKey) }, input.projectId) : undefined);
    if (!providerId || !imageProvider) throw new Error("未找到可用的出图服务");

    const frontmatter = parseFrontmatter(markdown);
    const sections = markdown.split(/^##\s+/m).map((part) => part.trim()).filter(Boolean);
    const timestamp = Date.now();
    const visualsDir = path.join(project.path, "visuals");
    const pptxPath = path.join(visualsDir, `tuyan-slides-${timestamp}-1.pptx`);
    const imagePaths: string[] = [];
    const promptFilePaths: string[] = [];

    const task = await this.#enqueueTask({
      type: "generate",
      title: `Generate slide deck for ${project.name}`,
      run: async () => {
        await projectOutputDir(project.path, "visuals");
        const stagedPaths: string[] = [];
        const stagedImagePaths: string[] = [];
        const stagedPromptPaths: string[] = [];
        const stagedPptxPath = path.join(visualsDir, `.staging-tuyan-slides-${timestamp}-1.pptx`);
        try {
        for (let index = 1; index <= input.slides; index += 1) {
          const source = index === 1 ? `${frontmatter.title}\n${frontmatter.summary}` : sections[(index - 2) % Math.max(sections.length, 1)] ?? frontmatter.body;
          const prompt = [
            `为以下内容制作第 ${index}/${input.slides} 页中文 16:9 演示幻灯片图片。`,
            index === 1 ? "这是封面页，突出标题。" : "这是内容页，信息层级清晰，避免过多文字。",
            "所有标题、正文和关键图形必须位于中央 16:9 安全区域；边缘只放可裁切的背景。",
            `视觉风格：${input.style}。`,
            source.slice(0, 1600)
          ].join("\n\n");
          const generated = await imageProvider.generate({ prompt, size: "1536x1024" });
          if (!generated.binary?.byteLength) throw new Error(`第 ${index} 页没有返回有效图片数据`);
          const extension = generated.extension.toLowerCase();
          if (!["png", "jpg", "jpeg"].includes(extension)) {
            throw new Error(`第 ${index} 页出图服务返回 .${extension || "未知"}，PPT 幻灯片只支持 PNG、JPG 或 JPEG 图片。请在设置中选择支持这些格式的出图服务。`);
          }
          const imagePath = path.join(visualsDir, `tuyan-slides-${timestamp}-${index}.${generated.extension}`);
          const promptPath = path.join(visualsDir, `prompt-tuyan-slides-${timestamp}-${index}.md`);
          const stagedImagePath = path.join(visualsDir, `.staging-tuyan-slides-${timestamp}-${index}.${generated.extension}`);
          const stagedPromptPath = path.join(visualsDir, `.staging-prompt-tuyan-slides-${timestamp}-${index}.md`);
          await fs.writeFile(stagedImagePath, generated.binary);
          await fs.writeFile(stagedPromptPath, `${prompt}\n`, "utf8");
          stagedPaths.push(stagedImagePath, stagedPromptPath);
          stagedImagePaths.push(stagedImagePath);
          stagedPromptPaths.push(stagedPromptPath);
          if ((await fs.stat(stagedImagePath)).size <= 0) throw new Error(`第 ${index} 页图片写入失败：${imagePath}`);
          imagePaths.push(imagePath);
          promptFilePaths.push(promptPath);
        }
        await mergeSlideImagesToPptx({ imagePaths: stagedImagePaths, promptPaths: stagedPromptPaths, outputPath: stagedPptxPath });
        stagedPaths.push(stagedPptxPath);
        if ((await fs.stat(stagedPptxPath)).size <= 0) throw new Error("PPTX 文件写入失败");
        for (let index = 0; index < imagePaths.length; index += 1) {
          await fs.rename(stagedImagePaths[index]!, imagePaths[index]!);
          await fs.rename(stagedPromptPaths[index]!, promptFilePaths[index]!);
        }
        await fs.rename(stagedPptxPath, pptxPath);
        if ((await fs.stat(pptxPath)).size <= 0) throw new Error("PPTX 文件发布失败");
        return {
          summary: "PPT 幻灯片已生成",
          artifacts: [
            ...promptFilePaths.map((artifactPath) => ({ label: "Slide prompt", path: artifactPath })),
            ...imagePaths.map((artifactPath) => ({ label: "Slide image", path: artifactPath })),
            { label: "PPTX", path: pptxPath }
          ]
        };
        } catch (cause) {
          await Promise.all(stagedPaths.map(async (stagedPath) => { await fs.unlink(stagedPath).catch(() => undefined); }));
          throw cause;
        }
      }
    });
    if (task.status !== "completed") throw new Error(task.error ?? "PPT 幻灯片生成失败");
    return { imagePaths, promptFilePaths, pptxPath, task };
  }

  async enhanceContent(input: {
    projectId: string;
    providerId?: string;
    mode?: "polish" | "summarize" | "expand";
    quotes?: boolean;
    spacing?: boolean;
    emphasis?: boolean;
  }): Promise<{ outputPath: string; text: string }> {
    const project = await this.getProject(input.projectId);
    const normalizedPath = path.join(project.path, "content", "normalized.md");
    const outputPath = path.join(project.path, "content", "enhanced-format.md");
    const settings = await this.loadSettings();
    const providerId = input.providerId ?? settings.providers[0]?.id;
    if (!providerId) throw new Error("请选择文字处理连接");
    const source = await fs.readFile(normalizedPath, "utf8");
    const provider = this.#resolveChatProvider(providerId, settings, input.projectId);
    const instruction = {
      polish: "润色表达，保留事实、名称、数字、引用和原意。",
      summarize: "整理简洁摘要，保留核心观点和关键事实，不补造信息。",
      expand: "补充解释，保留事实，新增假设与示例明确标出。"
    }[input.mode ?? "polish"];
    const result = await provider.chat({ content: source, targetLanguage: project.primaryLanguage, mode: "standard", extraRequirements: instruction });
    const text = result.text.trim();
    if (!text) throw new Error("文字服务未返回内容");
    await projectOutputDir(project.path, "content");
    await fs.writeFile(outputPath, text + "\n", "utf8");
    return { outputPath, text };
  }

  async compressImage(input: { imagePath: string; maxDimension?: number }): Promise<{
    outputPath: string;
    originalSize: number;
    compressedSize: number;
  }> {
    const maxDim = input.maxDimension ?? 1200;
    if (!Number.isInteger(maxDim) || maxDim < 1 || maxDim > 16384) throw new Error("图片尺寸必须为 1 到 16384 的整数");
    try { await fs.access("/usr/bin/sips"); } catch {
      throw new Error("本机缺少 sips 图片处理工具，当前系统暂不支持本地图片压缩");
    }
    const ext = path.extname(input.imagePath).toLowerCase();
    const stem = path.basename(input.imagePath, ext);
    const dir = path.dirname(input.imagePath);
    const outputPath = path.join(dir, `${stem}-compressed${ext}`);

    // macOS 内置 sips 工具压缩（用 shellQuote 避免路径注入）
    await this.#shellExec({
      cmd: `sips -Z ${maxDim} ${shellQuote(input.imagePath)} --out ${shellQuote(outputPath)}`,
      executable: "/usr/bin/sips", args: ["-Z", String(maxDim), input.imagePath, "--out", outputPath],
    });

    const [origStat, compStat] = await Promise.all([
      fs.stat(input.imagePath),
      fs.stat(outputPath)
    ]);
    if (!origStat.isFile() || !compStat.isFile() || compStat.size === 0) throw new Error("图片压缩未生成有效文件");

    return {
      outputPath,
      originalSize: origStat.size,
      compressedSize: compStat.size
    };
  }

  async registerExtension(input: RegisterExtensionInput): Promise<void> {
    await this.#extensionRegistry.register(input.url, input.loader);
  }

  listExtensions() {
    return this.#extensionRegistry.list();
  }

  listTasks(): TaskRecord[] {
    return this.#taskEngine.getTasks();
  }

  async publishToPlatform(input: {
    projectId: string;
    platform: "x" | "wechat" | "weibo";
    content: string;
    imagePath?: string;
  }): Promise<{ mode: "cli" | "fallback" }> {
    return { mode: "fallback" };
  }

  async getBootstrapState() {
    const [settings, environment, projects, groups, businessState] = await Promise.all([
      this.loadSettings(),
      this.inspectEnvironment(),
      this.listProjects(),
      this.listProjectGroups(),
      this.getBusinessWorkspaces().then(
        businessWorkspaces => ({ businessWorkspaces, businessWorkspaceError: undefined }),
        (error: unknown) => ({ businessWorkspaces: undefined, businessWorkspaceError: error instanceof Error ? error.message : String(error) })
      )
    ]);

    return {
      settings,
      managedCodex: Boolean(this.#nativeWorkflow),
      imageCapability: this.#nativeWorkflow?.imageCapability,
      environment,
      projects,
      groups,
      ...businessState,
      tasks: this.listTasks(),
      extensions: this.listExtensions()
    };
  }

  async #resolveProjectStore(preferredRoot?: string): Promise<ProjectStore> {
    const settings = preferredRoot
      ? { projectRoot: preferredRoot }
      : await this.loadSettings();
    const nextRoot = settings.projectRoot || this.#defaultProjectsRoot;

    if (nextRoot !== this.#projectStoreRoot) {
      const nextStore = new ProjectStore({
        appDataDir: this.#appDataDir,
        projectsRoot: nextRoot
      });
      this.#projectStore.dispose();
      this.#projectStoreRoot = nextRoot;
      this.#projectStore = nextStore;
    }

    return this.#projectStore;
  }

  async #loadUrl(url: string): Promise<string> {
    assertWebUrl(url);
    const text = this.#fetchUrl ? await this.#fetchUrl(url) : await fetchWebpageText(url);
    if (Buffer.byteLength(text, "utf8") > MAX_WEBPAGE_BYTES) throw new Error("网页内容超过 10 MiB 大小限制");
    return text;
  }

  // ── Skill 方法 ────────────────────────────────────────────────
  get #skillsCacheDir(): string {
    return path.join(this.#appDataDir, "skills");
  }

  async syncSkills(): Promise<{ skills: import("./skill-types.js").WorkbenchSkill[]; count: number; failed: { file: string; reason: string }[] }> {
    const { syncSkillsFromGithub } = await import("./github-skill-sync.js");
    const settings = await this.loadSettings();
    if (!settings.skillsRepoUrl?.trim()) {
      throw new Error("请先在设置里填写技能仓库地址（GitHub repo URL）。");
    }
    const { skills, failed } = await syncSkillsFromGithub(settings.skillsRepoUrl, this.#skillsCacheDir);
    return { skills, count: skills.length, failed };
  }

  async listSkills(): Promise<import("./skill-types.js").WorkbenchSkill[]> {
    const { listCachedSkills } = await import("./github-skill-sync.js");
    return listCachedSkills(this.#skillsCacheDir);
  }

  async runSkill(input: {
    skillId: string;
    projectId: string;
    onProgress?: (p: import("./skill-types.js").SkillRunProgress) => void;
  }): Promise<{ steps: number; completed: number }> {
    const { SkillRunner } = await import("./skill-runner.js");
    const skills = await this.listSkills();
    const skill = skills.find((s) => s.id === input.skillId);
    if (!skill) throw new Error(`找不到技能：${input.skillId}`);

    const settings = await this.loadSettings();
    const self = this;

    const adapter: import("./skill-runner.js").SkillServiceAdapter = {
      enhanceContent: (i) => self.enhanceContent(i),
      translateProject: (i) => self.translateProject(i),
      generateVisual: (i) => self.generateVisual(i),
      runCatalogVisualSkill: async (i) => {
        const result = await self.runCatalogVisualSkill(i);
        return {
          imagePaths: result.imagePaths,
          promptFilePaths: result.promptFilePaths
        };
      },
      exportHtml: (i) => self.exportHtml(i),
      exportPptx: (i) => self.exportPptx(i),
      runContentTool: async (i) => {
        const result = await self.runContentTool(i);
        return {
          outputPath: result.outputPath,
          outputPaths: result.outputPaths
        };
      },
      getDefaultProviderId: () => settings.providers[0]?.id,
      getDefaultImageProviderId: () => resolveImageProviderId(settings),
    };

    const runner = new SkillRunner(adapter);
    await runner.run(skill, input.projectId, input.onProgress);
    return { steps: skill.steps.length, completed: skill.steps.length };
  }

  listVisualCatalogs() {
    return listVisualCatalogDescriptors();
  }

  /** 列出某项目下全部生成产物（历史记录页数据源）：内容做图（visuals/）+ 文字工具（text-tools/），按生成时间倒序 */
  async listProjectArtifacts(projectId: string): Promise<ProjectArtifactEntry[]> {
    const project = await this.getProject(projectId);
    return listProjectArtifactEntries(project.path);
  }

  async previewLocalDraft(projectId: string, input: DraftInput) {
    const project = await this.getProject(projectId);
    const artifact = (await this.listProjectArtifacts(projectId)).find((entry) => entry.id === input.artifactId);
    const paths = artifact?.kind === "visual" ? artifact.imagePaths : artifact?.isImage ? [artifact.path] : [];
    const indexes = input.imageIndexes ?? paths.map((_, index) => index);
    if (!Array.isArray(indexes) || !indexes.length || new Set(indexes).size !== indexes.length || indexes.some((index) => !Number.isInteger(index) || index < 0 || !paths[index])) throw new Error("请选择当前项目的图片作品");
    const images = await Promise.all(indexes.map(async (imageIndex) => ({ artifactId: input.artifactId, imageIndex, path: await confinedFile(project.path, paths[imageIndex]!), name: path.basename(paths[imageIndex]!) })));
    const preparation = await loadPreparation(this.#zhifaPreparationModulePath);
    return { images: preparation.orderAttachmentsForDownload(images), title: "", body: "", coverIndex: 0 };
  }

  async previewLocalPlan(projectId: string, input: PlanInput) {
    await this.getProject(projectId);
    return previewLocalPlan(input, (id) => this.readLocalDraft(projectId, id), this.#zhifaPreparationModulePath);
  }

  async saveLocalPlan(projectId: string, input: PlanInput) {
    const project = await this.getProject(projectId);
    const preview = await this.previewLocalPlan(projectId, input);
    return saveLocalPlan(project.path, projectId, preview);
  }

  async readLocalPlan(projectId: string, id: string) {
    const project = await this.getProject(projectId);
    const plan = await readLocalPlan(project.path, projectId, id);
    return { ...plan, ...await this.previewLocalPlan(projectId, { entries: plan.entries }) };
  }

  async listLocalPlans(projectId: string) {
    const project = await this.getProject(projectId);
    const plans = await listLocalPlans(project.path, projectId);
    return Promise.all(plans.map((plan) => this.readLocalPlan(projectId, plan.id)));
  }

  async saveLocalDraft(projectId: string, input: DraftInput) {
    const project = await this.getProject(projectId);
    const preview = await this.previewLocalDraft(projectId, input);
    const images = input.imageIndexes ? input.imageIndexes.map((index) => preview.images.find((image) => image.imageIndex === index)!) : preview.images;
    return saveLocalDraft(project.path, projectId, input, images);
  }

  async listLocalDrafts(projectId: string, artifactId: string) {
    const project = await this.getProject(projectId);
    const drafts = await listLocalDrafts(project.path, projectId, artifactId);
    for (const draft of drafts) await this.readLocalDraft(projectId, draft.id);
    return drafts;
  }

  async readLocalDraft(projectId: string, id: string) {
    const project = await this.getProject(projectId);
    const draft = await readLocalDraft(project.path, projectId, id);
    const preview = await this.previewLocalDraft(projectId, { artifactId: draft.artifactId, imageIndexes: draft.images.map((image) => image.imageIndex) });
    if (draft.images.some((image) => !preview.images.some((current) => current.imageIndex === image.imageIndex && current.path === image.path && current.artifactId === image.artifactId))) throw new Error("草稿图片已不属于原作品");
    return draft;
  }

  async listRongjingTemplates(projectId: string) {
    await this.getProject(projectId);
    return this.rongjingWorkspace.listTemplates();
  }

  async uploadRongjingBackground(projectId: string, data: string) {
    if (!this.#rongjing) throw new Error("当前版本尚未准备图片合成资源");
    const project = await this.getProject(projectId);
    if (typeof data !== "string" || data.length > 28_000_000 || !/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(data)) throw new Error("背景只支持 20 MB 以内的 PNG 或 JPEG 图片");
    const bytes = Buffer.from(data.slice(data.indexOf(",") + 1), "base64");
    const dimensions = imageDimensions(bytes);
    if (bytes.length > 20 * 1024 * 1024 || dimensions.width * dimensions.height > 40_000_000) throw new Error("背景图片过大，请缩小后重试");
    const directory = path.join(project.path, ".rongjing", "backgrounds");
    await fs.mkdir(directory, { recursive: true });
    if (await fs.realpath(directory) !== directory) throw new Error("背景目录包含符号链接");
    const backgroundId = `${randomUUID()}.${dimensions.extension}`;
    await fs.writeFile(path.join(directory, backgroundId), bytes, { flag: "wx" });
    await this.#rongjing.run('inspect-image',['--input',path.join(directory,backgroundId)]);
    return { backgroundId, width: dimensions.width, height: dimensions.height };
  }

  async createRongjingTemplate(projectId: string, input: { backgroundId: string; name: string; points: number[][]; templateType: string }, signal?: AbortSignal) {
    if (!this.#rongjing) throw new Error("当前版本尚未准备图片合成资源");
    const project = await this.getProject(projectId);
    if (!/^[a-f0-9-]+\.(png|jpg)$/.test(input.backgroundId) || typeof input.name !== "string" || !input.name.trim() || input.name.length > 80 || !["screen", "document_paper"].includes(input.templateType)) throw new Error("模板信息不完整");
    const directory = path.join(project.path, ".rongjing", "backgrounds");
    const background = await confinedFile(directory, path.join(directory, input.backgroundId));
    const dimensions = imageDimensions(await fs.readFile(background));
    if (!Array.isArray(input.points) || input.points.length !== 4 || input.points.some((p) => !Array.isArray(p) || p.length !== 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || p[0]! < 0 || p[1]! < 0 || p[0]! >= dimensions.width || p[1]! >= dimensions.height)) throw new Error("请依次标记图片内的四个角");
    return this.#rongjing.run("create-template", ["--bg", background, "--name", input.name.trim(), "--category", "工作台", "--template-type", input.templateType, "--points", JSON.stringify(input.points)], signal);
  }

  async composeRongjingImage(projectId: string, input: { artifactId: string; imageIndex: number; templateKey: string }, signal?: AbortSignal) {
    if (!this.#rongjing) throw new Error("当前版本尚未准备图片合成资源");
    const project = await this.getProject(projectId);
    const artifact = (await this.listProjectArtifacts(projectId)).find((item) => item.id === input.artifactId);
    const images = artifact?.kind === "visual" ? artifact.imagePaths : artifact?.isImage ? [artifact.path] : [];
    if (!Number.isInteger(input.imageIndex) || input.imageIndex < 0 || !images[input.imageIndex]) throw new Error("请选择当前项目中的图片成品");
    const source = await confinedFile(project.path, images[input.imageIndex]!);
    const templates = await this.listRongjingTemplates(projectId);
    if (typeof input.templateKey !== "string" || !templates.templates.some((template: { key: string }) => template.key === input.templateKey)) throw new Error("请选择有效模板");
    const output = path.join(project.path, ".rongjing", "runs", randomUUID());
    await fs.mkdir(output, { recursive: true });
    if (await fs.realpath(output) !== output) throw new Error("合成目录包含符号链接");
    const result = await this.#rongjing.run("process", ["--input", source, "--template-key", input.templateKey, "--output", output, "--format", "PNG", "--fit", "contain"], signal);
    const directory = await projectOutputDir(project.path, "visuals");
    if (await fs.realpath(directory) !== directory) throw new Error("成品目录包含符号链接");
    const timestamp = Date.now();
    const suffix = BigInt(`0x${randomUUID().replaceAll("-", "").slice(0, 12)}`).toString();
    const imagePath = path.join(directory, `rongjing-${timestamp}-${suffix}.png`);
    await fs.copyFile(result.artifacts[0].path, imagePath, fsConstants.COPYFILE_EXCL);
    return { imagePath, artifactId: `rongjing::${timestamp}` };
  }

  /** 列出当前项目 text-tools 下可带入发布正文的文本产物。 */
  async listProjectTextToolArtifacts(projectId: string): Promise<TextToolArtifactItem[]> {
    const project = await this.getProject(projectId);
    const artifacts = await listProjectTextToolArtifacts(project.path);
    return artifacts.filter((artifact) => /\.(md|txt)$/i.test(artifact.fileName));
  }

  /** 读取已登记项目文件夹内的文本文件；解析符号链接后仍须落在某个项目内，拒绝读取本机其他位置。 */
  async readProjectFile(filePath: string): Promise<string> {
    if (typeof filePath !== "string" || !path.isAbsolute(filePath) || filePath.includes("\0")) throw new ProjectFileAccessError("文件路径必须是绝对路径");
    const realFilePath = await fs.realpath(filePath);
    for (const project of await this.#projectStore.listProjects()) {
      const root = await fs.realpath(project.path).catch(() => "");
      const relative = root ? path.relative(root, realFilePath) : "";
      if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) return fs.readFile(realFilePath, "utf8");
    }
    throw new ProjectFileAccessError("只能读取已登记项目文件夹内的文件");
  }

  /** 读取当前项目 text-tools 中的文字产物，并拒绝符号链接或路径解析后的越界访问。 */
  async readProjectTextToolArtifact(projectId: string, filePath: string): Promise<string> {
    const project = await this.getProject(projectId);
    const textToolsDir = await fs.realpath(path.join(project.path, "text-tools"));
    const resolvedFilePath = path.resolve(filePath);
    const realFilePath = await fs.realpath(resolvedFilePath);
    const relative = path.relative(textToolsDir, realFilePath);

    if (
      relative === "" ||
      relative.startsWith("..") ||
      path.isAbsolute(relative) ||
      !/\.(md|txt)$/i.test(resolvedFilePath) ||
      !/\.(md|txt)$/i.test(realFilePath)
    ) {
      throw new Error("只能读取当前项目 text-tools 中的 Markdown 或文本产物");
    }

    const stat = await fs.stat(realFilePath);
    if (!stat.isFile()) {
      throw new Error("只能读取文字产物文件");
    }
    return fs.readFile(realFilePath, "utf8");
  }

  /**
   * 删除一条生成记录（一组产物文件）：移入废纸篓，非真删除。
   * 校验每个路径确实位于该项目 visuals/ 目录，或 text-tools/ 的直接子目录内，越界拒绝（全量先校验再执行）。
   *
   * `trashDir` 仅供内部/测试注入临时目录使用，默认仍是 `~/.Trash`；
   * 路由层不应从请求体透传该参数。
   */
  async trashProjectArtifact(input: {
    projectId: string;
    paths: string[];
    trashDir?: string;
  }): Promise<{ trashed: string[]; failed: { path: string; message: string }[] }> {
    const project = await this.getProject(input.projectId);
    if (!input.paths.length) {
      throw new Error("没有可删除的产物路径");
    }

    const resolvedProjectPath = path.resolve(project.path);
    const realProjectPath = await fs.realpath(project.path);
    const visualsDir = path.join(resolvedProjectPath, "visuals");
    const textToolsDir = path.join(resolvedProjectPath, "text-tools");
    for (const candidate of input.paths) {
      const resolvedCandidate = path.resolve(candidate);
      const relative = path.relative(resolvedProjectPath, resolvedCandidate);
      if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error(`产物路径不在项目文件夹内，拒绝删除：${candidate}`);
      }
      const parentDir = path.dirname(resolvedCandidate);
      const isInVisuals = parentDir === visualsDir;
      const isInTextToolsSubdir = path.dirname(parentDir) === textToolsDir;
      if (!isInVisuals && !isInTextToolsSubdir) {
        throw new Error(`产物路径不在 visuals 或 text-tools 子目录内，拒绝删除：${candidate}`);
      }

      // 项目根自身可以是用户选定的符号链接；其下允许目录不得再跳转到别处。
      const allowedDirs = isInVisuals ? [visualsDir] : [textToolsDir, parentDir];
      for (const allowedDir of allowedDirs) {
        const dirStat = await fs.lstat(allowedDir);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
          throw new Error(`产物目录不是项目内真实目录，拒绝删除：${candidate}`);
        }
      }
      const realParentDir = await fs.realpath(parentDir);
      const realRelative = path.relative(realProjectPath, realParentDir);
      if (realRelative === "" || realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
        throw new Error(`产物路径解析后不在项目文件夹内，拒绝删除：${candidate}`);
      }
      try {
        const fileStat = await fs.lstat(resolvedCandidate);
        if (fileStat.isSymbolicLink() || !fileStat.isFile() || path.dirname(await fs.realpath(resolvedCandidate)) !== realParentDir) {
          throw new Error(`产物文件不是项目内真实文件，拒绝删除：${candidate}`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        // 兼容原有语义：文件已不存在时由废纸篓流程按完成处理。
      }
    }

    return trashArtifactFiles(input.paths, input.trashDir);
  }

  async runCatalogVisualSkill(input: {
    skillName: string;
    dimensions: Record<string, string>;
    projectId: string;
    providerId?: string;
    aspectRatio?: string;
    articleContext?: string;
    extraRequirements?: string;
    sourceMode?: "project" | "paste";
  }): Promise<{ imagePaths: string[]; promptFilePaths: string[]; pptxPath?: string; task: TaskRecord }> {
    const project = await this.getProject(input.projectId);
    const sourceText = input.articleContext ?? await fs.readFile(path.join(project.path, "content", "normalized.md"), "utf8");
    if (!sourceText.trim()) throw new Error("内容为空，请先选择或输入内容");
    const editBase = {
      schemaVersion: 1 as const,
      projectId: input.projectId,
      skillName: input.skillName,
      dimensions: { ...input.dimensions },
      aspectRatio: input.aspectRatio ?? "",
      extraRequirements: input.extraRequirements ?? "",
      sourceMode: input.sourceMode ?? "project",
      sourceText
    };
    if (input.skillName === "tuyan-slides") {
      const result = await this.generateSlideDeck({
        projectId: input.projectId,
        providerId: input.providerId,
        style: input.dimensions.style ?? "blueprint",
        slides: Number.parseInt(input.dimensions.slides ?? "5", 10),
        articleContext: sourceText
      });
      await writeVisualEditMetadata(project.path, {
        ...editBase,
        imagePaths: result.imagePaths,
        promptFilePaths: result.promptFilePaths,
        pptxPath: result.pptxPath
      });
      return result;
    }
    const settings = await this.loadSettings();
    let result:
      | {
          imagePaths: string[];
          promptFilePaths: string[];
        }
      | undefined;

    const task = await this.#enqueueTask({
      type: "generate",
      title: `Run ${input.skillName} for ${project.name}`,
      run: async () => {
        result = await runCatalogVisual({
          ...input,
          nativeWorkflow: this.#nativeWorkflow,
          nativeScope: () => this.#nativeScope(input.projectId),
          providerId: resolveImageProviderId(settings, input.providerId),
          projectPath: project.path,
          settings,
          resolveKey: (value) => this.#resolveKey(value)
        });
        const editPath = await writeVisualEditMetadata(project.path, {
          ...editBase,
          imagePaths: result.imagePaths,
          promptFilePaths: result.promptFilePaths
        });

        return {
          summary: `${input.skillName} ready`,
          artifacts: [
            ...result.promptFilePaths.map((artifactPath, index) => ({
              label: `Prompt ${index + 1}`,
              path: artifactPath
            })),
            ...result.imagePaths.map((artifactPath, index) => ({
              label: `Image ${index + 1}`,
              path: artifactPath
            })),
            { label: "Edit settings", path: editPath }
          ]
        };
      }
    });

    if (!result) {
      throw new Error(task.error ?? "图片生成任务失败");
    }

    return {
      imagePaths: result.imagePaths,
      promptFilePaths: result.promptFilePaths,
      task
    };
  }

  async runContentTool(input: {
    skillName: string;
    projectId: string;
    params: Record<string, string | number | boolean>;
    providerId?: string;
  }): Promise<{ outputPath?: string; outputPaths?: string[]; task: TaskRecord }> {
    const settings = await this.loadSettings();
    const providerId = input.providerId ?? settings.providers[0]?.id ?? "";
    const text = String(input.params.text ?? "");
    const url = String(input.params.url ?? "");
    let outputPath: string | undefined;
    const task = await this.#enqueueTask({
      type: "transform", title: "处理文字与资料",
      run: async () => {
        switch (input.skillName) {
          case "tuyan-translate": outputPath = (await this.translateStandaloneText({ projectId: input.projectId, text, providerId, targetLanguage: String(input.params.targetLanguage ?? "zh-CN") })).outputPath; break;
          case "tuyan-format": outputPath = (await this.formatStandaloneText({ projectId: input.projectId, text, providerId })).outputPath; break;
          case "tuyan-html": outputPath = (await this.convertMarkdownToHtmlStandalone({ projectId: input.projectId, markdown: String(input.params.markdown ?? text) })).outputPath; break;
          case "tuyan-webpage": outputPath = (await this.convertUrlToMarkdownStandalone({ projectId: input.projectId, url })).outputPath; break;
          case "tuyan-youtube": outputPath = (await this.extractYoutubeSubtitleStandalone({ projectId: input.projectId, url })).outputPath; break;
          case "tuyan-compress": {
            const project = await this.getProject(input.projectId);
            const candidate = await fs.realpath(String(input.params.imagePath ?? ""));
            const relative = path.relative(await fs.realpath(project.path), candidate);
            if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("只能压缩当前项目图片");
            outputPath = (await this.compressImage({ imagePath: candidate, maxDimension: input.params.maxDimension === undefined ? undefined : Number(input.params.maxDimension) })).outputPath;
            break;
          }
          default: throw new Error("不支持的内容工具：" + input.skillName);
        }
        return { summary: "处理完成", artifacts: [{ label: "处理结果", path: outputPath! }] };
      }
    });
    if (task.status !== "completed" || !outputPath) throw new Error(task.error ?? "内容处理失败");
    return { outputPath, outputPaths: [outputPath], task };
  }

  // ── 文字工具（P4-3）── 独立于项目已导入正文，直接处理用户粘贴/上传的内容 ──

  #resolveChatProvider(providerId: string, settings: AppSettings, projectId?: string): ChatProvider {
    const provider =
      this.#chatProviders[providerId] ??
      (() => {
        const config = settings.providers.find((item) => item.id === providerId);
        return config
          ? this.#createChatProvider({ ...config, apiKey: this.#resolveKey(config.apiKey) }, projectId)
          : undefined;
      })();

    if (!provider) {
      throw new Error(`Unknown provider: ${providerId}`);
    }

    return provider;
  }

  /** 翻译：输入文本直接翻译，不依赖项目已导入的 normalized.md */
  async translateStandaloneText(input: {
    projectId: string;
    text: string;
    targetLanguage: string;
    providerId: string;
    mode?: "quick" | "standard" | "refined";
    extraRequirements?: string;
  }): Promise<{ outputPath: string; text: string }> {
    if (!input.text.trim()) throw new Error("请输入需要处理的文字");
    const project = await this.getProject(input.projectId);
    const settings = await this.loadSettings();
    const provider = this.#resolveChatProvider(input.providerId, settings, input.projectId);

    const result = await provider.chat({
      content: input.text,
      targetLanguage: input.targetLanguage,
      mode: input.mode ?? "standard",
      extraRequirements: ["保留事实、专有名词、数字、引用和 Markdown 结构，术语前后一致。", input.extraRequirements].filter(Boolean).join("\n")
    });

    if (!result.text.trim()) throw new Error("文字服务未返回内容");
    const dir = await projectOutputDir(project.path, "text-tools", "translate");
    const outputPath = path.join(dir, `translate-${Date.now()}.md`);
    await fs.writeFile(outputPath, `${result.text.trim()}\n`, { encoding: "utf8", flag: "wx" });
    return { outputPath, text: result.text.trim() };
  }

  /**
   * 使用当前文字连接整理 Markdown，保持事实与原意。
   */
  async formatStandaloneText(input: {
    projectId: string;
    text: string;
    providerId: string;
  }): Promise<{ outputPath: string; text: string }> {
    if (!input.text.trim()) throw new Error("请输入需要处理的文字");
    const project = await this.getProject(input.projectId);
    const settings = await this.loadSettings();
    const provider = this.#resolveChatProvider(input.providerId, settings, input.projectId);

    const instruction =
      "请把以下内容整理成一份干净的 Markdown：合理组织标题层级、列表和段落，修正明显的格式问题，保持原有意思和信息量不变，不要新增或删减实质内容。只输出整理后的 Markdown 正文，不要任何前言、说明或代码块包裹。";

    // 注意：chat provider 的系统提示词是为翻译场景写死的（targetLanguage 会被拼进
    // "Translate into ${targetLanguage}"）。这里把 targetLanguage 设为项目原语言，
    // 让模型保持原文语言，格式化要求通过额外指令传入。
    const result = await provider.chat({
      content: input.text,
      extraRequirements: instruction,
      targetLanguage: project.primaryLanguage || "zh-CN",
      mode: "standard"
    });

    if (!result.text.trim()) throw new Error("文字服务未返回内容");
    const dir = await projectOutputDir(project.path, "text-tools", "format");
    const outputPath = path.join(dir, `format-${Date.now()}.md`);
    await fs.writeFile(outputPath, `${result.text.trim()}\n`, { encoding: "utf8", flag: "wx" });
    return { outputPath, text: result.text.trim() };
  }

  /** 转网页 HTML：复用 content-workflows.ts 的 markdownToHtml（markdown-it，无 unified 依赖） */
  async convertMarkdownToHtmlStandalone(input: {
    projectId: string;
    markdown: string;
  }): Promise<{ outputPath: string; html: string }> {
    const project = await this.getProject(input.projectId);
    const html = renderSafeHtml(input.markdown);
    const dir = await projectOutputDir(project.path, "text-tools", "html");
    const outputPath = path.join(dir, `page-${Date.now()}.html`);
    await fs.writeFile(outputPath, html, { encoding: "utf8", flag: "wx" });
    return { outputPath, html };
  }

  /** 网页转 Markdown：复用 content-workflows.ts 的 htmlToMarkdown（Readability + Turndown），与 ingestSource(type:"url") 同一实现 */
  async convertUrlToMarkdownStandalone(input: {
    projectId: string;
    url: string;
  }): Promise<{ outputPath: string; markdown: string }> {
    const project = await this.getProject(input.projectId);
    const html = await this.#loadUrl(input.url);
    const markdown = htmlToMarkdown(html).trim();
    if (!markdown) throw new Error("网页没有可提取的正文");
    const dir = await projectOutputDir(project.path, "text-tools", "url-to-markdown");
    const outputPath = path.join(dir, `page-${Date.now()}.md`);
    await fs.writeFile(outputPath, `${markdown}\n`, { encoding: "utf8", flag: "wx" });
    return { outputPath, markdown };
  }

  /** YouTube 字幕：复用 youtube-transcript.ts，与 ingestSource(type:"youtube") 同一实现 */
  async extractYoutubeSubtitleStandalone(input: {
    projectId: string;
    url: string;
  }): Promise<{ outputPath: string; text: string; title: string }> {
    const project = await this.getProject(input.projectId);
    assertYoutubeUrl(input.url);
    const { extractYoutubeTranscript } = await import("./youtube-transcript.js");
    const result = await extractYoutubeTranscript(input.url, (u) => this.#loadUrl(u));
    const dir = await projectOutputDir(project.path, "text-tools", "youtube");
    const outputPath = path.join(dir, `subtitle-${Date.now()}.md`);
    const titleLine = result.title ? `# ${result.title}\n\n` : "";
    await fs.writeFile(outputPath, `${titleLine}${result.text.trim()}\n`, { encoding: "utf8", flag: "wx" });
    return { outputPath, text: result.text.trim(), title: result.title };
  }

  /** 图片压缩：浏览器上传的文件先落地到项目文件夹，再复用既有 compressImage（sips） */
  async compressUploadedImage(input: {
    projectId: string;
    fileName: string;
    data: Buffer;
    maxDimension?: number;
  }): Promise<{ outputPath: string; originalSize: number; compressedSize: number }> {
    const project = await this.getProject(input.projectId);
    const dir = await projectOutputDir(project.path, "text-tools", "images");
    const ext = path.extname(input.fileName) || ".png";
    const stem =
      path.basename(input.fileName, ext).replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]/g, "_") || "image";
    const savedPath = path.join(dir, `${stem}-${Date.now()}${ext}`);
    await fs.writeFile(savedPath, input.data);
    return this.compressImage({ imagePath: savedPath, maxDimension: input.maxDimension });
  }

}
