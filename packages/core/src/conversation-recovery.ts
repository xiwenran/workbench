import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { CodexTurn } from "./conversation-types.js";

export type RecoveryEntry = {
  id: string;
  epoch: string;
  threadId: string;
  cwd: string;
  startedAt: string;
  processId?: number;
  turnId?: string;
  review?: boolean;
  stopped?: boolean;
};

export type RecoveryCandidate = {
  id: string;
  threadId: string;
  cwd: string;
  title: string;
  startedAt: string;
  state: "running" | "ready" | "review";
  reason: string;
};

export const recoveryText = "请从本会话已保存的进度接着处理上次中断的任务，先核对已完成的内容。若需要写文件、发布、上传、删除或执行其他有副作用的操作，先说明并等待本次明确授权。";
const conversationItems = new Set(["userMessage", "agentMessage", "reasoning", "plan"]);
export const recoveryMayHaveEffects = (type: unknown) => typeof type !== "string" || !conversationItems.has(type);

export function recoveryState(entry: RecoveryEntry, turn: CodexTurn | undefined, status: string | undefined): RecoveryCandidate["state"] | "done" {
  if (entry.stopped) return "done";
  if (!entry.turnId || turn?.id !== entry.turnId) return "review";
  if (turn.status === "completed") return "done";
  if (status === "active" && turn.status === "inProgress") return "running";
  if (entry.review || !["idle", "notLoaded"].includes(status ?? "") || !["interrupted", "inProgress"].includes(turn.status) ||
      !turn.items?.some(item => item.type === "userMessage") || turn.items.some(item => recoveryMayHaveEffects(item.type))) return "review";
  // A cold engine can report an unfinished rollout. Only the original engine's
  // confirmed exit rules out a second, concurrent execution of that turn.
  if (!entry.processId) return "review";
  try { process.kill(entry.processId, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return "ready"; }
  return "review";
}

export class ConversationRecoveryStore {
  #pending: Promise<unknown> = Promise.resolve();
  constructor(private readonly file: string) {}

  async #read(): Promise<RecoveryEntry[]> {
    let raw: string;
    try { raw = await fs.readFile(this.file, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows) || !rows.every(row => row && typeof row.id === "string" && typeof row.epoch === "string" &&
      typeof row.threadId === "string" && typeof row.cwd === "string" && typeof row.startedAt === "string" &&
      (row.processId === undefined || Number.isSafeInteger(row.processId) && row.processId > 0) &&
      (row.turnId === undefined || typeof row.turnId === "string"))) throw new Error("会话恢复记录格式异常，请检查本地数据。");
    return rows;
  }

  async list(): Promise<RecoveryEntry[]> { await this.#pending; return this.#read(); }

  async initialized(): Promise<boolean> {
    try { await fs.access(this.file); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }

  #update(change: (rows: RecoveryEntry[]) => RecoveryEntry[] | undefined): Promise<void> {
    const operation = this.#pending.then(async () => {
      const rows = change(await this.#read());
      if (!rows) return;
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      const handle = await fs.open(temporary, "wx", 0o600);
      try {
        try {
          await handle.writeFile(JSON.stringify(rows));
          await handle.sync();
        } finally { await handle.close(); }
        await fs.rename(temporary, this.file);
      } catch (error) {
        await fs.unlink(temporary).catch(() => {});
        throw error;
      }
    });
    this.#pending = operation.catch(() => {});
    return operation;
  }

  seed(entries: RecoveryEntry[]) {
    return this.#update(rows => [...rows, ...entries.filter(entry => !rows.some(row => row.threadId === entry.threadId))]);
  }

  start(entry: RecoveryEntry, expectedId?: string) {
    return this.#update(rows => {
      const old = rows.find(row => row.threadId === entry.threadId);
      if (expectedId && old?.id !== expectedId) throw new Error("恢复记录已变化，请重新查看。");
      return [...rows.filter(row => row.threadId !== entry.threadId), entry];
    });
  }

  change(id: string, update: (entry: RecoveryEntry) => RecoveryEntry | undefined) {
    return this.#update(rows => {
      const index = rows.findIndex(row => row.id === id);
      if (index < 0) return;
      const current = rows[index]!;
      const replacement = update(current);
      if (replacement === current) return;
      if (replacement) rows[index] = replacement;
      else rows.splice(index, 1);
      return rows;
    });
  }
}
