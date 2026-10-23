import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { CollaborationConfirmInput, CollaborationPreview, CollaborationSnapshot } from "./conversation-types.js";

export function collaborationConsentPayload(threadId: string, input: CollaborationConfirmInput, expiresAt: number): Buffer {
  return Buffer.from(JSON.stringify(["workbench-collaboration-confirm-v1", threadId, input.operationId, input.previewId, input.expectedContractHash, expiresAt]));
}

export class CollaborationError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 409 | 503 = 409) { super(message); }
}
export interface CollaborationOperation {
  operationId: string; payloadHash: string; state: "pending" | "succeeded" | "unknown" | "failed";
  entityId: string; error?: string;
}
export interface CollaborationState extends CollaborationSnapshot {
  version: 1; previews: CollaborationPreview[]; operations: CollaborationOperation[];
}
export function collaborationHash(value: unknown): string {
  const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical) : v && typeof v === "object"
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => [k, canonical(n)])) : v;
  return createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(canonical(value))).digest("hex");
}
export function collaborationFields(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) throw new CollaborationError("协作请求格式无效", 400);
  return value as Record<string, unknown>;
}
export function collaborationId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{8,160}$/.test(value)) throw new CollaborationError("协作操作标识无效", 400);
}
/** 单服务持有的串行原子账本；原生执行与全文历史不在此调度。 */
export class ConversationCollaborationStore {
  #queue: Promise<unknown> = Promise.resolve();
  constructor(readonly file: string) {}
  async #read(): Promise<CollaborationState> {
    let raw: string;
    try { raw = await fs.readFile(this.file, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, tasks: [], messages: [], questions: [], previews: [], operations: [] }; throw error; }
    const data = JSON.parse(raw) as CollaborationState;
    if (!data || data.version !== 1 || [data.tasks, data.messages, data.questions, data.previews, data.operations].some(v => !Array.isArray(v)) ||
      data.tasks.some(t => !t || t.kind !== "independent" || typeof t.taskId !== "string" || !Number.isSafeInteger(t.revision) || !t.contract || typeof t.contractHash !== "string") ||
      data.messages.some(m => !m || typeof m.messageId !== "string" || typeof m.body !== "string") ||
      data.questions.some(q => !q || typeof q.questionId !== "string" || !q.origin) ||
      data.previews.some(p => !p || typeof p.previewId !== "string" || !p.contract) ||
      data.operations.some(o => !o || typeof o.operationId !== "string" || typeof o.payloadHash !== "string")) throw new CollaborationError("协作账本损坏，拒绝空记录覆盖", 503);
    if (data.previews.some(p => p.action !== undefined && !["create", "executor-handoff", "controller-handoff"].includes(p.action) ||
      p.action && p.action !== "create" && (!p.handoff || typeof p.handoff.sourceThreadId !== "string" || typeof p.handoff.sourceTurnId !== "string" || typeof p.handoff.stateHash !== "string" || typeof p.handoff.nativeHash !== "string" || !Array.isArray(p.handoff.files) || p.handoff.files.some(f => !f || typeof f.path !== "string" || f.sha256 !== null && typeof f.sha256 !== "string") || !Array.isArray(p.handoff.unresolvedOperations)) ||
      p.transfer && (typeof p.transfer.operationId !== "string" || !["starting", "unknown", "completed", "failed"].includes(p.transfer.state))) ||
      data.tasks.some(t => t.handoff && (typeof t.handoff.operationId !== "string" || !["starting", "unknown", "completed", "failed"].includes(t.handoff.state)) || t.history !== undefined && !Array.isArray(t.history))) throw new CollaborationError("协作交接账本损坏，拒绝覆盖", 503);
    for (const rows of [data.tasks.map(t => t.taskId), data.messages.map(m => m.messageId), data.questions.map(q => q.questionId), data.previews.map(p => p.previewId), data.operations.map(o => o.operationId)]) {
      if (new Set(rows).size !== rows.length) throw new CollaborationError("协作账本存在重复标识", 503);
    }
    return data;
  }
  async read(): Promise<CollaborationState> { await this.#queue; return this.#read(); }
  update<T>(change: (state: CollaborationState) => T): Promise<T> {
    const operation = this.#queue.then(async () => {
      const state = await this.#read(); const result = change(state);
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      await fs.writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
      await fs.rename(temporary, this.file);
      return structuredClone(result);
    });
    this.#queue = operation.then(() => {}, () => {});
    return operation;
  }
}
