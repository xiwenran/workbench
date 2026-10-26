import { type StorageIdentity } from './windows-safe-io.js';
import type { KnowledgeConnection } from "./knowledge-library.js";
import type { ConversationLink, CodexThread } from "./conversation-types.js";
import type { KnowledgeSavePreview, KnowledgeSaveResult } from "./knowledge-save-service.js";

export type KnowledgeIngestDecision = "create" | "append" | "link_only" | "discard";
export type KnowledgeIngestEntryState = "pending" | "previewed" | "saving" | "saved" | "already_present" | "discarded" | "failed" | "unverified";
export interface KnowledgeIngestBinding { runId: string; projectId: string }
export interface KnowledgeIngestEntry { id: string; title: string; body: string; url: string | null; startLine: number; endLine: number; sha256: string }
export interface KnowledgeIngestReference { path: string; content: string; sha256: string }
export interface KnowledgeIngestContext {
  binding: KnowledgeIngestBinding;
  connection: KnowledgeConnection;
  inboxPath: string;
  inboxSha256: string;
  entries: KnowledgeIngestEntry[];
  references: KnowledgeIngestReference[];
}
export interface KnowledgeIngestFinalMessage { threadId: string; turnId: string; itemId: string; text: string }
export interface KnowledgeIngestProvider {
  startPreparation(input: KnowledgeIngestBinding & { cwd: string }): Promise<{ thread: CodexThread; link: ConversationLink }>;
  readFinalMessage(input: KnowledgeIngestBinding & { threadId: string }): Promise<KnowledgeIngestFinalMessage>;
}
export interface KnowledgeIngestSuggestion {
  entryId: string; decision: KnowledgeIngestDecision; targetPath: string; newContent: string;
  linkToPath: string; mocPath: string | null; reason: string;
}
export interface KnowledgeIngestOutcome {
  state: KnowledgeIngestEntryState; draftId?: string; result?: KnowledgeSaveResult;
  reason?: string; errorCode?: string; target?: string; moc?: { state: "saving" | "saved" | "already_present" | "failed" | "unverified"; result?: KnowledgeSaveResult; reason?: string };
}
export interface KnowledgeIngestRun {
  version: 1; id: string; projectId: string; createdAt: string;
  state: "prepared" | "suggesting" | "review" | "partial" | "completed" | "cancelled" | "stale";
  inboxPath: string; inboxSha256: string; referencePaths: string[]; entries: KnowledgeIngestEntry[];
  threadId?: string; message?: { turnId: string; itemId: string; sha256: string };
  suggestions?: KnowledgeIngestSuggestion[]; outcomes: Record<string, KnowledgeIngestOutcome>;
  inboxMark?: { state: "saving" | "saved" | "unverified"; beforeSha256: string; afterSha256: string; backupPath: string; entryIds: string[]; reason?: string };
}
export interface KnowledgeInboxMarkPreview { runId: string; previewId: string; previewHash: string; expiresAt: number; target: string; content: string; addedMarkers: string[]; backupPath: string }
export type KnowledgeIngestPreview = {
  runId: string; entryId: string; previewId: string; previewHash: string; expiresAt: number;
  status: "preview" | "already_present" | "discard"; reason?: string; save?: KnowledgeSavePreview;
};
export interface KnowledgeIngestSnapshotInput { projectId: string; inboxPath: string; referencePaths: string[] }
export interface KnowledgeIngestConfirmInput extends KnowledgeIngestBinding { entryId: string; previewId: string; expectedPreviewHash: string; confirmed: true }
export interface KnowledgeIngestFileIdentity extends StorageIdentity { parent: StorageIdentity; root: StorageIdentity }
export interface KnowledgeIngestStoredRun {
  run: KnowledgeIngestRun; context: KnowledgeIngestContext; inboxIdentity: KnowledgeIngestFileIdentity;
  referenceIdentities: Record<string, KnowledgeIngestFileIdentity>;
}
