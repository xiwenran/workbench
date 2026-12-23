import type {
  AppSettings,
  EnvironmentSnapshot,
  ExtensionManifest,
  ProjectGroup,
  ProjectRecord,
  TaskRecord,
} from "@core/types.js";
import type { ProjectArtifactEntry, TextToolArtifactItem } from "@core/artifact-store.js";
import type { BusinessWorkspaces } from "@core/business-workspaces.js";
import type { SkillRunProgress, WorkbenchSkill } from "@core/skill-types.js";
import type { SkillCatalog } from "@core/skill-catalog-types.js";

export interface BootstrapState {
  managedCodex?: boolean;
  publishServerMode?: boolean;
  hostLabel?: string;
  imageCapability?: "unverified" | "supported" | "unsupported";
  settings: AppSettings;
  environment: EnvironmentSnapshot;
  projects: ProjectRecord[];
  businessWorkspaces?: BusinessWorkspaces;
  businessWorkspaceError?: string;
  groups: ProjectGroup[];
  tasks: TaskRecord[];
  extensions: Array<ExtensionManifest & { url: string }>;
}

export interface PickedSourceFile {
  path: string;
  content: string;
}

export interface PickedDirectory {
  path: string;
}

import type { WorkspaceDirectory } from "@core/conversation-types.js";
export type { WorkspaceDirectory } from "@core/conversation-types.js";

export interface WorkbenchApi {
  runtimeComponents(): Promise<import("@core/runtime-component-types.js").RuntimeComponentsSnapshot>;
  prepareRuntimeComponent(id: import("@core/runtime-component-types.js").RuntimeComponentId): Promise<import("@core/runtime-component-types.js").RuntimeComponentSnapshot>;
  bootstrap(): Promise<BootstrapState>;
  listWorkspaceDirectories(): Promise<WorkspaceDirectory[]>;
  addWorkspaceDirectory(input: { cwd: string; name?: string }): Promise<WorkspaceDirectory[]>;
  removeWorkspaceDirectory(input: { cwd: string }): Promise<WorkspaceDirectory[]>;
  saveSettings(input: AppSettings): Promise<AppSettings>;
  createProject(input: {
    name: string;
    primaryLanguage: string;
  }): Promise<ProjectRecord>;
  removeProject(input: {
    projectId: string;
  }): Promise<{
    ok: true;
    removedProject: ProjectRecord;
  }>;
  /** 真删除：项目从索引移除 + 项目文件夹移入废纸篓（可恢复） */
  deleteProject(input: {
    projectId: string;
  }): Promise<{
    ok: true;
    deletedProject: ProjectRecord;
  }>;
  createProjectGroup(input: { name: string }): Promise<ProjectGroup>;
  renameProjectGroup(input: { id: string; name: string }): Promise<void>;
  deleteProjectGroup(input: { id: string }): Promise<void>;
  moveProjectToGroup(input: { projectId: string; groupId: string | null }): Promise<void>;
  listProjectGroups(): Promise<ProjectGroup[]>;
  runDemoFlow(input?: {
    imageProviderId?: string;
  }): Promise<{
    project: ProjectRecord;
    normalizedPath: string;
    promptPath: string;
    previewPath: string;
    imagePath: string;
    htmlPath: string;
  }>;
  seedDemoProject(projectId: string): Promise<{
    sourcePath: string;
    normalizedPath: string;
    sourceMarkdown: string;
  }>;
  ingestSource(input:
    | { projectId: string; type: "text" | "markdown"; content: string }
    | { projectId: string; type: "url" | "youtube" | "x"; url: string }
  ): Promise<{
    sourcePath: string;
    normalizedPath: string;
    sourceMarkdown: string;
  }>;
  exportHtml(input: { projectId: string; language?: string }): Promise<{
    outputPath: string;
    task: TaskRecord;
  }>;
  exportPptx(input: { projectId: string; language?: string }): Promise<{
    outputPath: string;
    task: TaskRecord;
  }>;
  translateProject(input: {
    projectId: string;
    providerId: string;
    targetLanguage: string;
    mode: "quick" | "standard" | "refined";
    extraRequirements?: string;
  }): Promise<{
    outputPath: string;
    chunks: string[];
    task: TaskRecord;
  }>;
  generateVisual(input: {
    projectId: string;
    kind: "cover" | "infographic" | "xhs" | "illustrator" | "comic";
    providerId?: string;
    options?: {
      mood?: string;
      style?: string;
      cardCount?: number;
    };
  }): Promise<{
    promptPath: string;
    previewPath: string;
    imagePath: string;
    imagePaths: string[];
    task: TaskRecord;
  }>;
  runContentTool(input: {
    skillName: string;
    projectId: string;
    params: Record<string, string | number | boolean>;
    providerId?: string;
  }): Promise<{
    outputPath?: string;
    outputPaths?: string[];
    task: TaskRecord;
  }>;
  listVisualCatalogs(): Promise<SkillCatalog[]>;
  // ── 历史记录（内容做图产物 + 文字工具产物） ──────────────────────
  listProjectArtifacts(projectId: string): Promise<ProjectArtifactEntry[]>;
  listProjectTextToolArtifacts(projectId: string): Promise<TextToolArtifactItem[]>;
  trashProjectArtifact(input: {
    projectId: string;
    paths: string[];
  }): Promise<{ trashed: string[]; failed: { path: string; message: string }[] }>;
  runCatalogVisualSkill(input: {
    skillName: string;
    dimensions: Record<string, string>;
    projectId: string;
    providerId?: string;
    aspectRatio?: string;
    articleContext?: string;
    extraRequirements?: string;
    sourceMode?: "project" | "paste";
  }): Promise<{
    imagePaths: string[];
    promptFilePaths: string[];
    pptxPath?: string;
    task: TaskRecord;
  }>;
  generateTestImage(input: {
    providerId: string;
    prompt: string;
  }): Promise<{
    outputPath: string;
    providerId: string;
    prompt: string;
  }>;
  generateAiImages(input: {
    projectId: string;
    prompt: string;
    providerId?: string;
    count: number;
    aspectRatio: "1:1" | "3:2" | "2:3";
  }): Promise<{
    imagePaths: string[];
    promptPaths: string[];
    providerId: string;
  }>;
  enhanceContent(input: {
    projectId: string;
    quotes?: boolean;
    spacing?: boolean;
    emphasis?: boolean;
    providerId?: string;
    mode?: "polish" | "summarize" | "expand";
  }): Promise<{ outputPath: string; text: string }>;
  publishToPlatform(input: {
    projectId: string;
    platform: "x" | "wechat" | "weibo";
    content: string;
    imagePath?: string;
  }): Promise<{ mode: "cli" | "fallback" }>;
  compressImage(input: { imagePath: string; maxDimension?: number }): Promise<{
    outputPath: string;
    originalSize: number;
    compressedSize: number;
  }>;
  registerExtension(url: string): Promise<void>;
  pickMarkdownFile(): Promise<PickedSourceFile | null>;
  pickProjectDirectory(): Promise<PickedDirectory | null>;
  readTextFile(filePath: string): Promise<string>;
  readProjectTextToolArtifact(projectId: string, filePath: string): Promise<string>;
  revealPath(filePath: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  // ── Skill 系统 ─────────────────────────────────────────────────
  syncSkills(): Promise<{ skills: WorkbenchSkill[]; count: number }>;
  listSkills(): Promise<WorkbenchSkill[]>;
  runSkill(input: { skillId: string; projectId: string }): Promise<{ steps: number; completed: number }>;
  onSkillProgress(callback: (progress: SkillRunProgress) => void): void;
  offSkillProgress(callback: (progress: SkillRunProgress) => void): void;
}

export type { ProjectGroup, WorkbenchSkill, SkillRunProgress, ProjectArtifactEntry };

export type ProjectStage =
  | "empty"
  | "imported"
  | "normalized"
  | "translated"
  | "visualized"
  | "published";
