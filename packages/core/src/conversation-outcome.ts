import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { CollaborationTask } from "./conversation-types.js";
import { CollaborationError, collaborationFields, collaborationHash, collaborationId } from "./conversation-collaboration-store.js";
import { saveProjectIntakeDraft, getProjectContent } from "./project-content-store.js";

export interface OutcomeNotes { summary: string; solved: string; lessons: string; limitations: string }
export interface OutcomeEvidence { reference: string; status: "verified" | "unverified"; sha256?: string; bytes?: number; reason?: string }
export interface ConversationOutcome {
  id: string; taskId: string; generation: number; contractHash: string; taskRevision: number;
  controllerThreadId: string; executorThreadId: string; turnId: string; projectId?: string; cwd: string;
  title: string; goal: string; result: string; notes: OutcomeNotes; evidence: OutcomeEvidence[];
  createdAt: string; reviewedAt: string; reviewTimeVerified: boolean; contentSha256: string; markdown: string; roadmapLine: string;
  status: "prepared" | "saved" | "unknown"; contentId: string; savedPath?: string; error?: string;
}
export interface OutcomePreview { outcome: ConversationOutcome; expiresAt: number }
type StoredOutcome = OutcomePreview & { operationId: string; operationIds?: string[]; inputHash: string };
const notesKeys = ["summary", "solved", "lessons", "limitations"] as const;
const protectedPath = /(?:^|[\\/])(?:\.env[^\\/]*|\.git|\.ssh|\.codex|\.claude|\.agents|[^\\/]*(?:credentials|secrets)[^\\/]*)(?:[\\/]|$)|\.(?:key|pem)$/i;
const within = (root: string, file: string) => { const relative = path.relative(root, file); return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative); };
const singleLine = (value: string) => value.replace(/[\r\n]+/g, " ").trim();
function eligible(task: CollaborationTask) {
  if (task.reviewState !== "accepted" || !task.execution?.verified || !task.executorThreadId || !task.currentTurnId || !["ended", "stopped", "blocked"].includes(task.executionState)) throw new CollaborationError("请先查看实际产物并完成结果核对");
}
function sameSource(record: ConversationOutcome, task: CollaborationTask) {
  eligible(task);
  if (record.taskId !== task.taskId || record.generation !== task.generation || record.contractHash !== task.contractHash || record.taskRevision !== task.revision || record.cwd !== task.cwd || record.projectId !== task.projectId || record.executorThreadId !== task.executorThreadId || record.turnId !== task.currentTurnId || record.controllerThreadId !== task.controllerThreadId) throw new CollaborationError("任务或结果已变化，请重新生成成果预览");
}
async function evidence(task: CollaborationTask): Promise<OutcomeEvidence[]> {
  const root = await fs.realpath(task.cwd);
  if (root !== task.cwd) throw new CollaborationError("任务目录已变化", 403);
  const result: OutcomeEvidence[] = [];
  for (const reference of task.evidenceRefs) {
    if (!path.isAbsolute(reference) || !within(root, reference) || protectedPath.test(reference)) {
      result.push({ reference, status: "unverified", reason: "仅保留引用；未获本项目文件读取范围" }); continue;
    }
    try {
      const before = await fs.lstat(reference);
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 32 * 1024 * 1024 || await fs.realpath(reference) !== reference) throw new Error("文件类型、大小或路径不适合本次核验");
      const bytes = await fs.readFile(reference), after = await fs.lstat(reference);
      if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.size !== after.size) throw new Error("读取期间文件变化");
      result.push({ reference, status: "verified", bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
    } catch (cause) { result.push({ reference, status: "unverified", reason: cause instanceof Error ? cause.message : String(cause) }); }
  }
  return result;
}
function render(record: Omit<ConversationOutcome, "contentSha256" | "markdown" | "roadmapLine">): { markdown: string; roadmapLine: string } {
  const overview = record.notes.summary || record.result;
  const refs = record.evidence.map(item => `- ${item.reference}：${item.status === "verified" ? `已核验文件，${item.bytes} 字节，SHA-256：${item.sha256}` : `待核实，${item.reason}`}`).join("\n") || "尚未登记文件证据。";
  const markdown = `# ${record.title}\n\n${overview}\n\n## 完成范围\n\n${record.goal}\n\n${record.notes.solved ? `解决的问题：${record.notes.solved}\n\n` : ""}执行回合已结束，用户已核对成果。文件核验仅确认下列文件的存在与内容指纹。交付、上传和公开发布尚未登记。\n\n## 结果与证据\n\n${record.result || "原会话未提供结果正文，以用户填写的说明和证据为准。"}\n\n${refs}\n\n## 经验与待办\n\n${record.notes.lessons || "尚未填写可复用经验。"}\n\n${record.notes.limitations || "尚未填写后续安排；未登记不表示没有待办。"}\n\n## 来源\n\n记录时间：${record.createdAt}\n\n核对时间：${record.reviewedAt}\n\n任务：${record.taskId}；执行轮次：${record.generation}\n\n主会话：${record.controllerThreadId}\n\n执行会话：${record.executorThreadId}；原生回合：${record.turnId}\n`;
  return { markdown, roadmapLine: `- ${singleLine(record.title)}：已核对；${singleLine(overview).slice(0, 160)}。详细记录：${record.id}。交付、上传与公开发布待登记。` };
}

/** 成果事实索引复用项目 content/items 成品及来源登记，不保存聊天全文。 */
export class ConversationOutcomeService {
  readonly #file: string;
  #queue: Promise<unknown> = Promise.resolve();
  constructor(appDataDir: string, readonly now = Date.now) { this.#file = path.join(appDataDir, "conversation-outcomes.json"); }
  async #read(): Promise<StoredOutcome[]> {
    let text: string;
    try { text = await fs.readFile(this.#file, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    const value: unknown = JSON.parse(text);
    if (!Array.isArray(value) || value.some(item => !item?.outcome || typeof item.operationId !== "string" || typeof item.inputHash !== "string" || typeof item.outcome.id !== "string" || collaborationHash(item.outcome.markdown) !== item.outcome.contentSha256 || !["prepared", "saved", "unknown"].includes(item.outcome.status)) || new Set(value.map(item => item.outcome.id)).size !== value.length) throw new CollaborationError("成果记录索引损坏，已保留原文件", 503);
    return value;
  }
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(work); this.#queue = result.then(() => {}, () => {}); return result;
  }
  async #write(records: StoredOutcome[]) {
    await fs.mkdir(path.dirname(this.#file), { recursive: true });
    const temporary = `${this.#file}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(records), { mode: 0o600 }); await fs.rename(temporary, this.#file);
  }
  prepare(task: CollaborationTask, value: { operationId: string; notes: OutcomeNotes }): Promise<OutcomePreview> {
    return this.#serial(async () => {
      eligible(task); collaborationFields(value, ["operationId", "notes"]); collaborationId(value.operationId); collaborationFields(value.notes, [...notesKeys]);
      if (notesKeys.some(key => typeof value.notes[key] !== "string" || value.notes[key].length > 12000) || !value.notes.summary.trim() && !task.result?.trim()) throw new CollaborationError("请填写成果说明，各项最多 12000 字符", 400);
      const records = await this.#read();
      const unresolved = records.find(item => item.outcome.taskId === task.taskId && item.outcome.generation === task.generation && item.outcome.status === "unknown");
      if (unresolved) { sameSource(unresolved.outcome, task); return unresolved; }
      const observed = await evidence(task), inputHash = collaborationHash({ task, notes: value.notes, evidence: observed });
      const old = records.find(item => item.operationId === value.operationId || item.operationIds?.includes(value.operationId));
      if (old) {
        if (old.inputHash !== inputHash) throw new CollaborationError("同一操作已绑定其他成果");
        if (old.outcome.status === "prepared" && old.expiresAt <= this.now()) { old.expiresAt = this.now() + 600000; await this.#write(records); }
        return old;
      }
      const same = records.find(item => item.inputHash === inputHash && (item.outcome.status === "saved" || item.expiresAt > this.now()));
      if (same) { same.operationIds = [...(same.operationIds ?? []), value.operationId]; await this.#write(records); return same; }
      const reviewedAt = (task as CollaborationTask & { reviewedAt?: string }).reviewedAt;
      const raw = { id: randomUUID(), taskId: task.taskId, generation: task.generation, contractHash: task.contractHash, taskRevision: task.revision,
        controllerThreadId: task.controllerThreadId, executorThreadId: task.executorThreadId!, turnId: task.currentTurnId!, projectId: task.projectId, cwd: task.cwd,
        title: task.contract.name, goal: task.contract.goal, result: task.result ?? "", notes: value.notes, evidence: observed, createdAt: new Date(this.now()).toISOString(), reviewedAt: reviewedAt ?? "待核实：旧任务未保存独立核对时间", reviewTimeVerified: Boolean(reviewedAt && Number.isFinite(Date.parse(reviewedAt))),
        status: "prepared" as const, contentId: randomUUID() };
      const text = render(raw), outcome: ConversationOutcome = { ...raw, ...text, contentSha256: collaborationHash(text.markdown) };
      const record = { outcome, operationId: value.operationId, inputHash, expiresAt: this.now() + 600000 };
      records.push(record); await this.#write(records); return record;
    });
  }
  save(task: CollaborationTask, value: { outcomeId: string; expectedHash: string; confirmed: true }): Promise<ConversationOutcome> {
    return this.#serial(async () => {
      collaborationFields(value, ["outcomeId", "expectedHash", "confirmed"]);
      const records = await this.#read(), stored = records.find(item => item.outcome.id === value.outcomeId);
      if (!stored || stored.outcome.contentSha256 !== value.expectedHash || value.confirmed !== true) throw new CollaborationError("请核对完整成果预览后确认保存", 403);
      const record = stored.outcome; sameSource(record, task);
      if (record.status === "saved") {
        const saved = await getProjectContent(record.cwd, record.contentId);
        if (collaborationHash(saved.text) !== record.contentSha256) throw new CollaborationError("项目文稿已变化，不会重新覆盖");
        return record;
      }
      const recovering = record.status === "unknown";
      if (!recovering && stored.expiresAt <= this.now()) throw new CollaborationError("成果预览已过期，请重新生成");
      if (!recovering && JSON.stringify(record.evidence) !== JSON.stringify(await evidence(task))) throw new CollaborationError("成果文件已变化，请重新核对后生成预览");
      record.status = "unknown"; await this.#write(records);
      try {
        const item = await saveProjectIntakeDraft(task.cwd, { id: record.contentId, title: record.title, text: record.markdown, expectedSha256: record.contentSha256,
          source: { threadId: record.executorThreadId, turnId: record.turnId } }, recovering);
        record.status = "saved"; record.savedPath = item.path; delete record.error; await this.#write(records); return record;
      } catch (cause) { record.error = cause instanceof Error ? cause.message : String(cause); await this.#write(records); throw cause; }
    });
  }
  async list(threadId: string): Promise<ConversationOutcome[]> {
    await this.#queue; return (await this.#read()).filter(item => item.outcome.controllerThreadId === threadId || item.outcome.executorThreadId === threadId).map(item => item.outcome);
  }
  async listForTasks(taskIds: string[]): Promise<ConversationOutcome[]> {
    await this.#queue; const ids = new Set(taskIds); return (await this.#read()).filter(item => ids.has(item.outcome.taskId)).map(item => item.outcome);
  }
}

export { outcomeReport } from "./conversation-outcome-format.js";
