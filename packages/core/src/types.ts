export type ProjectStatus = "draft" | "active" | "missing";

export interface ProjectGroup {
  id: string;
  name: string;
  sortOrder: number;
  createdAt: string;
}

export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  status: ProjectStatus;
  primaryLanguage: string;
  groupId?: string | null;
  createdAt: string;
  updatedAt: string;
  lastOpenedAt: string;
}

export interface ProviderConfig {
  id: string;
  kind: "openai-compatible" | "anthropic" | "gemini" | "claude-cli" | "codex-cli";
  hasCredential: boolean;
}

export interface ImageProviderConfig {
  id: string;
  kind: "openai-images" | "google-images" | "codex-cli";
  hasCredential: boolean;
}

export interface ProviderSecretConfig {
  id: string;
  kind: "openai-compatible" | "anthropic" | "gemini" | "claude-cli" | "codex-cli";
  label: string;
  endpoint?: string;
  apiKey?: string;
  model?: string;
}

export interface ImageProviderSecretConfig {
  id: string;
  kind: "openai-images" | "google-images" | "codex-cli";
  label: string;
  endpoint?: string;
  apiKey?: string;
  model?: string;
  size?: string;
  useChatEndpoint?: boolean;
}

export interface ToolSnapshot {
  installed: boolean;
  path?: string;
}

export interface EnvironmentSnapshot {
  tools: {
    bun: ToolSnapshot;
    node: ToolSnapshot;
    chrome: ToolSnapshot;
  };
  providers: {
    readyCount: number;
      totalCount: number;
      items: ProviderConfig[];
    };
    imageProviders: {
      readyCount: number;
      totalCount: number;
      items: ImageProviderConfig[];
    };
    overall: {
      readyForOnboarding: boolean;
    };
  }

export type ExtensionOperationKind = "import" | "transform" | "generate" | "export";

export interface ExtensionOperation {
  id: string;
  kind: ExtensionOperationKind;
  title: string;
}

export interface ExtensionManifest {
  id: string;
  name: string;
  version: string;
  operations: ExtensionOperation[];
}

export interface ExtensionEndpoint {
  url: string;
  label?: string;
}

export interface TaskArtifact {
  label: string;
  path: string;
}

export interface TaskResult {
  summary: string;
  artifacts: TaskArtifact[];
}

export interface TaskDefinition {
  type: ExtensionOperationKind;
  title: string;
  run: () => Promise<TaskResult>;
}

export interface TaskRecord extends TaskResult {
  id: string;
  type: ExtensionOperationKind;
  title: string;
  status: "queued" | "running" | "completed" | "failed";
  error?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface ChatRequest {
  content: string;
  targetLanguage: string;
  mode: "quick" | "standard" | "refined";
  extraRequirements?: string;
}

export interface ChatResponse {
  text: string;
}

export interface ChatProvider {
  chat(input: ChatRequest): Promise<ChatResponse>;
}

export interface ImageGenerateRequest {
  prompt: string;
  size?: string;
}

export interface ImageGenerateResult {
  mimeType: string;
  extension: string;
  binary: Uint8Array;
}

export interface ImageProvider {
  generate(input: ImageGenerateRequest): Promise<ImageGenerateResult>;
}

export interface ImagineRunnerConfig {
  enabled: boolean;
  command: string;
  args: string[];
  workingDirectory?: string;
  outputFormat?: "png" | "svg";
  contract?: "generic" | "baoyu-image-gen";
}

export interface ImagineRunnerGenerateRequest {
  prompt: string;
  promptPath: string;
  outputDir: string;
  stem: string;
}

export interface ImagineRunnerGenerateResult extends ImageGenerateResult {
  outputPath: string;
}

export interface ImagineRunner {
  generate(input: ImagineRunnerGenerateRequest): Promise<ImagineRunnerGenerateResult>;
}

export interface AppSettings {
  projectRoot: string;
  providers: ProviderSecretConfig[];
  imageProviders: ImageProviderSecretConfig[];
  imagineRunner?: ImagineRunnerConfig;
  extensions: ExtensionEndpoint[];
  /** GitHub 技能仓库地址，如 https://github.com/owner/my-skills */
  skillsRepoUrl?: string;
  /** 实验性：用 Chrome CDP 自动填写平台发布表单（不自动提交） */
  autoPublish?: boolean;
}

export type VendoredSkillKind = "cli" | "knowledge";

export type VendoredSkillName =
  | "baoyu-image-gen"
  | "baoyu-imagine"
  | "baoyu-cover-image"
  | "baoyu-infographic"
  | "baoyu-xhs-images"
  | "baoyu-comic"
  | "baoyu-article-illustrator"
  | "baoyu-translate"
  | "baoyu-markdown-to-html"
  | "baoyu-slide-deck"
  | "baoyu-url-to-markdown"
  | "baoyu-youtube-transcript"
  | "baoyu-compress-image"
  | "baoyu-post-to-x"
  | "baoyu-post-to-wechat"
  | "baoyu-post-to-weibo";

export interface VendoredSkillStatus {
  available: boolean;
  kind: VendoredSkillKind;
  entryPath: string;
  isStub: boolean;
  layout: {
    scripts: boolean;
    prompts: boolean;
    references: boolean;
  };
}
