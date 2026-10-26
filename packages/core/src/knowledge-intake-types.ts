import { type StorageIdentity } from './windows-safe-io.js';
import type { LarkCloudSource } from "./lark-document-types.js";
import type { KnowledgeConnection } from "./knowledge-library.js";
import type { CodexThread, ConversationLink } from "./conversation-types.js";
import type { ProjectContentItem } from "./project-content-store.js";

export const KNOWLEDGE_INTAKE_LIMITS = { references: 12, contextBytes: 128 * 1024, resultBytes: 256 * 1024 } as const;
export const INTAKE_SOURCE_TYPES = ["webpage", "wechat_article", "xhs_product", "pdf", "docx", "pptx", "github", "feishu_doc", "video_transcript", "ai_session", "manual", "unknown"] as const;
export const INTAKE_INTENTS = ["external_source", "ai_session", "project_fact", "content_draft", "published", "one_off", "unknown"] as const;
export const INTAKE_DESTINATIONS = ["obsidian", "feishu", "both", "none", "manual_review"] as const;
export const INTAKE_LAYERS = ["raw", "note", "compiled", "topic", "published", "none"] as const;
export const INTAKE_RAW_LEVELS = ["raw-lite", "raw-full", "none"] as const;
export const INTAKE_FEISHU_ACTIONS = ["none", "suggest_intake", "intake_ready"] as const;
export const INTAKE_TARGET_CONTRACT = [
  ["raw", "raw_note", "来源资料/"], ["note", "note", "资料页/"], ["note", "product_research", "来源资料/小红书商品/"],
  ["note", "idea", "想法库/"], ["note", "operation_learning", "操作/学习/"], ["note", "operation_work", "操作/工作/"],
  ["compiled", "cognition_experience", "认知/经验性/"], ["compiled", "decision", "决策/"], ["compiled", "engineering_project", "方案/工程项目/"],
  ["compiled", "content_product", "方案/内容产品/"], ["topic", "topic", "选题库/"], ["topic", "draft", "分享/草稿/"], ["published", "published", "分享/已发布/"]
] as const;
export interface KnowledgeIntakeBinding { projectId: string; runId: string }
export interface KnowledgeIntakeSnapshotInput {
  projectId: string; sourceText: string; sourceUrl: string | null; intent: string;
  requestFeishuSuggestion: boolean; referencePaths: string[];
}
export interface KnowledgeIntakeJudgment {
  intent_type: typeof INTAKE_INTENTS[number]; primary_destination: typeof INTAKE_DESTINATIONS[number];
  obsidian_layer: typeof INTAKE_LAYERS[number]; raw_level: typeof INTAKE_RAW_LEVELS[number];
  feishu_action: typeof INTAKE_FEISHU_ACTIONS[number]; needs_user_confirmation: boolean;
  should_reject_or_ask: boolean; decision_basis: string;
}
export interface KnowledgeIntakeResult {
  runId: string; inputSha256: string; sourceType: typeof INTAKE_SOURCE_TYPES[number]; title: string; summary: string;
  judgment: KnowledgeIntakeJudgment; targetDirectory: string; draftMarkdown: string;
  dedupe: { status: "not_checked" | "none_in_selected" | "possible" | "duplicate"; referencePaths: string[]; reason: string };
  associations: Array<{ referencePath: string; reason: string }>;
  feishuSuggestion: string; nextSteps: string[];
}
export interface KnowledgePreparationFinalMessage { threadId: string; turnId: string; itemId: string; text: string }
export interface KnowledgeIntakeRuleSource { path: string; sha256: string; bytes: number }
export interface KnowledgeIntakeRules { sources: KnowledgeIntakeRuleSource[]; judgmentPrompt: string }
export interface KnowledgeIntakeReference { path: string; content: string; sha256: string }
export interface KnowledgeUrlSource {
  kind: "public_url"; originalUrl: string; finalUrl: string; retrievedAt: string;
  title: string | null; body: string; sha256: string; responseSha256: string; missingFields: Array<"title">;
}
export interface KnowledgeIntakeContext {
  source?: KnowledgeUrlSource | LarkCloudSource;
  binding: KnowledgeIntakeBinding; inputSha256: string; sourceText: string; sourceUrl: string | null;
  intent: string; requestFeishuSuggestion: boolean; connection: KnowledgeConnection;
  references: KnowledgeIntakeReference[]; rules: KnowledgeIntakeRules;
}
export interface KnowledgeIntakeProvider {
  startPreparation(input: KnowledgeIntakeBinding & { cwd: string }): Promise<{ thread: CodexThread; link: ConversationLink }>;
  readFinalMessage(input: KnowledgeIntakeBinding & { threadId: string }): Promise<KnowledgePreparationFinalMessage>;
}
export interface KnowledgeIntakeRun {
  source?: KnowledgeUrlSource | LarkCloudSource;
  version: 1; id: string; projectId: string; createdAt: string;
  state: "prepared" | "suggesting" | "review" | "saved" | "stale" | "unverified";
  inputSha256: string; sourceText: string; sourceUrl: string | null; intent: string;
  requestFeishuSuggestion: boolean; referencePaths: string[]; threadId?: string;
  message?: { turnId: string; itemId: string; sha256: string };
  result?: KnowledgeIntakeResult; reviewHash?: string;
  savedDraft?: { id: string; expectedSha256: string; status: "saving" | "saved" | "unverified"; item?: ProjectContentItem; reason?: string };
}
export interface KnowledgeIntakeFileIdentity extends StorageIdentity { parent: StorageIdentity; root: StorageIdentity }
export interface KnowledgeIntakeStoredRun {
  run: KnowledgeIntakeRun; context: KnowledgeIntakeContext;
  projectIdentity: StorageIdentity; referenceIdentities: Record<string, KnowledgeIntakeFileIdentity>;
}
export interface KnowledgeIntakeSaveInput extends KnowledgeIntakeBinding { expectedReviewHash: string; confirmed: true }
export interface KnowledgeIntakeSaveResult { run: KnowledgeIntakeRun; draft: ProjectContentItem }
// API: snapshot(input), start(binding+cwd), review(binding+threadId), save(saveInput), list({projectId}), get(binding).
// inputSha256 is calculated only by the host from the frozen context; the model must echo it unchanged.
