import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { CodexThread, ConversationEvent } from "./conversation-types.js";
import type { CodexNativeWorkflowOptions } from "./codex-native-workflow.js";
import type { AiProviderId } from "./ai-provider-types.js";
import type { EchoBinding } from "./echo-rule-package.js";
import type { EchoHookBinding } from "./echo-hook-package.js";
import type { ImageGenerateResult } from "./types.js";
import { ProviderConversationClient } from "./provider-conversation-client.js";

export interface VideoModelInput {
  projectId: string;
  purpose: "creation" | "image";
  cwd: string;
  taskId: string;
  /** 同一业务请求重开使用原 ID；用户明确开始下一轮才换 ID。 */
  requestId: string;
  prompt: string;
  referenceImagePaths?: string[];
  signal?: AbortSignal;
  onStarted?:(input:{threadId:string;turnId:string})=>Promise<void>|void;
}
export interface VideoModelResult<T> {
  threadId: string;
  turnId: string;
  requestId: string;
  value: T;
}
export class VideoModelResultError extends Error{
  constructor(message:string,readonly threadId:string,readonly turnId:string){super(message);}
}
export interface VideoRecoverInput {
  projectId: string; purpose: VideoModelInput['purpose']; cwd: string; taskId: string; requestId: string;
  kind: 'text' | 'image';
}
export type VideoRecoveredResult = { state: 'unknown' | 'failed' | 'interrupted' | 'not_submitted' } |
  { state: 'completed'; result: VideoModelResult<string | ImageGenerateResult> };
type Item = { type?: string; text?: string; phase?: string; status?: string; result?: string; savedPath?: string };
type Turn = { id: string; status: string; items?: Item[]; error?: { message?: string } | null };
type ThreadContext = { thread: CodexThread; model: string; reasoningEffort: string; approvalPolicy?: string; sandbox?: { type?: string } };
type RequestRecord = { id: string; taskId: string; hash: string; status: "pending" | "completed" | "failed" | "interrupted" | "unknown"; turnId?: string;beforeLastTurnId?:string|null;nativeInputSha256?:string };
interface SessionRecord {
  version: 1;
  executor: "workbench-codex";
  projectId: string;
  purpose: VideoModelInput["purpose"];
  cwd: string;
  provider: AiProviderId;
  model: string;
  effort: string;
  threadId?: string;
  registered: boolean;
  echo?: EchoBinding;
  echoHooks?: EchoHookBinding;
  requests: RequestRecord[];
}
interface Options extends CodexNativeWorkflowOptions {
  stateDir: string;
  decodeImage(items: Item[], cwd: string): Promise<ImageGenerateResult>;
}
const queues = new Map<string, Promise<unknown>>();
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const nativePrompt=(prompt:string,kind:'text'|'image')=>kind==='image'?`Use the native image generation tool to create the requested raster image. Return the generated image.\n\n${prompt}`:prompt;
const imageError=(error:unknown)=>error instanceof Error&&/^[\u3400-\u9fff]/.test(error.message)&&error.message.length<240&&!/[\\/\r\n]/.test(error.message)?error.message:'模型回合已完成，但没有可用图片，原会话结果保留。';
const within = (root: string, file: string) => {
  const relative = path.relative(root, file);
  return !!relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
};
const protectedPath = (file: string) => /(?:^|[\\/])(?:\.env[^\\/]*|\.ssh|\.git|auth\.json|[^\\/]*(?:credentials|secrets)[^\\/]*)(?:[\\/]|$)|\.(?:key|pem)$/i.test(file);

/** 单个服务进程内共享串行队列；跨执行端项目占用仍由上层项目锁管理。 */
export class VideoModelSessions {
  #disposed = false;
  #pending = 0;
  #active = new Map<string, AbortController>();
  #runs = new Set<Promise<unknown>>();
  constructor(readonly options: Options) {}
  hasActiveWork() { return this.#pending > 0; }
  #originalTurn(request:RequestRecord,thread:CodexThread){
    if(request.turnId)return thread.turns?.find(t=>t.id===request.turnId);
    if(request.beforeLastTurnId===undefined||!request.nativeInputSha256||!Array.isArray(thread.turns))return undefined;
    const index=request.beforeLastTurnId===null?-1:thread.turns.findIndex(t=>t.id===request.beforeLastTurnId);
    if(request.beforeLastTurnId!==null&&index<0)return undefined;
    const candidates=thread.turns.slice(index+1);if(candidates.length!==1)return undefined;
    const turn=candidates[0]!,user=turn.items?.find(i=>i.type==='userMessage');
    const content=typeof user?.text==='string'?user.text:Array.isArray(user?.content)?user.content.map((p:any)=>p.type==='text'&&typeof p.text==='string'?p.text:'').filter(Boolean).join('\n'):undefined;
    if(content===undefined||sha(content)!==request.nativeInputSha256)return undefined;
    request.turnId=turn.id;return turn;
  }
  async inspect(projectId:string,cwd:string) {
    const result:Array<{threadId:string;purpose:VideoModelInput['purpose'];model:string;effort:string;requests:number}>=[];
    for(const purpose of ['creation','image'] as const){
      const file=path.join(path.resolve(this.options.stateDir),`${sha(JSON.stringify([projectId,purpose]))}.json`),record=await this.#load(file);
      if(!record)continue;
      if(record.projectId!==projectId||record.purpose!==purpose||record.cwd!==await fs.realpath(cwd))throw new Error('视频模型登记归属不符');
      if(record.threadId)result.push({threadId:record.threadId,purpose,model:record.model,effort:record.effort,requests:record.requests.length});
    }
    return result;
  }

  /** Read the original request only; this path never starts a thread or turn. */
  async recover(input: VideoRecoverInput): Promise<VideoRecoveredResult> {
    const cwd = await fs.realpath(input.cwd);
    const file = path.join(path.resolve(this.options.stateDir), `${sha(JSON.stringify([input.projectId, input.purpose]))}.json`);
    const previous = queues.get(file) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(async (): Promise<VideoRecoveredResult> => {
      const record = await this.#load(file);
      if (!record) return { state: 'not_submitted' };
      if (record.projectId !== input.projectId || record.purpose !== input.purpose || record.cwd !== cwd) throw new Error('视频恢复请求归属不匹配');
      if (!record.threadId || !record.registered) return { state: 'unknown' };
      const run = async (): Promise<VideoRecoveredResult> => {
        const snapshot = await this.options.client.request<{ thread: CodexThread }>('thread/read', { threadId: record.threadId, includeTurns: true });
        this.#assertThread(snapshot.thread, record);
        const request = record.requests.find(r => r.id === input.requestId);
        if (!request) return { state: 'not_submitted' };
        if (request.taskId !== input.taskId) throw new Error('视频原请求任务归属不匹配');
        const turn = this.#originalTurn(request,snapshot.thread);
        await this.#save(file,record);
        if (!turn || !['completed', 'failed', 'interrupted'].includes(turn.status)) return { state: 'unknown' };
        request.status = turn.status as RequestRecord['status'];
        await this.#save(file, record);
        if (turn.status !== 'completed') return { state: turn.status as 'failed' | 'interrupted' };
        const items = (turn.items ?? []) as Item[];
        let value: string | ImageGenerateResult;
        if (input.kind === 'image') {try{value=await this.options.decodeImage(items,cwd);}catch(error){throw new VideoModelResultError(imageError(error),record.threadId!,turn.id);}}
        else {
          const messages = items.filter(i => i.type === 'agentMessage' && i.phase !== 'commentary');
          const finals = messages.filter(i => i.phase === 'final_answer');
          value = (finals.length ? finals : messages.slice(-1)).map(i => i.text?.trim() ?? '').filter(Boolean).join('\n\n');
          if (!value) throw new VideoModelResultError('原回合已完成，但没有最终正文',record.threadId!,turn.id);
        }
        return { state: 'completed', result: { threadId: record.threadId!, turnId: turn.id, requestId: request.id, value } };
      };
      return this.options.client instanceof ProviderConversationClient ? this.options.client.run(record.provider, run) : run();
    });
    queues.set(file, pending);
    try { return await pending; } finally { if (queues.get(file) === pending) queues.delete(file); }
  }

  async text(input: VideoModelInput): Promise<VideoModelResult<string>> {
    const result = await this.#run(input, "text");
    const messages = result.value.filter(item => item.type === "agentMessage" && item.phase !== "commentary");
    const finals = messages.filter(item => item.phase === "final_answer");
    const value = (finals.length ? finals : messages.slice(-1)).map(item => item.text?.trim() ?? "").filter(Boolean).join("\n\n");
    if (!value) throw new VideoModelResultError("Codex 已完成，但没有最终正文",result.threadId,result.turnId);
    return { ...result, value };
  }

  async image(input: VideoModelInput): Promise<VideoModelResult<ImageGenerateResult>> {
    const cwd = await fs.realpath(input.cwd);
    const result = await this.#run({ ...input, cwd }, "image");
    try{return { ...result, value: await this.options.decodeImage(result.value, cwd) };}
    catch(error){throw new VideoModelResultError(imageError(error),result.threadId,result.turnId);}
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    for (const controller of this.#active.values()) controller.abort();
    await Promise.allSettled([...this.#runs]);
  }

  async #run(input: VideoModelInput, kind: "text" | "image"): Promise<VideoModelResult<Item[]>> {
    for (const value of [input.projectId, input.taskId, input.requestId]) {
      if (typeof value !== "string" || !value.trim() || value.length > 200) throw new Error("视频模型请求归属无效");
    }
    if (!["creation", "image"].includes(input.purpose) || typeof input.prompt !== "string" || !input.prompt.trim() || !path.isAbsolute(input.cwd)) throw new Error("视频模型请求无效");
    const cwd = await fs.realpath(input.cwd);
    if (!(await fs.stat(cwd)).isDirectory() || protectedPath(cwd)) throw new Error("视频项目目录无效");
    const key = path.join(path.resolve(this.options.stateDir), `${sha(JSON.stringify([input.projectId, input.purpose]))}.json`);
    ++this.#pending;
    const previous = queues.get(key) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(async () => {
      if (this.#disposed || input.signal?.aborted) throw new Error("视频模型请求已取消");
      const config = await this.options.getExecutionConfig(kind);
      const provider = config.provider ?? "openai";
      if (kind === "image" && provider !== "openai") throw new Error("生成图片需要连接 OpenAI 出图服务。");
      const run = () => this.#execute(key, { ...input, cwd }, kind, { ...config, provider });
      return this.options.client instanceof ProviderConversationClient ? this.options.client.run(provider, run) : run();
    });
    queues.set(key, pending);
    this.#runs.add(pending);
    try { return await pending; }
    finally { --this.#pending; this.#runs.delete(pending); if (queues.get(key) === pending) queues.delete(key); }
  }

  async #save(file: string, record: SessionRecord): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(record, null, 2), { flag: "wx", mode: 0o600 });
    await fs.rename(temporary, file);
  }

  async #load(file: string): Promise<SessionRecord | undefined> {
    let raw: string;
    try { raw = await fs.readFile(file, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    const record = JSON.parse(raw) as SessionRecord;
    if (record.version !== 1 || record.executor !== "workbench-codex" || !Array.isArray(record.requests) ||
      record.requests.some(request => !request || typeof request.id !== "string" || typeof request.hash !== "string" || !["pending", "completed", "failed", "interrupted", "unknown"].includes(request.status))) throw new Error("视频模型会话登记损坏，已停止恢复");
    return record;
  }

  #assertThread(thread: CodexThread, record: SessionRecord): void {
    if (!thread || !record.threadId || thread.id !== record.threadId || thread.cwd !== record.cwd || thread.modelProvider !== record.provider) throw new Error("视频模型线程的项目目录或服务归属不匹配");
  }

  async #references(input: VideoModelInput): Promise<{ paths: string[]; hashes: string[] }> {
    const references = input.referenceImagePaths ?? [];
    if (!Array.isArray(references)) throw new Error("视频参考图片清单无效");
    const paths: string[] = [], hashes: string[] = [];
    for (const reference of references) {
      if (typeof reference !== "string" || !path.isAbsolute(reference) || protectedPath(reference)) throw new Error("视频参考图片路径不可用");
      const resolved = await fs.realpath(reference);
      if (!within(input.cwd, resolved) || protectedPath(resolved) || !/\.(?:png|jpe?g|webp)$/i.test(resolved)) throw new Error("参考图片必须位于本视频项目内");
      const stat = await fs.stat(resolved);
      if (!stat.isFile() || !stat.size) throw new Error("视频参考图片为空或格式无效");
      const handle = await fs.open(resolved, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      const header = Buffer.alloc(12), hash = createHash("sha256");
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size) throw new Error("视频参考图片读取期间发生变化");
        await handle.read(header, 0, header.length, 0);
        let size = 0;
        for await (const chunk of handle.createReadStream({ start: 0, end: opened.size - 1, autoClose: false })) {
          hash.update(chunk); size += chunk.length;
        }
        const after = await handle.stat(), afterPath = await fs.stat(resolved);
        if (size !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs ||
            afterPath.ino !== opened.ino || afterPath.dev !== opened.dev || await fs.realpath(reference) !== resolved) throw new Error("视频参考图片读取期间发生变化");
      } finally { await handle.close(); }
      const png = header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      const jpeg = header[0] === 255 && header[1] === 216 && header[2] === 255;
      const webp = header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP";
      if (!png && !jpeg && !webp) throw new Error("视频参考图片内容无效");
      paths.push(resolved); hashes.push(hash.digest("hex"));
    }
    return { paths, hashes };
  }

  async #execute(file: string, input: VideoModelInput, kind: "text" | "image", config: { model: string; effort: string; provider: AiProviderId }): Promise<VideoModelResult<Item[]>> {
    const references = await this.#references(input);
    const requestHash = sha(JSON.stringify([kind, input.prompt, references.paths, references.hashes]));
    let record = await this.#load(file);
    if (record && (record.projectId !== input.projectId || record.purpose !== input.purpose || record.cwd !== input.cwd || record.provider !== config.provider || record.model !== config.model || record.effort !== config.effort)) throw new Error("视频模型会话配置与已绑定配置不一致，已停止复用");
    const providerConfig = await this.options.getProviderConfig?.(config.provider);
    let thread: CodexThread, startedContext: ThreadContext | undefined;
    if (!record) {
      const echo = await this.options.echoRules?.instructionsForNew();
      const hooks = await (this.options.echoHooks?.configForProviderNew ? this.options.echoHooks.configForProviderNew(config.provider, input.cwd) : this.options.echoHooks?.configForNew(input.cwd));
      record = { version: 1, executor: "workbench-codex", projectId: input.projectId, purpose: input.purpose, cwd: input.cwd, ...config,
        ...(echo ? { echo: echo.binding } : {}), ...(hooks?.binding ? { echoHooks: hooks.binding } : {}), registered: false, requests: [] };
      // 先记录创建意图；响应未知时保留现场，重开不自动再创建。
      await this.#save(file, record);
      const started = await this.options.client.request<ThreadContext>("thread/start", {
        ...(echo ? { developerInstructions: echo.developerInstructions } : {}),
        config: { ...providerConfig, model_reasoning_effort: config.effort, ...hooks?.config, "features.multi_agent": false, "features.multi_agent_v2": false },
        model: config.model, modelProvider: config.provider, cwd: input.cwd, approvalPolicy: "never", sandbox: "read-only"
      });
      record.threadId = started.thread?.id;
      await this.#save(file, record);
      this.#assertThread(started.thread, record);
      if (!record.threadId || started.model !== config.model || started.reasoningEffort !== config.effort) throw new Error("视频模型实际配置与已确认配置不一致");
      thread = started.thread;
      startedContext = started;
      await this.options.onThreadStarted?.({ threadId: record.threadId, provider: config.provider, taskId: input.taskId, projectId: input.projectId, kind, continuousWorkflow:true,
        cwd: input.cwd, execution: { model: config.model, effort: config.effort }, ...(record.echo ? { echo: record.echo } : {}), ...(record.echoHooks ? { echoHooks: record.echoHooks } : {}) }, started);
      record.registered = true;
      await this.#save(file, record);
    } else {
      if (!record.threadId) throw new Error("视频线程创建结果未知，请先核对原请求；不会自动创建新线程");
      if (!record.registered) throw new Error("视频线程归属登记未完成，请先核对原线程；不会自动发送");
      const current = await this.options.client.request<{ thread: CodexThread }>("thread/read", { threadId: record.threadId, includeTurns: true });
      this.#assertThread(current.thread, record);
      thread = current.thread;
      // 在恢复任何新回合前，用真实快照结清之前的请求。
      for (const request of record.requests) {
        if (!["pending", "unknown"].includes(request.status)) continue;
        const turn = this.#originalTurn(request,thread);
        if (!turn || !["completed", "failed", "interrupted"].includes(turn.status)) throw new Error("视频模型原回合仍在执行或结果未知，请先核对；不会重复生成");
        request.status = turn.status as RequestRecord["status"];
      }
      await this.#save(file, record);
    }
    const existing = record.requests.find(request => request.id === input.requestId);
    if (existing) {
      if (existing.hash !== requestHash || existing.taskId !== input.taskId) throw new Error("同一视频请求 ID 的输入或任务归属已变化");
      if (existing.status !== "completed" || !existing.turnId) throw new Error(`视频模型原请求${existing.status === "interrupted" ? "已取消" : existing.status === "failed" ? "失败" : "结果未知"}，不会自动重试`);
      const snapshot = await this.options.client.request<{ thread: CodexThread }>("thread/read", { threadId: record.threadId, includeTurns: true });
      this.#assertThread(snapshot.thread, record);
      const turn = snapshot.thread.turns?.find(turn => turn.id === existing.turnId);
      if (!turn || turn.status !== "completed") throw new Error("视频模型已登记结果与原生快照不一致");
      return { threadId: record.threadId!, turnId: existing.turnId, requestId: input.requestId, value: turn.items ?? [] };
    }
    const active = typeof thread.status === "object" ? thread.status?.type : thread.status;
    if (active === "active" || thread.turns?.some(turn => turn.status === "inProgress")) throw new Error("视频模型线程已有活跃回合");
    let echo: { developerInstructions: string } | undefined;
    if (record.echo) {
      if (!this.options.echoRules?.instructionsForBinding) throw new Error("视频会话 Echo 绑定服务不可用");
      echo = await this.options.echoRules.instructionsForBinding(record.echo);
    }
    if (record.echoHooks && !this.options.echoHooks?.configForBinding) throw new Error("视频会话 Hook 绑定服务不可用");
    const hooks = await this.options.echoHooks?.configForBinding?.(record.echoHooks, input.cwd);
    // 首轮尚未持久化 rollout，直接使用本进程刚创建且已登记的线程。
    const resumed = startedContext ?? await this.options.client.request<ThreadContext>("thread/resume", {
      threadId: record.threadId, model: config.model, modelProvider: config.provider, cwd: input.cwd, approvalPolicy: "never", sandbox: "read-only",
      ...(echo ? { developerInstructions: echo.developerInstructions } : {}),
      config: { ...providerConfig, model_reasoning_effort: config.effort, ...hooks?.config, "features.multi_agent": false, "features.multi_agent_v2": false }
    });
    this.#assertThread(resumed.thread, record);
    if (resumed.model !== config.model || resumed.reasoningEffort !== config.effort || resumed.approvalPolicy !== "never" || resumed.sandbox?.type !== "readOnly") throw new Error("视频模型恢复后的模型、档位或权限不匹配");
    if (resumed.thread.turns?.some(turn => turn.status === "inProgress")) throw new Error("视频模型线程仍有活跃回合");
    if (this.#disposed || input.signal?.aborted) throw new Error("视频模型请求已取消");
    const request: RequestRecord = { id: input.requestId, taskId: input.taskId, hash: requestHash, status: "pending",nativeInputSha256:sha(nativePrompt(input.prompt,kind)),...(Array.isArray(resumed.thread.turns)?{beforeLastTurnId:resumed.thread.turns.at(-1)?.id??null}:{}) };
    record.requests.push(request);
    await this.#save(file, record);
    return this.#turn(file, record, request, input, kind, references.paths);
  }

  async #turn(file: string, record: SessionRecord, request: RequestRecord, input: VideoModelInput, kind: "text" | "image", references: string[]): Promise<VideoModelResult<Item[]>> {
    const threadId = record.threadId!;
    const controller = new AbortController();
    this.#active.set(threadId, controller);
    let turnId: string | undefined, settled = false, submitted = false;
    const early = new Map<string, Turn>();
    let resolve!: () => void, reject!: (error: Error) => void;
    const completion = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
    void completion.catch(() => {});
    const fail = (error: Error) => { if (!settled) { settled = true; reject(error); } };
    const finish = (turn: Turn) => {
      if (settled || turn.id !== turnId) return;
      settled = true;
      if (turn.status === "completed") resolve();
      else reject(new Error(turn.error?.message ?? (turn.status === "interrupted" ? "视频模型回合已取消" : "视频模型回合失败")));
    };
    const listener = (event: ConversationEvent) => {
      if (event.params.threadId !== threadId) return;
      if (event.requestId) {
        try { this.options.client.respondApproval?.(threadId, event.requestId, { decision: "cancel" }, event.connectionNonce); }
        catch { /* 仍按下方中断所属回合，不扩大权限。 */ }
        fail(new Error("视频模型请求额外权限，已停止"));
      }
      if (event.method !== "turn/completed") return;
      const turn = event.params.turn as Turn | undefined;
      if (!turn?.id) return;
      if (!turnId) early.set(turn.id, turn); else finish(turn);
    };
    const disconnect = (_error?: Error, provider?: AiProviderId) => { if (!provider || provider === record.provider) fail(new Error("视频模型连接中断，结果待核对")); };
    const abort = () => fail(new Error("视频模型回合已取消"));
    this.options.client.on("event", listener); this.options.client.on("disconnect", disconnect);
    input.signal?.addEventListener("abort", abort, { once: true }); controller.signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => fail(new Error("视频模型回合超时，结果待核对")), this.options.timeoutMs ?? 180_000);
    try {
      if (this.#disposed || input.signal?.aborted) throw new Error("视频模型回合已取消");
      const prompt = nativePrompt(input.prompt,kind);
      submitted = true;
      const started = await this.options.client.request<{ turn: Turn }>("turn/start", {
        threadId, model: record.model, effort: record.effort, approvalPolicy: "never", sandboxPolicy: { type: "readOnly" },
        input: [{ type: "text", text: prompt, text_elements: [] }, ...references.map(reference => ({ type: "localImage", path: reference }))]
      });
      turnId = started.turn?.id;
      if (!turnId) throw new Error("视频模型未返回回合 ID，结果待核对");
      request.turnId = turnId;
      await this.#save(file, record);
      await this.options.onTurnStarted?.({ threadId, turnId }, started.turn);
      await input.onStarted?.({threadId,turnId});
      if (this.#disposed || input.signal?.aborted || controller.signal.aborted) throw new Error("视频模型回合已取消");
      const completedEarly = early.get(turnId);
      if (completedEarly) finish(completedEarly); else if (started.turn.status !== "inProgress") finish(started.turn);
      await completion;
      const snapshot = await this.options.client.request<{ thread: CodexThread }>("thread/read", { threadId, includeTurns: true });
      this.#assertThread(snapshot.thread, record);
      const turn = snapshot.thread.turns?.find(turn => turn.id === turnId);
      if (!turn || turn.status !== "completed") throw new Error("视频模型最终快照未完成，结果待核对");
      request.status = "completed";
      await this.#save(file, record);
      return { threadId, turnId, requestId: input.requestId, value: turn.items ?? [] };
    } catch (error) {
      request.status = submitted ? "unknown" : "interrupted";
      await this.#save(file, record);
      if (turnId) {
        try { await this.options.client.request("turn/interrupt", { threadId, turnId }); }
        catch (interruptError) { throw new Error("视频模型回合中断未确认，结果待核对", { cause: interruptError }); }
      }
      throw error;
    } finally {
      clearTimeout(timer); this.#active.delete(threadId);
      this.options.client.off("event", listener); this.options.client.off("disconnect", disconnect);
      input.signal?.removeEventListener("abort", abort); controller.signal.removeEventListener("abort", abort);
    }
  }
}
