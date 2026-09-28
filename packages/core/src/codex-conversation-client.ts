import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import readline from "node:readline";
import { resolveCodexBin } from "./codex-cli-provider.js";
import type { ConversationEvent } from "./conversation-types.js";

type RpcResponse = { id: number | string; result?: unknown; error?: { code?: number; message?: string } };
type RpcIncoming = RpcResponse & { method?: string; params?: Record<string, unknown> };

export class CodexConversationClient extends EventEmitter {
  #child?: ChildProcessWithoutNullStreams;
  #connecting?: Promise<void>;
  #nextId = 1;
  #pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  #approvals = new Map<string, { id: number | string; threadId?: string; method: string }>();
  #disposed = false;

  async connect(): Promise<void> {
    if (this.#connecting) return this.#connecting;
    if (this.#child && !this.#child.killed) return;
    if (this.#disposed) throw new Error("Codex 会话客户端已关闭");
    this.#connecting = this.#open();
    try { await this.#connecting; } finally { this.#connecting = undefined; }
  }

  async #open(): Promise<void> {
    const childEnv = { ...process.env };
    delete childEnv["TUYAN_SESSION_TOKEN"];
    const child = spawn(resolveCodexBin(), ["app-server", "--stdio"], { stdio: ["pipe", "pipe", "pipe"], env: childEnv });
    this.#child = child;
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      let message: RpcIncoming;
      try { message = JSON.parse(line) as RpcIncoming; } catch { return; }
      if (message.method && message.id !== undefined) {
        const requestId = String(message.id);
        this.#approvals.set(requestId, { id: message.id, threadId: message.params?.threadId as string | undefined, method: message.method });
        this.emit("event", { method: message.method, params: message.params ?? {}, requestId } satisfies ConversationEvent);
      } else if (message.method) {
        this.emit("event", { method: message.method, params: message.params ?? {} } satisfies ConversationEvent);
      } else if (message.id !== undefined) {
        const id = Number(message.id);
        const pending = this.#pending.get(id);
        if (!pending) return;
        this.#pending.delete(id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(`Codex ${message.error.code ?? "RPC"}: ${message.error.message ?? "请求失败"}`));
        else pending.resolve(message.result);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => this.emit("diagnostic", chunk.toString()));
    child.on("error", (error) => { if (this.#child === child) this.#fail(error); });
    child.on("exit", (code, signal) => {
      if (this.#child === child) this.#fail(new Error(`Codex app-server 已退出（${signal ?? code}）`));
    });
    try {
      await this.#requestRaw("initialize", {
        clientInfo: { name: "tuyan-conversation", version: "1.0.0" },
        capabilities: { experimentalApi: true }
      }, 30_000);
      this.#write({ method: "initialized" });
    } catch (error) {
      child.kill();
      this.#fail(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  #fail(error: Error): void {
    this.#child = undefined;
    for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.#pending.clear();
    this.#approvals.clear();
    this.emit("disconnect", error);
  }

  #write(message: object): void {
    if (!this.#child || this.#child.killed || !this.#child.stdin.writable) throw new Error("Codex app-server 未连接");
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #requestRaw<T>(method: string, params: object, timeoutMs: number): Promise<T> {
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new Error(`Codex ${method} 超时`)); }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      try { this.#write({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.#pending.delete(id); reject(error); }
    });
  }

  async request<T>(method: string, params: object = {}, timeoutMs = 120_000): Promise<T> {
    await this.connect();
    return this.#requestRaw<T>(method, params, timeoutMs);
  }

  respond(threadId: string, requestId: string, result: object): void {
    const approval = this.#approvals.get(requestId);
    if (!approval || approval.threadId !== threadId) throw new Error("审批请求不存在或不属于此会话");
    this.#approvals.delete(requestId);
    this.#write({ id: approval.id, result });
  }

  respondApproval(threadId: string, requestId: string, result: object): void {
    const method = this.#approvals.get(requestId)?.method;
    if (!method || ![
      "item/commandExecution/requestApproval", "item/fileChange/requestApproval",
      "item/permissions/requestApproval", "item/tool/requestUserInput",
      "applyPatchApproval", "execCommandApproval"
    ].includes(method)) throw new Error("未知审批请求，已拒绝提交");
    const value = result as Record<string, unknown>;
    if (method === "item/tool/requestUserInput") {
      if (!value.answers || typeof value.answers !== "object" || Array.isArray(value.answers)) throw new Error("用户输入回答格式无效");
    } else if (method === "item/permissions/requestApproval") {
      if (!value.permissions || typeof value.permissions !== "object" || Array.isArray(value.permissions)) throw new Error("权限审批格式无效");
    } else if (method === "applyPatchApproval" || method === "execCommandApproval") {
      if (!["approved", "approved_for_session", "abort"].includes(value.decision as string)) throw new Error("审批决定无效");
    } else if (!["accept", "acceptForSession", "decline", "cancel"].includes(value.decision as string)) {
      throw new Error("审批决定无效");
    }
    this.respond(threadId, requestId, result);
  }

  dispose(): void {
    this.#disposed = true;
    this.#child?.kill();
    this.#fail(new Error("Codex 会话客户端已关闭"));
  }
}
