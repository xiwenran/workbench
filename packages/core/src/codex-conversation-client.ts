import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import readline from "node:readline";
import { randomUUID } from "node:crypto";
import { resolveCodexBin } from "./codex-cli-provider.js";
import { stopOwnedProcess } from "./owned-process.js";
import type { ConversationEvent } from "./conversation-types.js";
import { spawnBundledCodexAppServer, type CodexRuntimeDescription } from "./codex-runtime.js";

type RpcResponse = { id: number | string; result?: unknown; error?: { code?: number; message?: string } };
type RpcIncoming = RpcResponse & { method?: string; params?: Record<string, unknown> };
export interface CodexPerformanceEvent {
  action: 'register' | 'exit' | 'turn';
  id: string;
  pid?: number;
  spawned?: number;
  status?: 'start' | 'end' | 'failed';
}

function withinRequested(granted: unknown, requested: unknown): boolean {
  if (granted === requested) return true;
  if (typeof granted === "boolean" && typeof requested === "boolean") return !granted && requested;
  if (Array.isArray(granted) && Array.isArray(requested)) return granted.every((entry) =>
    requested.some((allowed) => JSON.stringify(entry) === JSON.stringify(allowed)));
  if (!granted || !requested || typeof granted !== "object" || typeof requested !== "object" ||
      Array.isArray(granted) || Array.isArray(requested)) return false;
  return Object.entries(granted).every(([key, value]) => key in requested &&
    withinRequested(value, (requested as Record<string, unknown>)[key]));
}

function supportedMcpForm(schema: unknown): schema is { properties: Record<string, Record<string, unknown>>; required?: string[] } {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return false;
  const root = schema as Record<string, unknown>;
  if (root.type !== "object" || !root.properties || typeof root.properties !== "object" ||
      Array.isArray(root.properties) || Object.keys(root).some((key) => !["type", "properties", "required", "$schema"].includes(key))) return false;
  const fields = root.properties as Record<string, unknown>;
  if (root.required !== undefined && (!Array.isArray(root.required) ||
      root.required.some((key) => typeof key !== "string" || !(key in fields)))) return false;
  return Object.values(fields).every((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const field = raw as Record<string, unknown>;
    if (!["string", "boolean", "integer", "number"].includes(field.type as string) ||
        Object.keys(field).some((key) => !["type", "title", "description", "default", "enum", "oneOf",
          "minLength", "maxLength", "minimum", "maximum"].includes(key))) return false;
    if (field.enum !== undefined && (!Array.isArray(field.enum) || field.enum.some((choice) => typeof choice !== "string"))) return false;
    if (field.oneOf !== undefined && (!Array.isArray(field.oneOf) || field.oneOf.some((choice) =>
      !choice || typeof choice !== "object" || Array.isArray(choice) || typeof choice.const !== "string" ||
      Object.keys(choice).some((key) => !["const", "title"].includes(key))))) return false;
    if ((field.enum !== undefined || field.oneOf !== undefined || field.minLength !== undefined || field.maxLength !== undefined) &&
        field.type !== "string") return false;
    if ((field.minimum !== undefined || field.maximum !== undefined) &&
        field.type !== "integer" && field.type !== "number") return false;
    if (["minLength", "maxLength", "minimum", "maximum"].some((key) => field[key] != null &&
        (typeof field[key] !== "number" || !Number.isFinite(field[key])))) return false;
    return true;
  });
}

export class CodexRpcError extends Error {
  constructor(readonly code: number | undefined, readonly method: string, message: string) {
    super(`Codex ${code ?? "RPC"}: ${message}`);
  }
}

export class CodexConversationClient extends EventEmitter {
  performance?: (event: CodexPerformanceEvent) => void;
  #turns = new Map<string, { id: string; nativeId?: string }>();
  #performance(event: CodexPerformanceEvent) {
    try { this.performance?.(event); }
    catch { /* Diagnostics never affect RPC handling. */ }
  }
  constructor(public runtime?: CodexRuntimeDescription, readonly launchOptions: { getDeepSeekKey?: () => Promise<string | null>; deepseekCatalogPath?:string; beforeConnect?:()=>Promise<void>; resolveRuntime?:()=>Promise<CodexRuntimeDescription>; beforeRequest?:(method:string)=>Promise<void>; getWorkBuddyRuntime?:()=>Promise<{id:string;baseUrl:string;apiKey:string;catalogPath:string}> } = {}) { super(); }
  get connectionNonce(): string | undefined { return this.#connectionNonce; }
  get nativeProcessId(): number | undefined { return this.#child?.pid; }
  #child?: ChildProcessWithoutNullStreams;
  #connecting?: Promise<void>;
  #nextId = 1;
  #pending = new Map<number, { method: string; resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  #approvals = new Map<string, { id: number | string; threadId?: string; method: string; params: Record<string, unknown>; connectionNonce: string }>();
  #connectionNonce?: string;
  #disposed = false;
  #owned = new Set<ChildProcessWithoutNullStreams>();
  #stopping?: Promise<void>;

  async connect(): Promise<void> {
    if (this.#connecting) return this.#connecting;
    if (this.#child && !this.#child.killed) return;
    if (this.#disposed) throw new Error("Codex 会话客户端已关闭");
    this.#connecting = this.#open();
    try { await this.#connecting; } finally { this.#connecting = undefined; }
  }

  async #open(): Promise<void> {
    await this.launchOptions.beforeConnect?.();
    if (this.launchOptions.resolveRuntime) {
      const runtime = await this.launchOptions.resolveRuntime();
      if (!runtime) throw new Error('内置 Codex 运行资源不可用');
      this.runtime = runtime;
    }
    const childEnv = { ...process.env };
    delete childEnv["TUYAN_SESSION_TOKEN"];
    const deepseekApiKey = await this.launchOptions.getDeepSeekKey?.();
    const workbuddy = await this.launchOptions.getWorkBuddyRuntime?.();
    // 前面的等待期间可能已调用 dispose：此时不再启动新进程，避免关闭后残留引擎。
    if (this.#disposed) throw new Error("Codex 会话客户端已关闭");
    const child = this.runtime ? spawnBundledCodexAppServer(this.runtime, { ...(workbuddy ? { workbuddy } : {}), ...(deepseekApiKey ? { deepseekApiKey } : {}), ...(this.launchOptions.deepseekCatalogPath?{deepseekCatalogPath:this.launchOptions.deepseekCatalogPath}:{}) }) : spawn(resolveCodexBin(), ["app-server", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"], env: childEnv, detached: process.platform !== "win32", windowsHide: true
    });
    this.#owned.add(child);
    this.#child = child;
    const connectionNonce = randomUUID();
    this.#connectionNonce = connectionNonce;
    if (child.pid) this.#performance({ action: 'register', id: connectionNonce, pid: child.pid, spawned: Date.now() });
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      if (this.#child !== child) return;
      let message: RpcIncoming;
      try { message = JSON.parse(line) as RpcIncoming; } catch { return; }
      if (message.method && message.id !== undefined) {
        const requestId = String(message.id);
        this.#approvals.set(requestId, { id: message.id, threadId: message.params?.threadId as string | undefined,
          method: message.method, params: message.params ?? {}, connectionNonce });
        this.emit("event", { method: message.method, params: message.params ?? {}, requestId, connectionNonce } satisfies ConversationEvent);
      } else if (message.method) {
        if (message.method === 'turn/started' || message.method === 'turn/completed') {
          const key = String(message.params?.threadId ?? '');
          const tracked = this.#turns.get(key);
          const turn = message.params?.turn as { id?: unknown; status?: unknown } | undefined;
          if (tracked && typeof turn?.id === 'string') {
            if (message.method === 'turn/started' && !tracked.nativeId) tracked.nativeId = turn.id;
            if (message.method === 'turn/completed' && tracked.nativeId === turn.id) {
              this.#performance({ action: 'turn', id: tracked.id, status: turn.status === 'failed' ? 'failed' : 'end' });
              this.#turns.delete(key);
            }
          }
        }
        if (message.method === "serverRequest/resolved" && message.params?.requestId !== undefined) {
          this.#approvals.delete(String(message.params.requestId));
        }
        this.emit("event", { method: message.method, params: message.params ?? {}, connectionNonce } satisfies ConversationEvent);
      } else if (message.id !== undefined) {
        const id = Number(message.id);
        const pending = this.#pending.get(id);
        if (!pending) return;
        this.#pending.delete(id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new CodexRpcError(message.error.code, pending.method, message.error.message ?? "请求失败"));
        else pending.resolve(message.result);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => this.emit("diagnostic", chunk.toString()));
    child.on("error", (error) => { if (this.#child === child) this.#fail(error); });
    child.on("exit", (code, signal) => {
      this.#performance({ action: 'exit', id: connectionNonce });
      if (this.#child === child) this.#fail(new Error(`Codex app-server 已退出（${signal ?? code}）`));
      if (!this.#disposed) void stopOwnedProcess(child).then(() => this.#owned.delete(child), (error) => this.emit("diagnostic", String(error)));
    });
    try {
      await this.#requestRaw("initialize", {
        clientInfo: { name: "tuyan-conversation", version: "1.0.0" },
        capabilities: { experimentalApi: true }
      }, 30_000);
      this.#write({ method: "initialized" });
    } catch (error) {
      await stopOwnedProcess(child);
      this.#owned.delete(child);
      this.#fail(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  #fail(error: Error): void {
    if (this.#connectionNonce) this.#performance({ action: 'exit', id: this.#connectionNonce });
    for (const turn of this.#turns.values()) this.#performance({ action: 'turn', id: turn.id, status: 'failed' });
    this.#turns.clear();
    const oldNonce = this.#connectionNonce;
    if (oldNonce) for (const threadId of new Set([...this.#approvals.values()].map((entry) => entry.threadId).filter((id): id is string => !!id))) {
      this.emit("event", { method: "conversation/connectionLost", params: { threadId, connectionNonce: oldNonce },
        connectionNonce: oldNonce } satisfies ConversationEvent);
    }
    this.#child = undefined;
    this.#connectionNonce = undefined;
    for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.#pending.clear();
    this.#approvals.clear();
    this.emit("disconnect", error);
  }

  #write(message: object): void {
    if (!this.#child || this.#child.killed || !this.#child.stdin.writable) throw new Error("Codex app-server 未连接");
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #requestRaw<T>(method: string, params: object | null, timeoutMs: number): Promise<T> {
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new Error(`Codex ${method} 超时`)); }, timeoutMs);
      this.#pending.set(id, { method, resolve, reject, timer });
      try { this.#write({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.#pending.delete(id); reject(error); }
    });
  }

  async request<T>(method: string, params: object | null = {}, timeoutMs = 120_000): Promise<T> {
    const key = method === 'turn/start' ? String((params as { threadId?: unknown } | null)?.threadId ?? '') : undefined;
    const id = key !== undefined ? randomUUID() : undefined;
    if (id && this.#turns.size < 128) {
      const previous = this.#turns.get(key!);
      if (previous) this.#performance({ action: 'turn', id: previous.id, status: 'failed' });
      this.#turns.set(key!, { id });
      this.#performance({ action: 'turn', id, status: 'start' });
    }
    try {
      await this.connect();
      await this.launchOptions.beforeRequest?.(method);
      const result = await this.#requestRaw<T>(method, params, timeoutMs);
      const turn = (result as { turn?: { id?: unknown } } | null)?.turn;
      const tracked = key !== undefined ? this.#turns.get(key) : undefined;
      if (id && tracked?.id === id && typeof turn?.id === 'string') tracked.nativeId = turn.id;
      return result;
    } catch (error) {
      if (id && this.#turns.get(key!)?.id === id) {
        this.#turns.delete(key!);
        this.#performance({ action: 'turn', id, status: 'failed' });
      }
      throw error;
    }
  }

  respond(threadId: string, requestId: string, result: object, connectionNonce?: string): void {
    const approval = this.#approvals.get(requestId);
    if (!connectionNonce || !approval || approval.threadId !== threadId ||
        approval.connectionNonce !== connectionNonce || this.#connectionNonce !== connectionNonce) {
      throw new Error("审批请求不存在、连接已失效或不属于此会话");
    }
    this.#approvals.delete(requestId);
    this.#write({ id: approval.id, result });
  }

  respondApproval(threadId: string, requestId: string, result: object, connectionNonce?: string): void {
    const approval = this.#approvals.get(requestId);
    if (!connectionNonce || approval?.connectionNonce !== connectionNonce || this.#connectionNonce !== connectionNonce) {
      throw new Error("审批连接已失效，请重新查看请求");
    }
    const method = approval?.method;
    if (!method || ![
      "item/commandExecution/requestApproval", "item/fileChange/requestApproval",
      "item/permissions/requestApproval", "item/tool/requestUserInput",
      "applyPatchApproval", "execCommandApproval", "mcpServer/elicitation/request"
    ].includes(method)) throw new Error("未知审批请求，已拒绝提交");
    const value = result as Record<string, unknown>;
    if (method === "item/tool/requestUserInput") {
      if (!value.answers || typeof value.answers !== "object" || Array.isArray(value.answers)) throw new Error("用户输入回答格式无效");
      const questions = approval!.params.questions;
      if (!Array.isArray(questions)) throw new Error("原始问题不可用，拒绝提交");
      const byId = new Map(questions.filter((q): q is { id: string; options?: Array<{ label: string }>; isOther?: boolean } =>
        !!q && typeof q === "object" && typeof q.id === "string").map((q) => [q.id, q]));
      for (const [id, answer] of Object.entries(value.answers as Record<string, unknown>)) {
        const question = byId.get(id);
        if (!question || !answer || typeof answer !== "object" || !Array.isArray((answer as { answers?: unknown }).answers)) {
          throw new Error("回答不属于当前请求");
        }
        if ((answer as { answers: unknown[] }).answers.some((choice) => typeof choice !== "string" || choice.length > 10_000)) {
          throw new Error("回答内容格式无效");
        }
        const options = question.options;
        if (options?.length && !question.isOther && (answer as { answers: unknown[] }).answers.some((choice) =>
          typeof choice !== "string" || !options.some((option) => option.label === choice))) {
          throw new Error("回答不属于当前选项");
        }
      }
    } else if (method === "item/permissions/requestApproval") {
      if (!value.permissions || typeof value.permissions !== "object" || Array.isArray(value.permissions)) throw new Error("权限审批格式无效");
      const requested = approval!.params.permissions;
      if (!requested || typeof requested !== "object" || Array.isArray(requested)) throw new Error("原始权限范围不可用，拒绝提交");
      for (const [key, granted] of Object.entries(value.permissions as Record<string, unknown>)) {
        if (!(key in requested) || !withinRequested(granted, (requested as Record<string, unknown>)[key])) {
          throw new Error("权限超出当前请求范围");
        }
      }
      if (value.scope !== "turn") throw new Error("权限范围只允许当前回合");
    } else if (method === "mcpServer/elicitation/request") {
      if (!["accept", "decline", "cancel"].includes(value.action as string)) throw new Error("MCP 确认决定无效");
      if (value.action === "accept" && approval!.params.mode !== "form") throw new Error("此 MCP 请求类型暂不支持确认");
      if (value.action === "accept" && (!value.content || typeof value.content !== "object" || Array.isArray(value.content))) {
        throw new Error("MCP 回答格式无效");
      }
      const schema = approval!.params.requestedSchema;
      if (value.action === "accept") {
        if (!supportedMcpForm(schema)) throw new Error("MCP 表单包含暂不支持的约束，不能确认");
        const content = value.content as Record<string, unknown>;
        if (Object.keys(content).some((key) => !(key in schema.properties!)) ||
            schema.required?.some((key) => !(key in content))) throw new Error("MCP 回答字段与请求不符");
        for (const [key, answer] of Object.entries(content)) {
          const field = schema.properties[key]!;
          if (field.type === "string" && typeof answer !== "string" ||
              field.type === "boolean" && typeof answer !== "boolean" ||
              field.type === "integer" && !Number.isInteger(answer) ||
              field.type === "number" && (typeof answer !== "number" || !Number.isFinite(answer)) ||
              field.type === "array" && !Array.isArray(answer)) throw new Error("MCP 回答类型与请求不符");
          const choices = Array.isArray(field.enum) ? field.enum : Array.isArray(field.oneOf)
            ? field.oneOf.map((part) => (part as { const?: unknown }).const) : undefined;
          if (choices && !(Array.isArray(answer) ? answer.every((part) => choices.includes(part)) : choices.includes(answer))) {
            throw new Error("MCP 回答不属于请求选项");
          }
          if (typeof answer === "string" && (answer.length > 10_000 ||
              typeof field.minLength === "number" && answer.length < field.minLength ||
              typeof field.maxLength === "number" && answer.length > field.maxLength) ||
              typeof answer === "number" && (typeof field.minimum === "number" && answer < field.minimum ||
                typeof field.maximum === "number" && answer > field.maximum) ||
              Array.isArray(answer) && (typeof field.minItems === "number" && answer.length < field.minItems ||
                typeof field.maxItems === "number" && answer.length > field.maxItems)) {
            throw new Error("MCP 回答超出请求范围");
          }
        }
      }
    } else if (method === "applyPatchApproval" || method === "execCommandApproval") {
      if (!["approved", "approved_for_session", "abort"].includes(value.decision as string)) throw new Error("审批决定无效");
    } else if (!["accept", "acceptForSession", "decline", "cancel"].includes(value.decision as string)) {
      throw new Error("审批决定无效");
    }
    this.respond(threadId, requestId, result, connectionNonce);
  }

  async restart(): Promise<void> {
    if (this.#disposed) throw new Error("原生引擎已关闭");
    if (this.#connecting) await this.#connecting;
    const children = [...this.#owned];
    this.#fail(new Error("AI 服务连接已更新"));
    await Promise.all(children.map(stopOwnedProcess));
    for (const child of children) this.#owned.delete(child);
  }

  dispose(): Promise<void> {
    if (this.#stopping) return this.#stopping;
    this.#disposed = true;
    this.#fail(new Error("Codex 会话客户端已关闭"));
    // 先等在途连接结束（它会因已关闭而放弃启动或已登记子进程），再停止全部自有进程。
    return this.#stopping = (this.#connecting ?? Promise.resolve()).catch(() => undefined)
      .then(() => Promise.all([...this.#owned].map(stopOwnedProcess))).then(() => { this.#owned.clear(); });
  }
}
