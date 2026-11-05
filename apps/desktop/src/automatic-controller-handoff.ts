import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { DesktopCollaborationConsent } from "./collaboration-consent.js";
import type { CollaborationPreview, CollaborationSnapshot, CollaborationConfirmResult, ConversationReadResult } from "../../../packages/core/src/conversation-types.js";

export interface AutomaticHandoffRequest {
  action: "controller-handoff";
  operationId: string;
  sourceThreadId: string;
  sourceTurnId: string;
  projectId: string;
  cwd: string;
  summary: string;
  nextStep: string;
  unresolvedOperations: string[];
  expiresAt: number;
  cancelled?: boolean;
}
type Authorization = AutomaticHandoffRequest;
interface RecordEntry {
  request: Authorization;
  fingerprint: string;
  phase: "registered" | "preparing" | "prepared" | "attempted" | "completed" | "stopped";
  previewId?: string;
  result?: CollaborationConfirmResult;
  error?: string;
}
interface Options {
  appData: string;
  consent: DesktopCollaborationConsent;
  authorize(request: Readonly<AutomaticHandoffRequest>): Promise<boolean>;
  session(): { origin: string; token: string } | undefined;
  fetch?: typeof fetch;
  onError?(error: Error): void;
}
const id = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const text = (value: unknown, max: number): value is string => typeof value === "string" && !!value.trim() && value.length <= max;
function authorization(value: unknown): Authorization {
  const a = value as Authorization;
  const fields = ["action", "operationId", "sourceThreadId", "sourceTurnId", "projectId", "cwd", "summary", "nextStep", "unresolvedOperations", "expiresAt", "cancelled"];
  if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(k => !fields.includes(k)) ||
    a.action !== "controller-handoff" || !/^[a-zA-Z0-9_-]{8,128}$/.test(a.operationId) || ![a.operationId, a.sourceThreadId, a.sourceTurnId, a.projectId].every(id) ||
    !text(a.cwd, 4096) || !path.isAbsolute(a.cwd) || path.resolve(a.cwd) !== a.cwd ||
    !text(a.summary, 12000) || !text(a.nextStep, 12000) || !Array.isArray(a.unresolvedOperations) ||
    a.unresolvedOperations.length > 20 || a.unresolvedOperations.some(v => !text(v, 4096)) ||
    !Number.isSafeInteger(a.expiresAt) || (a.cancelled !== undefined && typeof a.cancelled !== "boolean")) throw new Error("自动移交授权格式无效");
  return a;
}
function matches(preview: CollaborationPreview, a: Authorization, prepareId: string): boolean {
  const h = preview.handoff;
  return preview.action === "controller-handoff" && preview.operationId === prepareId && preview.controllerThreadId === a.sourceThreadId &&
    preview.projectId === a.projectId && preview.cwd === a.cwd && !preview.intentId && !preview.cancelled && !preview.consumedBy &&
    preview.expiresAt > Date.now() && !!h && h.sourceThreadId === a.sourceThreadId && h.sourceTurnId === a.sourceTurnId &&
    h.summary === a.summary && h.nextStep === a.nextStep && JSON.stringify(h.unresolvedOperations) === JSON.stringify(a.unresolvedOperations);
}
function record(value: unknown, name: string): RecordEntry {
  const entry = value as RecordEntry;
  if (!entry || typeof entry !== "object" || !/^[a-f0-9]{64}$/.test(entry.fingerprint) ||
    !["registered", "preparing", "prepared", "attempted", "completed", "stopped"].includes(entry.phase)) throw new Error("自动移交回执无效");
  authorization(entry.request);
  if (name !== `operation-${entry.request.operationId}.json` ||
    ["prepared", "attempted", "completed"].includes(entry.phase) && !id(entry.previewId)) throw new Error("自动移交回执归属无效");
  return entry;
}

/** 文件只登记请求；本人原生确认及当前服务绑定仅保存在宿主内存。 */
export class AutomaticControllerHandoff {
  readonly directory: string;
  readonly requestPath: string;
  readonly #options: Options;
  #busy = false;
  #stopped = false;
  #timer?: ReturnType<typeof setInterval>;
  readonly #approved = new Map<string, { origin: string; token: string }>();
  constructor(options: Options) {
    this.#options = options;
    this.directory = path.join(options.appData, "automatic-controller-handoff");
    this.requestPath = path.join(this.directory, "request.json");
  }
  start(): void {
    if (this.#timer || this.#stopped) return;
    this.#timer = setInterval(() => { void this.tick(); }, 1000);
    this.#timer.unref();
    void this.tick();
  }
  stop(): void { this.#stopped = true; this.#approved.clear(); clearInterval(this.#timer); this.#timer = undefined; }
  async #directory(): Promise<void> {
    if (!process.getuid) throw new Error("自动移交本机授权暂不支持此系统");
    if (await fs.realpath(this.#options.appData) !== this.#options.appData) throw new Error("应用数据目录不是原路径");
    await fs.mkdir(this.directory, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    const s = await fs.lstat(this.directory);
    if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid() || (s.mode & 0o077) || await fs.realpath(this.directory) !== this.directory) throw new Error("自动移交目录权限无效");
  }
  async #read(file: string): Promise<{ value: unknown; fingerprint: string } | undefined> {
    let handle;
    try { handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    try {
      const s = await handle.stat();
      if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid!() || (s.mode & 0o077) || s.size > 256 * 1024) throw new Error("自动移交文件类型或权限无效");
      const raw = await handle.readFile("utf8"), after = await handle.stat(), current = await fs.lstat(file);
      if (after.size !== s.size || after.mtimeMs !== s.mtimeMs || after.ctimeMs !== s.ctimeMs || current.dev !== s.dev || current.ino !== s.ino || current.isSymbolicLink()) throw new Error("自动移交文件读取时变化");
      return { value: JSON.parse(raw), fingerprint: hash(JSON.stringify([s.dev, s.ino, s.mtimeMs, s.ctimeMs, raw])) };
    } finally { await handle.close(); }
  }
  async #save(file: string, entry: RecordEntry): Promise<void> {
    await this.#directory();
    const temp = path.join(this.directory, `.receipt-${randomUUID()}.tmp`);
    const handle = await fs.open(temp, "wx", 0o600);
    try { await handle.writeFile(JSON.stringify(entry)); await handle.sync(); } finally { await handle.close(); }
    await fs.rename(temp, file);
    const directory = await fs.open(this.directory, "r");
    try { await directory.sync(); } finally { await directory.close(); }
  }
  async #active(entry: RecordEntry): Promise<void> {
    if (this.#stopped) throw new Error("自动移交已停止");
    await this.#directory();
    const current = await this.#read(this.requestPath);
    if (!current || current.fingerprint !== entry.fingerprint) throw new Error("自动移交授权已变化或撤销");
    const a = authorization(current.value);
    if (JSON.stringify(a) !== JSON.stringify(entry.request)) throw new Error("登记回执与请求内容不匹配");
    if (a.cancelled || a.expiresAt <= Date.now()) throw new Error("自动移交授权已取消或过期");
  }
  #assertApproval(entry: RecordEntry): void {
    const approved = this.#approved.get(entry.fingerprint), session = this.#options.session();
    if (!approved || !session || this.#stopped || approved.origin !== session.origin || approved.token !== session.token) throw new Error("宿主登记确认已失效");
  }
  async #authorize(entry: RecordEntry): Promise<void> {
    await this.#active(entry);
    if (this.#approved.has(entry.fingerprint)) { this.#assertApproval(entry); return; }
    const session = this.#options.session();
    if (!session) throw new Error("工作台服务未就绪");
    const request = Object.freeze({ ...entry.request, unresolvedOperations: Object.freeze([...entry.request.unresolvedOperations]) }) as unknown as Readonly<AutomaticHandoffRequest>;
    const approved = await this.#options.authorize(request);
    await this.#active(entry);
    const current = this.#options.session();
    if (!current || current.origin !== session.origin || current.token !== session.token) throw new Error("登记确认期间服务连接已变化");
    if (!approved) throw new Error("本人取消本次自动移交登记");
    this.#approved.set(entry.fingerprint, { ...session });
  }
  async #request<T>(route: string, body?: unknown): Promise<T> {
    const session = this.#options.session();
    if (this.#stopped || !session) throw new Error("工作台服务未就绪");
    const origin = new URL(session.origin);
    if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || origin.origin !== session.origin) throw new Error("工作台服务地址无效");
    const response = await (this.#options.fetch ?? fetch)(`${session.origin}/api${route}`, {
      method: body === undefined ? "GET" : "POST", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { "X-Tuyan-Session": session.token, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await response.json();
    const current = this.#options.session();
    if (!current || current.origin !== session.origin || current.token !== session.token) throw new Error("工作台服务连接已变化");
    if (!response.ok) throw new Error(value.error || `自动移交请求失败（${response.status}）`);
    return value as T;
  }
  async #source(a: Authorization): Promise<boolean> {
    const current = await this.#request<ConversationReadResult>(`/conversations/${a.sourceThreadId}`);
    if (current.thread.id !== a.sourceThreadId || current.link?.projectId !== a.projectId || current.link.cwd !== a.cwd || current.thread.cwd !== a.cwd) throw new Error("原会话项目或目录已变化");
    const turns = current.turns;
    if (!Array.isArray(turns) || turns.at(-1)?.id !== a.sourceTurnId) throw new Error("原指定回合已变化");
    const status = turns.at(-1)!.status;
    if (status === "inProgress" || status === "running") return false;
    if (status !== "completed") throw new Error("原指定回合不是自然完成状态");
    const nativeStatus = typeof current.thread.status === "string" ? current.thread.status : current.thread.status?.type;
    if (nativeStatus === "active" || nativeStatus === "inProgress") return false;
    const bootstrap = await this.#request<{ projects: Array<{ id: string; path: string; status?: string }>; businessWorkspaces?: Record<string, { id: string; path: string; status?: string }> }>("/bootstrap");
    const project = [...bootstrap.projects, ...Object.values(bootstrap.businessWorkspaces ?? {})].find(p => p.id === a.projectId);
    if (!project || project.path !== a.cwd || project.status === "missing") throw new Error("登记项目目录不匹配");
    return true;
  }
  async #outcome(entry: RecordEntry, file: string): Promise<void> {
    const a = entry.request;
    const snapshot = await this.#request<CollaborationSnapshot>(`/conversations/${a.sourceThreadId}/collaboration`);
    const preview = snapshot.handoffs?.find(p => p.previewId === entry.previewId && p.controllerThreadId === a.sourceThreadId && p.transfer?.operationId === a.operationId);
    if (!preview) return; // 未知结果只读核对，不补发 confirm。
    if (preview.transfer!.state === "completed" && preview.transfer!.candidateThreadId) {
      entry.phase = "completed";
      entry.result = { kind: "controller-handoff", previousControllerThreadId: a.sourceThreadId, controllerThreadId: preview.transfer!.candidateThreadId, tasks: snapshot.tasks.filter(t => t.controllerThreadId === preview.transfer!.candidateThreadId) };
      delete entry.error; await this.#save(file, entry);
    } else if (preview.transfer!.state === "failed") {
      entry.phase = "stopped"; entry.error = "服务端确认交接失败，保留回执且不自动重发"; await this.#save(file, entry);
    }
  }
  async tick(): Promise<void> {
    if (this.#busy || this.#stopped || !this.#options.session()) return;
    this.#busy = true;
    try {
      await this.#directory();
      // 重启、撤销、过期后仍核对已提交操作，永不依据请求文件重建它。
      for (const name of await fs.readdir(this.directory)) {
        if (!/^operation-[a-zA-Z0-9_-]{1,128}\.json$/.test(name)) continue;
        const file = path.join(this.directory, name), saved = await this.#read(file);
        const entry = record(saved?.value, name);
        if (entry.phase === "attempted") await this.#outcome(entry, file);
      }
      const raw = await this.#read(this.requestPath);
      if (!raw) return;
      const a = authorization(raw.value), file = path.join(this.directory, `operation-${a.operationId}.json`);
      const old = await this.#read(file);
      let entry = old ? record(old.value, path.basename(file)) : undefined;
      if (entry && ["completed", "stopped", "attempted"].includes(entry.phase)) return;
      entry ??= { request: a, fingerprint: raw.fingerprint, phase: "registered" };
      const prepareId = hash(`automatic-controller-handoff-prepare:${a.operationId}`);
      try {
        await this.#active(entry);
        await this.#authorize(entry);
        if (!await this.#source(a)) return;
        const base = `/conversations/${a.sourceThreadId}/collaboration`;
        let preview: CollaborationPreview;
        if (old && entry.phase === "preparing") {
          const snapshot = await this.#request<CollaborationSnapshot>(base);
          const recovered = snapshot.handoffs?.find(p => p.operationId === prepareId);
          if (!recovered) { entry.phase = "stopped"; entry.error = "准备结果未知，未找到同操作确认卡；停止且不重发"; await this.#save(file, entry); return; }
          preview = recovered;
        } else if (entry.phase === "prepared" && entry.previewId) {
          preview = await this.#request<CollaborationPreview>(`${base}/previews/${entry.previewId}`);
        } else {
          await this.#active(entry); this.#assertApproval(entry);
          entry.phase = "preparing"; await this.#save(file, entry);
          preview = await this.#request<CollaborationPreview>(`${base}/prepare`, { action: "controller-handoff", operationId: prepareId, summary: a.summary, nextStep: a.nextStep, unresolvedOperations: a.unresolvedOperations });
        }
        if (!matches(preview, a, prepareId)) throw new Error("交接确认卡与精确授权不匹配");
        entry.phase = "prepared"; entry.previewId = preview.previewId; await this.#save(file, entry);
        const result = await this.#options.consent.confirm(a.sourceThreadId, { operationId: a.operationId, previewId: preview.previewId, expectedContractHash: preview.contractHash, confirmed: true }, {
          readPreview: () => this.#request<CollaborationPreview>(`${base}/previews/${preview.previewId}`),
          ask: async selected => { await this.#active(entry!); this.#assertApproval(entry!); return matches(selected, a, prepareId) && await this.#source(a); },
          submit: async signed => {
            await this.#active(entry!);
            this.#assertApproval(entry!);
            if (!await this.#source(a)) throw new Error("原回合不再自然终态");
            await this.#active(entry!);
            this.#assertApproval(entry!);
            entry!.phase = "attempted"; await this.#save(file, entry!);
            // 最后一次撤销检查失败也保留 attempted，宁可停下，绝不重放。
            await this.#active(entry!);
            this.#assertApproval(entry!);
            return this.#request<CollaborationConfirmResult>(`${base}/confirm`, signed);
          },
        });
        if (result) { entry.phase = "completed"; entry.result = result; await this.#save(file, entry); }
        else { entry.phase = "stopped"; entry.error = "精确授权核对未通过"; await this.#save(file, entry); }
      } catch (error) {
        entry.error = error instanceof Error ? error.message : String(error);
        if (entry.phase !== "attempted") entry.phase = "stopped";
        await this.#save(file, entry);
        throw error;
      }
    } catch (error) { this.#options.onError?.(error instanceof Error ? error : new Error(String(error))); }
    finally { this.#busy = false; }
  }
}
