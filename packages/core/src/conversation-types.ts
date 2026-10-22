/** 工作台只持有会话关联；正文与工具记录始终以 Codex 原生 thread 为准。 */
export interface ConversationLink {
  provider?: import('./ai-provider-types.js').AiProviderId;
  maintenanceSuggestion?: { threadId: string; turnId: string; itemId: string; textSha256: string; callId: string; connectionNonce: string; workflow: "publication" | "profile"; previewId: string; previewHash: string };
  syncContext?: { threadId: string; turnId: string; itemId: string; textSha256: string; callId: string; connectionNonce: string; routeId: string; sourceFileSha256: string; mapFingerprint: string; targetZoneSha256: string };
  captureSuggestion?: { threadId: string; turnId: string; itemId: string; textSha256: string; callId: string; connectionNonce: string; suggestion: CaptureRecordSuggestion };
  hostTask?: import("./echo-task-service.js").EchoHostTask;
  hostTaskTools?: 1;
  preparation?: KnowledgePreparationBinding;
  echo?: import("./echo-rule-package.js").EchoBinding;
  echoHooks?: import("./echo-hook-package.js").EchoHookBinding;
  threadId: string;
  cwd: string;
  projectId?: string;
  artifactPaths?: string[];
  createdAt: string;
  taskId?: string;
  workflowKind?: "text" | "image";
  workflowExecution?: { model: string; effort: string };
  workflowTurnId?: string;
  source?: { threadId: string; sha256: string; cwd: string; importedAt: string; originalHistoryMode?: "legacy" | "paginated"; forkParentId?: string };
  goalOwned?: boolean;
}

export interface SourceCodexSession {
  sourceKey: string;
  threadId: string;
  cwd: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
  revision: string;
}
export interface SourceCodexListResult {
  sources: SourceCodexSession[];
  nextCursor: string | null;
  warnings: string[];
}
export interface SourceCodexRecord {
  id: string;
  type: "userMessage" | "agentMessage" | "commandExecution" | "mcpToolCall" | "imageGeneration" | "unsupported";
  text: string;
  timestamp?: string;
  truncated?: boolean;
}
export interface SourceCodexPageResult {
  source: SourceCodexSession;
  items: SourceCodexRecord[];
  nextCursor: string | null;
  warnings: string[];
  readOnly: true;
}
export interface SourceCodexImportInput {
  provider?: import('./ai-provider-types.js').AiProviderId;
  revision: string;
  cwd: string;
  projectId?: string;
}

export interface WorkflowThreadRegistration {
  provider?: import('./ai-provider-types.js').AiProviderId;
  execution?: { model: string; effort: string };
  echo?: import("./echo-rule-package.js").EchoBinding;
  echoHooks?: import("./echo-hook-package.js").EchoHookBinding;
  threadId: string;
  taskId: string;
  kind: "text" | "image";
  projectId?: string;
  cwd?: string;
}

export interface CodexThread {
  id: string;
  cwd?: string;
  status?: string | { type?: string };
  turns?: CodexTurn[];
  [key: string]: unknown;
}

export interface CodexTurn {
  id: string;
  status: string;
  historySource?: "importedLog";
  historyWarnings?: string[];
  items?: Array<{ type: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

export interface ConversationEvent {
  method: string;
  params: Record<string, unknown>;
  requestId?: string;
  connectionNonce?: string;
  eventId?: string;
  epoch?: string;
  sequence?: number;
}

export interface ConversationListResult {
  threads: CodexThread[];
  nextCursor: string | null;
}

export interface ConversationPreferences {
  pinnedThreads: Array<{ id: string; title: string; cwd: string }>;
  collapsedCwds: string[];
  hiddenCwds?: string[];
}

/** 普通工程目录只保存登记信息，不创建内容项目或写入工程目录。 */
export interface WorkspaceDirectory {
  cwd: string;
  name: string;
  status: "available" | "missing" | "unavailable";
  error?: string;
}

export interface SkillDependencyCheck {
  status: "program_found" | "connection_ready" | "missing" | "unverified";
  evidence: "local_executable" | "native_connection" | "none";
  reason: string;
  executablePath?: string;
}

export interface NativeSkill {
  name: string;
  description: string;
  path: string;
  scope?: "user" | "repo" | "system" | "admin";
  enabled?: boolean;
  pluginId?: string | null;
  /** 只用于展示归组，调用仍使用原始 name/path。 */
  identity?: { status: "checked"; sourceKey: string; contentHash: string } | { status: "unchecked"; reason: string };
  /** 与原生 tools 声明按索引对应，只证明明确的本机前置条件。 */
  dependencyChecks?: SkillDependencyCheck[];
  dependencies?: { tools: Array<{
    type: string;
    value: string;
    description?: string;
    transport?: string;
    command?: string;
    url?: string;
  }> };
}

export interface NativeSkillsResult {
  cwd: string;
  configWritable?: boolean;
  skills: NativeSkill[];
  errors: Array<{ path: string; message: string }>;
}

/** 工作台登记的来源信息；是否可用只由当前 cwd 的原生清单判断。 */
export interface RegisteredSkill {
  name: string;
  path: string;
  source: string;
  version?: string;
  inWorkbench?: boolean;
}

export interface ConversationReadResult {
  thread: CodexThread;
  turns: CodexTurn[];
  link?: ConversationLink;
}

export interface ConversationPageResult extends ConversationReadResult {
  nextCursor: string | null;
  historyMode: "native" | "compatibility";
  eventCursor: number;
  eventEpoch: string;
}

export interface ConversationStartInput {
  provider?: import('./ai-provider-types.js').AiProviderId;
  effort?: string;
  mode?: "knowledgePreparation";
  preparation?: {
    requestId: string;
    workflowId: "obsidian-capture" | "obsidian-intake" | "obsidian-wiki";
    connection: import("./knowledge-library.js").KnowledgeConnection;
    rule: { sourcePath: string; sha256: string };
    ingest?: import("./knowledge-ingest-types.js").KnowledgeIngestBinding;
    intake?: import("./knowledge-intake-types.js").KnowledgeIntakeBinding;
  };
  cwd: string;
  projectId?: string;
  model?: string;
}

export interface KnowledgePreparationBinding {
  /** 仅宿主创建新 capture 会话时登记；续接不补工具。 */
  captureSuggestionTools?: 1;
  maintenanceTools?: 1;
  /** 仅新建记录会话登记当前信息读取，其他准备流程保留参考快照边界。 */
  currentReadTools?: 1;
  mode: "knowledgePreparation";
  contractVersion: 1;
  engineVersion: import("./codex-engine-version.js").CodexEngineVersion;
  requestId: string;
  workflowId: "obsidian-capture" | "obsidian-intake" | "obsidian-wiki";
  connection: import("./knowledge-library.js").KnowledgeConnection;
  rule: { name: string; path: string; sha256: string };
  companion: { id: "writing-methodology"; path: string; sha256: string; bytes: number };
  ingest?: import("./knowledge-ingest-types.js").KnowledgeIngestBinding;
  intake?: import("./knowledge-intake-types.js").KnowledgeIntakeBinding;
}

export interface CaptureRecordSuggestion {
  recordType: string; title: string; planCategory?: string;
  concepts: { name: string; reason: string }[];
}
export interface ConversationTurnInput {
  text: string;
  productTemplateId?: string;
  researchActionApproval?: true;
  skillPaths?: Array<{ name: string; path: string }>;
  model?: string;
  effort?: string;
  mode?: "default" | "plan";
  serviceTier?: string;
  permissions?: string;
  approvalMode?: import("./conversation-permissions.js").ApprovalMode;
  summary?: "auto" | "concise" | "detailed" | "none";
  attachments?: Array<{ path: string; name: string; type: "localImage" | "mention" }>;
}

export interface ConversationTurnResult {
  turnId: string;
  execution?: { model: string; effort: string; approvalMode?: import("./conversation-permissions.js").ApprovalMode; permissions?: string };
}

export interface ConversationSteerInput {
  expectedTurnId: string;
  text: string;
  skillPaths?: Array<{ name: string; path: string }>;
  attachments?: Array<{ path: string; name: string; type: "localImage" | "mention" }>;
}

export interface ConversationApprovalInput {
  connectionNonce?: string;
  decision?: string;
  action?: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
  answers?: Record<string, { answers: string[] }>;
  permissions?: Record<string, unknown>;
  scope?: "turn" | "session";
}

export interface ConversationToolResult {
  summary: string;
  artifactPaths: string[];
  [key: string]: unknown;
}
