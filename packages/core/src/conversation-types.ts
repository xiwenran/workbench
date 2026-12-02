/** 工作台只持有会话关联；正文与工具记录始终以 Codex 原生 thread 为准。 */
export interface ConversationLink {
  chatAnalysis?: { batchId: string };
  productTemplateUses?: Array<{ turnId: string; names: string[]; steerTextSha256?: string }>;
  /** 副作用执行前落盘；仅在拿到已知结果并保存后解除。 */
  researchUnresolvedOperations?: import("./research-chat-authorization.js").ResearchUnresolvedOperation[];
  collaborationIntents?: CollaborationIntentRecord[];
  collaborationDisplay?: Array<{turnId:string;userText:string}>;
  provider?: import('./ai-provider-types.js').AiProviderId;
  maintenanceSuggestion?: { threadId: string; turnId: string; itemId: string; textSha256: string; callId: string; connectionNonce: string; workflow: "publication" | "profile"; previewId: string; previewHash: string };
  syncContext?: { threadId: string; turnId: string; itemId: string; textSha256: string; callId: string; connectionNonce: string; routeId: string; sourceFileSha256: string; mapFingerprint: string; targetZoneSha256: string };
  captureSuggestion?: { threadId: string; turnId: string; itemId: string; textSha256: string; callId: string; connectionNonce: string; suggestion: CaptureRecordSuggestion };
  hostTask?: import("./echo-task-service.js").EchoHostTask;
  hostTaskTools?: 1;
  collaboration?: { kind: "independent"; taskId: string; role: "executor" };
  controllerContinuation?: { previewId: string; state: "source" | "candidate" | "active" | "retired"; writable: boolean; successorThreadId?: string };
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
  continuousWorkflow?: boolean;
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
  continuousWorkflow?: boolean;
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

export interface SkillOwnershipAudit {
  currentEnd: "codex";
  sourceFile: string;
  state: "checked" | "not_connected" | "missing" | "unavailable";
  reason: string;
  sha256?: string;
  fileIdentity?: string;
  candidates: Array<{
    name: string;
    state: "supported" | "other_end" | "undeclared" | "not_discovered" | "source_conflict" | "duplicate_source" | "unverified";
    declaredEnds?: string[];
    sources: Array<{ path: string; enabled?: boolean; identity: "checked" | "unchecked" }>;
    reason: string;
  }>;
}

export interface NativeSkillsResult {
  ownershipAudit?: SkillOwnershipAudit;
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
  chatAnalysis?: { batchId: string };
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
  workflowId: "obsidian-capture" | "obsidian-intake" | "obsidian-wiki" | "obsidian-sync";
  connection: import("./knowledge-library.js").KnowledgeConnection;
  rule: { name: string; path: string; sha256: string };
  companion: { id: "writing-methodology"; path: string; sha256: string; bytes: number };
  ingest?: import("./knowledge-ingest-types.js").KnowledgeIngestBinding;
  intake?: import("./knowledge-intake-types.js").KnowledgeIntakeBinding;
  sync?: { runId: string; projectId: string };
}

export interface CaptureRecordSuggestion {
  recordType: string; title: string; planCategory?: string;
  concepts: { name: string; reason: string }[];
}
export interface ComposerSource { text:string; userRanges:Array<{start:number;end:number}> }
export interface ConversationTurnInput {
  submissionId?: string;
  composerSource?: ComposerSource;
  text: string;
  /** 仅直接发送的输入框原文，参考与自动提示不填。 */
  composerText?: string;
  researchJobId?: string;
  productTemplateId?: string;
  productTemplateIds?: string[];
  skillPaths?: Array<{ name: string; path: string }>;
  model?: string;
  effort?: string;
  mode?: "default" | "plan";
  serviceTier?: string;
  permissions?: string;
  approvalMode?: import("./conversation-permissions.js").ApprovalMode;
  desktopApprovalMode?: import("./conversation-permissions.js").DesktopApprovalMode;
  summary?: "auto" | "concise" | "detailed" | "none";
  attachments?: Array<{ path: string; name: string; type: "localImage" | "mention"; previewGrant?: { owner: string; token: string } }>;
}

export interface ConversationTurnResult {
  turnId: string;
  execution?: { model: string; effort: string; approvalMode?: import("./conversation-permissions.js").ApprovalMode; permissions?: string };
}

export interface ConversationSteerInput {
  composerSource?: ComposerSource;
  composerText?: string;
  expectedTurnId: string;
  text: string;
  productTemplateIds?: ConversationTurnInput["productTemplateIds"];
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

export interface CollaborationContract {
  name: string; goal: string; references: string[]; writableFiles: string[];
  completionCriteria: string[]; resultLocations: string[];
}
export interface CollaborationSourceMessage { turnId: string; itemId: string; textSha256: string }
export interface CollaborationIntentRecord { intentId: string; turnId: string; userText: string; state: "preparing" | "ready" | "failed"; error?: string }
export interface CollaborationPreview {
  claim?: {operationId:string;claimedAt:string};
  intentId?: string;
  cancelled?: boolean;
  action?: "create" | "executor-handoff" | "controller-handoff";
  handoff?: CollaborationHandoffSnapshot;
  transfer?: { operationId: string; state: "starting" | "unknown" | "completed" | "failed"; candidateThreadId?: string; candidateTurnId?: string; writable?: boolean; transferredTaskIds?: string[] };
  previewId: string; operationId: string; controllerThreadId: string; contract: CollaborationContract;
  contractHash: string; cwd: string; projectId?: string; expiresAt: number;
  source: { kind: "ui-confirmation"; message?: CollaborationSourceMessage }; consumedBy?: string;
}
export interface CollaborationTask {
  evidenceAudit?: import("./execution-evidence-audit.js").ExecutionEvidenceAudit;
  history?: Array<{ evidenceAudit?: import("./execution-evidence-audit.js").ExecutionEvidenceAudit; generation: number; executorThreadId?: string; currentTurnId?: string; result?: string; evidenceRefs: string[]; reviewState: CollaborationTask["reviewState"]; reviewedAt?: string }>;
  handoff?: { previewId: string; operationId: string; state: "starting" | "unknown" | "completed" | "failed"; candidateThreadId?: string; candidateTurnId?: string; execution?: CollaborationTask["execution"] };
  kind: "independent"; taskId: string; revision: number; controllerThreadId: string; executorThreadId?: string;
  creationOperationId?: string;
  cwd: string; projectId?: string; contract: CollaborationContract; contractHash: string; previewId: string;
  generation: number; currentTurnId?: string;
  stopOperation?: { operationId: string; generation: number; turnId: string; settled: boolean };
  executionState: "queued" | "starting" | "running" | "waiting_confirmation" | "stopping" | "stopped" | "blocked" | "ended" | "unknown";
  reviewState: "unreviewed" | "needs_review" | "accepted" | "rejected";
  reviewedAt?: string;
  execution?: { provider?: import('./ai-provider-types.js').AiProviderId; model: string; effort: string; verified?: boolean };
  result?: string; error?: string; evidenceRefs: string[]; createdAt: string; updatedAt: string;
}
export interface CollaborationMessage {
  messageId: string; operationId: string; taskId: string; generation: number;
  source: { actor: "user" | "agent" | "system"; threadId: string; turnId?: string; itemId?: string };
  targetThreadId: string; body: string; bodySha256: string;
  status: "recorded" | "sending" | "delivered" | "unknown" | "failed";
  delivery?: { operationId: string; generation: number; priorItemIds: string[]; acknowledgedTurnId?: string };
  receipt?: { kind: "native-turn" | "task-inbox"; threadId: string; turnId?: string; itemId?: string; observedAt: string }; createdAt: string;
}
export interface CollaborationQuestion {
  questionId: string; taskId: string; generation: number; revision: number;
  origin: { threadId: string; turnId: string; requestId: string; connectionNonce: string; method: string };
  questions: unknown[]; payloadHash: string;
  state: "open" | "answer_recorded" | "sending" | "answered" | "stale" | "unknown";
  answers?: Record<string, { answers: string[] }>; answerOperationId?: string;
}
export interface CollaborationSnapshot { tasks: CollaborationTask[]; messages: CollaborationMessage[]; questions: CollaborationQuestion[]; pendingPreviews?: CollaborationPreview[]; claimedPreviews?: CollaborationPreview[]; display?: Array<{turnId:string;userText:string}>; intents?: CollaborationIntentRecord[]; handoffs?: CollaborationPreview[]; hostTasks?: CollaborationHostTaskIndex[] }
export interface CollaborationHostTaskRef {
  taskId: string; childThreadId: string; parentThreadId: string; parentTurnId: string; requestId: string; turnId: string;
  cwd: string; projectId?: string; provider?: import("./ai-provider-types.js").AiProviderId; model: string; effort: string; writableFiles: string[];
}
export interface CollaborationHostTaskIndex extends CollaborationHostTaskRef { name: string; status: string }
export interface CollaborationHandoffSnapshot {
  contextPath?: string; contextSha256?: string;
  taskId?: string; expectedRevision?: number; sourceThreadId: string; sourceTurnId: string; generation?: number;
  stateHash: string; nativeHash: string; files: Array<{ path: string; sha256: string | null }>; gitStatus: string | null;
  summary: string; nextStep: string; unresolvedOperations: string[];
  hostTasks?: CollaborationHostTaskRef[];
}
export interface CollaborationControllerHandoffResult {
  kind: "controller-handoff"; controllerThreadId: string; previousControllerThreadId: string; tasks: CollaborationTask[];
}
export type CollaborationConfirmResult = CollaborationTask | CollaborationControllerHandoffResult;
export type CollaborationPrepareInput = { action?: "create"; operationId: string; contract: CollaborationContract; sourceMessage?: CollaborationSourceMessage }
  | { action: "executor-handoff" | "controller-handoff"; operationId: string; taskId?: string; expectedRevision?: number; summary: string; nextStep: string; unresolvedOperations: string[] };
export interface CollaborationConfirmInput { operationId: string; previewId: string; expectedContractHash: string; confirmed: true; consent?: { expiresAt: number; signature: string } }
export interface CollaborationSendInput { operationId: string; expectedRevision: number; contractHash: string; text: string }
export interface CollaborationStopInput { operationId: string; expectedRevision: number; expectedTurnId: string }
export interface CollaborationAnswerInput { operationId: string; expectedRevision: number; answers: Record<string, { answers: string[] }> }
export interface CollaborationVerifyInput { operationId: string; expectedRevision: number; accepted: boolean; evidenceRefs: string[] }
