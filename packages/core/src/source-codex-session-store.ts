import fs, { type FileHandle } from "node:fs/promises";
import { constants, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { SourceCodexListResult, SourceCodexPageResult, SourceCodexRecord, SourceCodexSession } from "./conversation-types.js";

const MAX_FILE = 64 * 1024 * 1024;
const MAX_LINE = 16 * 1024 * 1024;
const PAGE_BYTES = 1024 * 1024;
const PAGE_ITEMS = 30;
const TTL = 10 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class SourceCodexSessionError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 413 | 503 = 400) { super(message); }
}
type Entry = { source: SourceCodexSession; file: string; expires: number };
type Cursor = { kind: "list"; sources: SourceCodexSession[]; offset: number; expires: number } |
  { kind: "page"; sourceKey: string; revision: string; offset: number; expires: number; messageHashes: string[] };
function revision(stat: Stats): string {
  return createHash("sha256").update(`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`).digest("hex");
}
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function parse(line: string): Record<string, unknown> {
  try { return object(JSON.parse(line)); } catch { throw new SourceCodexSessionError("原记录含损坏的 JSON 行，无法完整读取"); }
}
function text(value: unknown): string {
  if (typeof value === "string") return value.replace(/data:[^;\s"]+;base64,[A-Za-z0-9+/=]+/gi, "[媒体内容不在此预览]")
    .replace(/[A-Za-z0-9+/=]{1024,}/g, "[媒体内容不在此预览]");
  if (Array.isArray(value)) return value.map((part) => {
    const item = object(part);
    return typeof item.text === "string" ? text(item.text) : ["input_image", "image"].includes(String(item.type)) ? "[图片记录，未读取媒体文件]" : "";
  }).filter(Boolean).join("\n");
  return "";
}

function publicMessage(payload: Record<string, unknown>): boolean {
  return (payload.channel === undefined || ["commentary", "final"].includes(String(payload.channel))) &&
    (payload.phase === undefined || ["commentary", "final_answer"].includes(String(payload.phase)));
}

function publicRecord(row: Record<string, unknown>, offset: number): SourceCodexRecord | undefined {
  const payload = object(row.payload);
  let type: SourceCodexRecord["type"] | undefined;
  let content = "";
  if (row.type === "response_item") {
    if (payload.type === "message") {
      if (!["user", "assistant"].includes(String(payload.role)) || !publicMessage(payload)) return;
      type = payload.role === "user" ? "userMessage" : "agentMessage";
      content = text(payload.content);
    } else if (["reasoning", "compaction"].includes(String(payload.type))) return;
    else if (["function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output"].includes(String(payload.type))) {
      const name = String(payload.name ?? "");
      type = /^mcp[_.]/.test(name) ? "mcpToolCall" : ["exec_command", "write_stdin", "shell", "shell_command"].includes(name) ? "commandExecution" : "unsupported";
      content = [text(payload.name), text(payload.arguments ?? payload.input ?? payload.output)].filter(Boolean).join("\n");
    } else if (payload.type === "image_generation_call") {
      type = "imageGeneration"; content = "图片生成记录；媒体内容未读取。";
    } else { type = "unsupported"; content = "此公开条目类型暂未支持。"; }
  } else if (row.type === "event_msg") {
    if (payload.type === "user_message" || payload.type === "agent_message") {
      if (!publicMessage(payload)) return;
      type = payload.type === "user_message" ? "userMessage" : "agentMessage"; content = text(payload.message);
    } else if (["exec_command_begin", "exec_command_end"].includes(String(payload.type))) {
      type = "commandExecution"; content = [text(payload.command), text(payload.aggregated_output)].filter(Boolean).join("\n");
    } else if (["mcp_tool_call_begin", "mcp_tool_call_end"].includes(String(payload.type))) {
      type = "mcpToolCall"; content = [text(object(payload.invocation).tool), text(object(payload.result).content)].filter(Boolean).join("\n");
    } else if (["image_generation", "image_generation_end"].includes(String(payload.type))) {
      type = "imageGeneration"; content = "图片生成记录；媒体内容未读取。";
    } else return;
  } else return;
  return { id: `source-${offset}`, type, text: content.slice(0, 16_384),
    ...(typeof row.timestamp === "string" ? { timestamp: row.timestamp } : {}),
    ...(content.length > 16_384 ? { truncated: true } : {}) };
}

/** 只访问来源 rollout；不启动来源引擎，也不读取身份、配置或数据库。 */
export class SourceCodexSessionStore {
  #entries = new Map<string, Entry>();
  #cursors = new Map<string, Cursor>();
  constructor(readonly home = path.join(os.homedir(), ".codex")) {}

  #prune(): void {
    for (const [key, value] of this.#entries) if (value.expires < Date.now()) this.#entries.delete(key);
    for (const [key, value] of this.#cursors) if (value.expires < Date.now()) this.#cursors.delete(key);
  }
  #cursor(value: Cursor): string {
    this.#prune();
    if (this.#cursors.size >= 1000) throw new SourceCodexSessionError("原记录分页过多，请稍后重试", 503);
    const key = randomUUID(); this.#cursors.set(key, value); return key;
  }
  #entry(key: string, expected: string): Entry {
    this.#prune();
    const entry = this.#entries.get(key);
    if (!entry) throw new SourceCodexSessionError("原记录选择已失效，请重新打开列表", 409);
    if (!expected || entry.source.revision !== expected) throw new SourceCodexSessionError("原记录版本不符，请重新选择", 409);
    return entry;
  }
  selection(key: string, expected: string): SourceCodexSession { return { ...this.#entry(key, expected).source }; }
  async #open(file: string): Promise<{ handle: FileHandle; stat: Stats }> {
    const relative = path.relative(this.home, file);
    const parts = relative.split(path.sep);
    if (relative.startsWith("..") || path.isAbsolute(relative) || !["sessions", "archived_sessions"].includes(parts[0]!) ||
        !/^rollout-.*\.jsonl$/.test(parts.at(-1)!)) throw new SourceCodexSessionError("原记录路径超出允许目录");
    if ((await fs.lstat(this.home)).isSymbolicLink()) throw new SourceCodexSessionError("来源 Home 不能是符号链接");
    const home = await fs.realpath(this.home);
    let current = this.home;
    for (const part of parts) {
      current = path.join(current, part);
      if ((await fs.lstat(current)).isSymbolicLink()) throw new SourceCodexSessionError("原记录路径不能包含符号链接");
    }
    const real = await fs.realpath(file);
    if (!real.startsWith(home + path.sep)) throw new SourceCodexSessionError("原记录路径超出允许目录");
    const before = await fs.lstat(file);
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (before.dev !== stat.dev || before.ino !== stat.ino) throw new SourceCodexSessionError("原记录在打开期间发生变化", 409);
      if (!stat.isFile()) throw new SourceCodexSessionError("原记录必须是普通文件");
      if (stat.size > MAX_FILE) throw new SourceCodexSessionError("原记录超过 64 MiB，请使用原客户端查看", 413);
      return { handle, stat };
    } catch (error) { await handle.close(); throw error; }
  }
  async #line(handle: FileHandle, offset: number, size: number): Promise<{ line: string; bytes: Buffer; next: number; complete: boolean }> {
    const chunks: Buffer[] = []; let length = 0;
    while (offset + length < size) {
      const buffer = Buffer.alloc(Math.min(64 * 1024, size - offset - length));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset + length);
      if (!bytesRead) throw new SourceCodexSessionError("原记录在读取期间发生变化", 409);
      const end = buffer.subarray(0, bytesRead).indexOf(10);
      const piece = buffer.subarray(0, end < 0 ? bytesRead : end);
      chunks.push(piece); length += piece.length;
      if (length > MAX_LINE) throw new SourceCodexSessionError("原记录单行超过 16 MiB，暂不能读取", 413);
      if (end >= 0) { const bytes = Buffer.concat([...chunks, Buffer.from("\n")]); return { line: bytes.subarray(0, -1).toString("utf8"), bytes, next: offset + length + 1, complete: true }; }
    }
    const bytes = Buffer.concat(chunks); return { line: bytes.toString("utf8"), bytes, next: size, complete: false };
  }
  async #meta(handle: FileHandle, stat: Stats): Promise<{ id: string; cwd: string; timestamp: string }> {
    const first = await this.#line(handle, 0, stat.size);
    if (!first.complete) throw new SourceCodexSessionError("原记录首行未完成");
    const row = parse(first.line); const meta = object(row.payload);
    if (row.type !== "session_meta" || typeof meta.id !== "string" || !UUID.test(meta.id) ||
        typeof meta.cwd !== "string" || !path.isAbsolute(meta.cwd) || typeof meta.timestamp !== "string" ||
        !Number.isFinite(Date.parse(meta.timestamp))) throw new SourceCodexSessionError("原记录会话元数据无效");
    return { id: meta.id, cwd: meta.cwd, timestamp: meta.timestamp };
  }
  async #validate(entry: Entry, handle: FileHandle, stat: Stats): Promise<void> {
    if (revision(stat) !== entry.source.revision) throw new SourceCodexSessionError("原记录已变化，请重新打开列表", 409);
    const meta = await this.#meta(handle, stat);
    if (meta.id !== entry.source.threadId || meta.cwd !== entry.source.cwd) throw new SourceCodexSessionError("原记录身份或目录不匹配", 409);
  }

  async #titles(warnings: string[]): Promise<Map<string, string>> {
    const titles = new Map<string, string>(); let handle: FileHandle | undefined;
    try {
      if ((await fs.lstat(this.home)).isSymbolicLink()) throw new Error("来源 Home 不能是符号链接");
      const file = path.join(this.home, "session_index.jsonl");
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("名称索引必须是普通文件");
      handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      const buffer = Buffer.alloc(Math.min(stat.size, 4 * 1024 * 1024));
      const start = stat.size - buffer.length;
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      let lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
      if (start) { lines = lines.slice(1); warnings.push("名称索引仅读取最近 4 MiB，部分名称可能使用默认标签。"); }
      if (lines.length > 4000) warnings.push("名称索引仅读取最近 4000 行。");
      for (const line of lines.slice(-4000).reverse()) {
        if (!line.trim()) continue;
        if (line.length > 16_384) { warnings.push("部分名称索引行超过 16 KiB，已使用默认标签。"); continue; }
        let row: Record<string, unknown>;
        try { row = object(JSON.parse(line)); } catch { warnings.push("部分名称索引行损坏，已使用默认标签。"); continue; }
        if (typeof row.id === "string" && UUID.test(row.id) && typeof row.thread_name === "string" && row.thread_name.trim() && !titles.has(row.id)) {
          titles.set(row.id, row.thread_name.slice(0, 512));
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnings.push("名称索引不可读取，已使用默认标签。");
    } finally { await handle?.close(); }
    return titles;
  }

  async list(cursor?: string): Promise<SourceCodexListResult> {
    this.#prune();
    if (cursor) {
      const page = this.#cursors.get(cursor);
      if (!page || page.kind !== "list") throw new SourceCodexSessionError("列表分页已失效，请重新打开", 409);
      const end = page.offset + PAGE_ITEMS;
      return { sources: page.sources.slice(page.offset, end), warnings: [], nextCursor: end < page.sources.length ?
        this.#cursor({ ...page, offset: end }) : null };
    }
    const candidates: string[] = []; const warnings: string[] = []; let inspected = 0;
    const walk = async (directory: string, depth: number): Promise<void> => {
      if (depth > 4 || inspected >= 4000 || candidates.length >= 200) return;
      let dir;
      try {
        const stat = await fs.lstat(directory);
        if (stat.isSymbolicLink() || !stat.isDirectory()) { warnings.push("部分来源目录不是普通目录或包含符号链接，未读取。"); return; }
        dir = await fs.opendir(directory);
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && depth === 0) return;
        warnings.push("部分来源目录不可读取。"); return;
      }
      const entries = [];
      for await (const entry of dir) { inspected++; entries.push(entry); if (inspected >= 4000) break; }
      entries.sort((a, b) => b.name.localeCompare(a.name));
      for (const entry of entries) {
        if (candidates.length >= 200) break;
        const file = path.join(directory, entry.name);
        if (entry.isDirectory() && /^\d{2,4}$/.test(entry.name)) await walk(file, depth + 1);
        else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) candidates.push(file);
      }
    };
    // 来源缺失是明确错误，不把不存在的 Home 静默解释为空历史。
    try {
      const home = await fs.lstat(this.home);
      if (home.isSymbolicLink()) throw new SourceCodexSessionError("来源 Home 不能是符号链接");
      if (!home.isDirectory()) throw new Error("不是目录");
    }
    catch (error) { if (error instanceof SourceCodexSessionError) throw error; throw new SourceCodexSessionError("默认 Codex 原记录目录不存在或不可读取", 404); }
    const titles = await this.#titles(warnings);
    await walk(path.join(this.home, "sessions"), 0);
    await walk(path.join(this.home, "archived_sessions"), 0);
    if (inspected >= 4000 || candidates.length >= 200) warnings.push("本次仅发现有界范围内的记录，列表不是全部历史。");
    const sources: SourceCodexSession[] = [];
    if (this.#entries.size + candidates.length > 5000) throw new SourceCodexSessionError("来源选择过多，请稍后重试", 503);
    for (const file of candidates) {
      let handle: FileHandle | undefined;
      try {
        const opened = await this.#open(file); handle = opened.handle;
        const meta = await this.#meta(handle, opened.stat);
        const source: SourceCodexSession = { sourceKey: randomUUID(), threadId: meta.id, cwd: meta.cwd,
          title: titles.get(meta.id) ?? `${path.basename(meta.cwd)} · ${meta.timestamp.slice(0, 10)} · ${meta.id.slice(0, 8)}`, createdAt: meta.timestamp, updatedAt: opened.stat.mtime.toISOString(),
          archived: path.relative(this.home, file).startsWith("archived_sessions"), revision: revision(opened.stat) };
        this.#entries.set(source.sourceKey, { source, file, expires: Date.now() + TTL }); sources.push(source);
      } catch (error) { warnings.push(error instanceof Error ? error.message : "部分原记录无法读取"); }
      finally { await handle?.close(); }
    }
    sources.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { sources: sources.slice(0, PAGE_ITEMS), warnings: [...new Set(warnings)], nextCursor: sources.length > PAGE_ITEMS ?
      this.#cursor({ kind: "list", sources, offset: PAGE_ITEMS, expires: Date.now() + TTL }) : null };
  }

  async readPage(sourceKey: string, expected: string, cursor?: string): Promise<SourceCodexPageResult> {
    const entry = this.#entry(sourceKey, expected);
    let offset = 0; let messageHashes = new Set<string>();
    if (cursor) {
      const page = this.#cursors.get(cursor);
      if (!page || page.kind !== "page" || page.sourceKey !== sourceKey || page.revision !== expected) {
        throw new SourceCodexSessionError("原记录分页不属于当前选择或已失效", 409);
      }
      offset = page.offset;
      messageHashes = new Set(page.messageHashes);
    }
    const { handle, stat } = await this.#open(entry.file);
    try {
      await this.#validate(entry, handle, stat);
      const items: SourceCodexRecord[] = []; const warnings: string[] = []; const begin = offset;
      while (offset < stat.size && items.length < PAGE_ITEMS && offset - begin < PAGE_BYTES) {
        const line = await this.#line(handle, offset, stat.size);
        if (!line.complete) { warnings.push("末行尚未完成，未展示该行；来源可能仍在写入。"); offset = stat.size; break; }
        const row = line.line.trim() ? parse(line.line) : {};
        if (row.type === "event_msg" && ["task_started", "turn_started"].includes(String(object(row.payload).type))) messageHashes.clear();
        const record = publicRecord(row, offset);
        offset = line.next;
        if (record) {
          if (record.type === "userMessage" || record.type === "agentMessage") {
            const key = createHash("sha256").update(`${record.type}:${record.text.replace(/\[图片记录，未读取媒体文件\]/g, "").trim()}`).digest("hex");
            if (messageHashes.has(key)) continue;
            if (messageHashes.size >= 200) messageHashes.delete(messageHashes.values().next().value!);
            messageHashes.add(key);
          }
          items.push(record); if (record.type === "unsupported") warnings.push("存在暂未支持的公开条目；此页不是完整还原。");
        }
      }
      if (revision(await handle.stat()) !== expected) throw new SourceCodexSessionError("原记录在读取期间发生变化，请重新选择", 409);
      return { source: entry.source, items, warnings: [...new Set(warnings)], readOnly: true, nextCursor: offset < stat.size ?
        this.#cursor({ kind: "page", sourceKey, revision: expected, offset, messageHashes: [...messageHashes], expires: Date.now() + TTL }) : null };
    } finally { await handle.close(); }
  }

  /** 仅从已归属的目标日志补充公开文字，不生成原生执行条目或修改日志。 */
  async readImportedTextTurns(file: string, owner: { threadId: string; cwd: string; sourceThreadId: string; sourceCwd: string; importedAt: string },
    turnIds: string[]): Promise<Map<string, { records: SourceCodexRecord[]; warnings: string[] }>> {
    if (!UUID.test(owner.threadId) || !UUID.test(owner.sourceThreadId) || !Number.isFinite(Date.parse(owner.importedAt)) || !path.basename(file).endsWith(`${owner.threadId}.jsonl`) ||
        path.relative(this.home, file).split(path.sep)[0] !== "sessions") {
      throw new SourceCodexSessionError("导入历史的目标路径或身份不匹配", 409);
    }
    const requested = new Set(turnIds);
    const result = new Map([...requested].map((id) => [id, { records: [] as SourceCodexRecord[],
      warnings: ["从目标原生日志补充公开文字；工具和图片记录未完整还原。"] }]));
    const { handle, stat } = await this.#open(file);
    try {
      const first = await this.#line(handle, 0, stat.size);
      const row = parse(first.line); const meta = object(row.payload);
      if (!first.complete || row.type !== "session_meta" || meta.id !== owner.threadId || meta.cwd !== owner.cwd ||
          meta.forked_from_id !== owner.sourceThreadId) throw new SourceCodexSessionError("导入历史的目标或来源身份不匹配", 409);
      let offset = first.next; let current: string | undefined; let total = 0;
      const completed = new Set<string>();
      const laterTurns = new Set<string>();
      while (offset < stat.size) {
        const line = await this.#line(handle, offset, stat.size);
        if (!line.complete) throw new SourceCodexSessionError("目标日志末行未完成，请稍后重新读取", 409);
        const entry = line.line.trim() ? parse(line.line) : {}; const payload = object(entry.payload);
        if (entry.type === "session_meta" && !((payload.id === owner.sourceThreadId && payload.cwd === owner.sourceCwd) ||
            (payload.id === owner.threadId && payload.cwd === owner.cwd && payload.forked_from_id === owner.sourceThreadId))) {
          throw new SourceCodexSessionError("导入历史的来源元数据不匹配", 409);
        }
        if (entry.type === "event_msg" && ["task_started", "turn_started"].includes(String(payload.type))) {
          current = typeof payload.turn_id === "string" ? payload.turn_id : undefined;
          if (current && requested.has(current)) {
            if (typeof entry.timestamp !== "string" || !Number.isFinite(Date.parse(entry.timestamp))) {
              throw new SourceCodexSessionError("目标历史回合时间无法核对", 409);
            }
            if (Date.parse(entry.timestamp) > Date.parse(owner.importedAt)) laterTurns.add(current);
          }
        }
        const bucket = current && !laterTurns.has(current) ? result.get(current) : undefined;
        if (bucket && entry.type === "response_item") {
          const record = publicRecord(entry, offset);
          if (record && (record.type === "userMessage" || record.type === "agentMessage")) {
            if (bucket.records.length < 100 && total < 800) {
              bucket.records.push({ ...record, id: `imported-log-${offset}` }); total++;
              if (record.truncated) bucket.warnings.push("部分公开文字超过 16 Ki 字符，已明确截断。");
            } else bucket.warnings.push("公开文字条目达到读取上限，此回合未完整展示。");
          }
        }
        if (entry.type === "event_msg" && ["task_complete", "task_completed", "turn_complete", "turn_completed"].includes(String(payload.type))) {
          if (current && payload.turn_id === current) completed.add(current);
          current = undefined;
        }
        offset = line.next;
      }
      if (revision(await handle.stat()) !== revision(stat) || revision(await fs.stat(file)) !== revision(stat)) {
        throw new SourceCodexSessionError("目标日志在读取期间发生变化，请重新读取", 409);
      }
      for (const [id, bucket] of result) {
        if (laterTurns.has(id)) { result.delete(id); continue; }
        if (!completed.has(id)) throw new SourceCodexSessionError("目标日志中的历史回合未完成或无法匹配", 409);
        bucket.warnings = [...new Set(bucket.warnings)];
      }
      return result;
    } finally { await handle.close(); }
  }

  /** 冷启动时原生分页可能把没有终态的回合显示为 interrupted。 */
  async unfinishedTurnStartedAt(file: string, owner: { threadId: string; cwd: string; turnId: string }): Promise<string | undefined> {
    if (!UUID.test(owner.threadId) || !path.basename(file).endsWith(`${owner.threadId}.jsonl`) ||
        path.relative(this.home, file).split(path.sep)[0] !== "sessions") return undefined;
    const { handle, stat } = await this.#open(file);
    try {
      const first = await this.#line(handle, 0, stat.size);
      const meta = parse(first.line);
      const session = object(meta.payload);
      if (!first.complete || meta.type !== "session_meta" || session.id !== owner.threadId || session.cwd !== owner.cwd) return undefined;
      let startedAt: string | undefined;
      let offset = first.next;
      while (offset < stat.size) {
        const line = await this.#line(handle, offset, stat.size);
        if (!line.complete) return undefined;
        offset = line.next;
        const row = parse(line.line);
        if (row.type !== "event_msg") continue;
        const payload = object(row.payload);
        if (["task_started", "turn_started"].includes(String(payload.type))) {
          startedAt = payload.turn_id === owner.turnId && typeof row.timestamp === "string" && Number.isFinite(Date.parse(row.timestamp))
            ? row.timestamp : undefined;
        }
        if (["task_complete", "task_completed", "turn_complete", "turn_completed", "turn_aborted", "task_interrupted", "task_failed"].includes(String(payload.type)) &&
            (payload.turn_id === owner.turnId || payload.turn_id == null)) startedAt = undefined;
      }
      return startedAt;
    } finally { await handle.close(); }
  }

  async withSnapshot<T>(sourceKey: string, expected: string, temporaryRoot: string,
    consume: (snapshot: { path: string; source: SourceCodexSession; sha256: string; originalHistoryMode: "legacy" | "paginated" }) => Promise<T>): Promise<T> {
    const entry = this.#entry(sourceKey, expected);
    const { handle, stat } = await this.#open(entry.file);
    let directory: string | undefined; let output: FileHandle | undefined;
    try {
      await this.#validate(entry, handle, stat);
      await fs.mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
      directory = await fs.mkdtemp(path.join(temporaryRoot, "import-"));
      const snapshot = path.join(directory, "source.jsonl");
      output = await fs.open(snapshot, "wx", 0o600);
      const hash = createHash("sha256"); let offset = 0; let completed = false; let lastStarted: string | undefined;
      let originalHistoryMode: "legacy" | "paginated" = "legacy";
      const active = new Set<string>();
      while (offset < stat.size) {
        const line = await this.#line(handle, offset, stat.size);
        if (!line.complete) throw new SourceCodexSessionError("来源末行未完成，暂不能导入", 409);
        const row = parse(line.line); const payload = object(row.payload);
        if (completed && ((row.type === "response_item" && payload.type === "message" && payload.role === "user") ||
            (row.type === "event_msg" && payload.type === "user_message"))) completed = false;
        if (row.type === "event_msg" && ["task_started", "turn_started"].includes(String(payload.type))) {
          if (typeof payload.turn_id !== "string" || !payload.turn_id) throw new SourceCodexSessionError("来源回合身份缺失，暂不能导入", 409);
          active.add(payload.turn_id); lastStarted = payload.turn_id; completed = false;
        }
        if (row.type === "event_msg" && ["task_complete", "task_completed", "turn_complete", "turn_completed"].includes(String(payload.type))) {
          if (typeof payload.turn_id !== "string" || payload.turn_id !== lastStarted || !active.has(payload.turn_id)) {
            throw new SourceCodexSessionError("来源回合结束记录无法匹配，暂不能导入", 409);
          }
          active.delete(payload.turn_id); completed = true;
        }
        if (row.type === "event_msg" && ["turn_aborted", "task_interrupted", "task_failed"].includes(String(payload.type))) completed = false;
        hash.update(line.bytes);
        let snapshotBytes = line.bytes;
        if (offset === 0) {
          if (payload.history_mode !== undefined && payload.history_mode !== "legacy" && payload.history_mode !== "paginated") {
            throw new SourceCodexSessionError("来源历史模式暂未支持，无法按日志导入", 409);
          }
          originalHistoryMode = payload.history_mode === "paginated" ? "paginated" : "legacy";
          // 仅适配自产副本首行的读取模式；来源哈希按原字节计算，正文和其他元数据保留。
          if (originalHistoryMode === "paginated") snapshotBytes = Buffer.from(JSON.stringify({ ...row,
            payload: { ...payload, history_mode: "legacy" } }) + "\n");
        }
        await output.writeFile(snapshotBytes); offset = line.next;
      }
      if (active.size || !completed) throw new SourceCodexSessionError("来源最后回合未完成，请在原入口完成后再导入", 409);
      if (revision(await handle.stat()) !== expected || revision((await fs.stat(entry.file))) !== expected) {
        throw new SourceCodexSessionError("来源在快照期间发生变化，请重新选择", 409);
      }
      await output.close(); output = undefined;
      return await consume({ path: snapshot, source: entry.source, sha256: hash.digest("hex"), originalHistoryMode });
    } finally {
      await handle.close(); await output?.close();
      // 仅清理本调用以随机目录和 wx 创建的临时副本，不触及来源。
      if (directory) { await fs.unlink(path.join(directory, "source.jsonl")).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; }); await fs.rmdir(directory); }
    }
  }
}
