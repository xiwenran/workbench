import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { CodexRpcError, type CodexConversationClient } from "./codex-conversation-client.js";
import type { CodexThread, CodexTurn, ConversationEvent, ConversationLink, CollaborationTask } from "./conversation-types.js";

export interface EchoHostTask {
  kind: "tuyan-host";
  id: string;
  requestId: string;
  parentThreadId: string;
  parentTurnId: string;
  name: string;
  cwd: string;
  writableFiles: string[];
  model: string;
  effort: string;
  provider?: import('./ai-provider-types.js').AiProviderId;
  turnId?: string;
  status: "pendingInit" | "running" | "completed" | "errored" | "interrupted";
  error?: string;
  execution?: { model: string; effort: string; evidence: "turn_context" };
}

export const ECHO_TASK_TOOL_SPECS = [
  { type: "function", name: "tuyan_spawn_task", description: "按 Echo 合同创建工作台宿主管理的执行末端。默认只读，写入只限明确授权的已有父目录中的文件。任务含目标、材料、范围与验收，不能再次派发。", inputSchema: {
    type: "object", additionalProperties: false, required: ["name", "message", "writableFiles"], properties: {
      name: { type: "string", minLength: 1, maxLength: 120 }, message: { type: "string", minLength: 1, maxLength: 24000 },
      writableFiles: { type: "array", maxItems: 20, items: { type: "string" } }
    }
  } },
  { type: "function", name: "tuyan_read_task", description: "读取当前主控有权接续的原任务状态和公开结果。等待最多 30 秒。结果有 nextResultTaskId 时，以它作为 taskId、wait 设为 false，继续读取完整结果。", inputSchema: {
    type: "object", additionalProperties: false, required: ["taskId", "wait"], properties: { taskId: { type: "string" }, wait: { type: "boolean" } }
  } },
  { type: "function", name: "tuyan_stop_task", description: "停止当前父会话下的实际子任务，只中断准确绑定的回合。", inputSchema: {
    type: "object", additionalProperties: false, required: ["taskId"], properties: { taskId: { type: "string" } }
  } }
];
export const ECHO_TASK_INSTRUCTIONS = "工作台宿主子任务使用 tuyan_spawn_task、tuyan_read_task、tuyan_stop_task。子任务继承父会话的 AI 服务；OpenAI 使用 Sol／medium，DeepSeek 使用该服务中已保存的模型与思考强度。任务正文明确目标、必要引用、范围和验收，writableFiles 只填用户已授权文件，空列表表示只读。宿主会核对实际执行身份与权限。子任务记录为 tuyan-host，不是官方原生 source.subagent；原生加密派发不能核对合同，继续受限。";

type NativeSession = { thread: CodexThread; model: string; reasoningEffort: string; approvalPolicy: string; sandbox: {
  type: string; networkAccess?: boolean; writableRoots?: string[]; excludeTmpdirEnvVar?: boolean; excludeSlashTmp?: boolean;
}; activePermissionProfile?: { id: string; extends: string | null } | null };
export type HostTaskAccess = "read" | "stop";
export type HostTaskCall = {
  callerThreadId: string;
  callerTurnId?: string;
  nonce?: string;
  action: HostTaskAccess;
  internal?: boolean;
  userInterrupt?: boolean;
  task: EchoHostTask;
  child: ConversationLink;
};
type TaskHost = {
  home: string;
  client: CodexConversationClient;
  parent: (threadId: string, turnId: string, nonce: string | undefined) => Promise<ConversationLink>;
  links: () => Promise<ConversationLink[]>;
  save: (link: ConversationLink) => Promise<void>;
  instructions: (link: ConversationLink) => Promise<{ instructions: string; config: Record<string, unknown> }>;
  execution: (parent: ConversationLink) => Promise<{ model: string; effort: string; provider?: import('./ai-provider-types.js').AiProviderId }>;
  providerConfig?: (provider: import('./ai-provider-types.js').AiProviderId) => Promise<Record<string, unknown>>;
  publish: (task: EchoHostTask) => void;
  authorize?: (call: HostTaskCall) => Promise<HostTaskAccess>;
  runHostTaskStop?: <T>(work: () => Promise<T>) => Promise<T>;
};
export type HostTaskCallContext = { turnId?: string; nonce?: string; internal?: boolean; userInterrupt?: boolean };
const inside = (root: string, file: string) => { const relative = path.relative(root, file); return relative === "" || relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative); };
const protectedFile = (file: string) => /(?:^|[\\/])(?:\.env[^\\/]*|\.ssh|\.git|\.codex|\.claude|\.agents|[^\\/]*(?:credentials|secrets)[^\\/]*)(?:[\\/]|$)|\.(?:key|pem)$/i.test(file);
const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
function sandboxNetworkAccess(policy: Record<string, unknown>): boolean | undefined {
  if (!["read-only", "readOnly", "workspace-write", "workspaceWrite"].includes(String(policy.type))) return undefined;
  const values = ["network_access", "networkAccess"].filter(key => Object.hasOwn(policy, key)).map(key => policy[key]);
  if (values.some(value => typeof value !== "boolean") || values.length === 2 && values[0] !== values[1]) return undefined;
  return values.length ? values[0] as boolean : false;
}

/** 宿主关联与原生执行记录分别保存；不构造官方 subagent 来源。 */
export class EchoTaskService {
  hasPendingStarts(){return this.#starting.size>0;}
  #launches = new Map<string, Promise<EchoHostTask>>();
  #starting = new Set<string>();
  constructor(readonly host: TaskHost) {}

  async #context(thread: CodexThread, turnId: string, waitForContext = false): Promise<Record<string, unknown>> {
    const home = await fs.realpath(this.host.home);
    if (typeof thread.path !== "string" || !path.isAbsolute(thread.path)) throw new Error("执行记录路径缺失");
    const file = await fs.realpath(thread.path);
    if (!inside(path.join(home, "sessions"), file)) throw new Error("执行记录不属于工作台独立运行目录");
    for (let attempt = 0; ; attempt++) {
      const context = await this.#readContext(file, thread.id, turnId);
      if (!context && waitForContext && attempt < 20) { await new Promise(resolve => setTimeout(resolve, 250)); continue; }
      if (!context || context.cwd !== thread.cwd) throw new Error("真实回合身份或执行目录未核实");
      return context;
    }
  }

  async #readContext(file: string, threadId: string, turnId: string) {
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const before = await handle.stat();
      if (!before.isFile() || await fs.realpath(file) !== file) throw new Error("执行记录不是运行目录内的普通文件");
      if (!before.size) return undefined;
      const tail = Buffer.alloc(1);
      if ((await handle.read(tail, 0, 1, before.size - 1)).bytesRead !== 1) throw new Error("执行记录在身份核对期间发生变化");
      const stream = handle.createReadStream({ autoClose: false, start: 0, end: before.size - 1 });
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      let context: Record<string, unknown> | undefined;
      let foundSession = false;
      const accept = (line: string, incompleteTail = false) => {
        if (!line.trim()) return;
        let row;
        try { row = JSON.parse(line); }
        catch (error) { if (incompleteTail && error instanceof SyntaxError) return; throw error; }
        if (!foundSession) {
          if (row?.type !== "session_meta" || row.payload?.id !== threadId) throw new Error("执行记录身份不匹配");
          foundSession = true;
        } else if (row?.type === "session_meta" && row.payload?.id !== threadId) {
          throw new Error("执行记录身份不匹配");
        } else if (row?.type === "turn_context" && row.payload?.turn_id === turnId) {
          context = row.payload;
        }
      };
      try {
        let pending: string | undefined;
        for await (const line of lines) {
          if (pending !== undefined) accept(pending);
          pending = line;
        }
        if (pending !== undefined) accept(pending, tail[0] !== 0x0a);
      } finally { lines.close(); stream.destroy(); }
      const current = await fs.lstat(file);
      if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino || current.size < before.size ||
          current.size === before.size && current.mtimeMs !== before.mtimeMs) throw new Error("执行记录在身份核对期间发生变化");
      if (!foundSession) throw new Error("执行记录身份不匹配");
      return context;
    } finally { await handle.close(); }
  }

  async #isolatedMcpConfig(cwd: string): Promise<Record<string, unknown>> {
    let effective: unknown;
    try { effective = await this.host.client.request<unknown>("config/read", { cwd, includeLayers: true }); }
    catch (error) { throw new Error(`执行会话无法读取合并配置：${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
    if (!effective || typeof effective !== "object" || Array.isArray(effective)) throw new Error("执行会话无法确认工具边界：合并配置响应格式无效");
    const merged = (effective as Record<string, unknown>).config;
    if (!merged || typeof merged !== "object" || Array.isArray(merged)) throw new Error("执行会话无法确认工具边界：合并配置格式无效");
    const servers = (merged as Record<string, unknown>).mcp_servers;
    if (servers !== undefined && (!servers || typeof servers !== "object" || Array.isArray(servers))) throw new Error("执行会话无法确认工具边界：mcp_servers 配置格式无效");
    const isolatedMcp: Record<string, unknown> = {};
    for (const [name, entry] of Object.entries(servers ?? {})) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("执行会话无法确认工具边界：mcp_servers 声明无效");
      isolatedMcp[`mcp_servers.${JSON.stringify(name)}.enabled`] = false;
    }
    return isolatedMcp;
  }

  async spawn(parentThreadId: string, parentTurnId: string, requestId: string, nonce: string | undefined, raw: unknown): Promise<EchoHostTask> {
    if (!requestId) throw new Error("派发请求缺少原生调用标识");
    const key = `${parentThreadId}\0${parentTurnId}\0${requestId}`;
    const existing = this.#launches.get(key);
    if (existing) return existing;
    const operation = this.#spawn(parentThreadId, parentTurnId, requestId, nonce, raw);
    this.#launches.set(key, operation);
    // 同一请求失败后仍保留失败，不因 RPC 重发再次创建执行线程。
    return operation;
  }

  async #spawn(parentThreadId: string, parentTurnId: string, requestId: string, nonce: string | undefined, raw: unknown): Promise<EchoHostTask> {
    const args = record(raw);
    if (Object.keys(args).some((k) => !["name", "message", "writableFiles"].includes(k)) ||
      typeof args.name !== "string" || !args.name.trim() || args.name.length > 120 ||
      typeof args.message !== "string" || !args.message.trim() || args.message.length > 24000 ||
      !Array.isArray(args.writableFiles) || args.writableFiles.length > 20) throw new Error("子任务合同格式错误");
    const parent = await this.host.parent(parentThreadId, parentTurnId, nonce);
    if (parent.preparation || parent.hostTask || parent.collaboration) throw new Error("只读准备和执行末端没有派发入口");
    const links = await this.host.links();
    const old = links.find((link) => link.hostTask?.requestId === requestId && link.hostTask.parentThreadId === parentThreadId && link.hostTask.parentTurnId === parentTurnId);
    if (old?.hostTask) return old.hostTask;
    this.#starting.add(`${parentThreadId}:${requestId}`);
    let child: ConversationLink | undefined;
    try {
      const cwd = await fs.realpath(parent.cwd);
      const writableFiles: string[] = [];
      for (const input of args.writableFiles) {
        if (typeof input !== "string" || !path.isAbsolute(input) || input.includes("\0") || protectedFile(input) || !inside(cwd, path.resolve(input))) throw new Error("子任务写入范围越界或属于保护路径");
        const dir = await fs.realpath(path.dirname(input));
        if (!inside(cwd, dir)) throw new Error("子任务文件父目录越界");
        const file = path.join(dir, path.basename(input));
        try { const stat = await fs.lstat(file); if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || await fs.realpath(file) !== file) throw new Error("子任务写入仅接受普通文件"); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
        if (!writableFiles.includes(file)) writableFiles.push(file);
      }
      const { thread: parentNative } = await this.host.client.request<{ thread: CodexThread }>("thread/read", { threadId: parentThreadId, includeTurns: false });
      if (parentNative.id !== parentThreadId || await fs.realpath(parentNative.cwd!) !== cwd) throw new Error("父会话原生目录与绑定不匹配");
      const environments = Array.isArray(parentNative.environments) ? parentNative.environments : [];
      if (!environments.some((raw) => record(raw).environmentId === "local" && record(raw).cwd === cwd)) throw new Error("父会话没有可核对的本机执行环境");
      const childEnvironment = [{ environmentId: "local", cwd, runtimeWorkspaceRoots: [cwd] }];
      const parentContext = await this.#context(parentNative, parentTurnId);
      const policy = record(parentContext.sandbox_policy);
      if (writableFiles.length) {
        if (policy.type !== "workspace-write" && policy.type !== "workspaceWrite") throw new Error("父会话没有工作区写权限，拒绝子任务提权");
        const roots = [cwd, ...(Array.isArray(policy.writable_roots) ? policy.writable_roots.filter((p): p is string => typeof p === "string") : [])];
        if (!writableFiles.every((file) => roots.some((root) => inside(root, file)))) throw new Error("子任务写入超出父会话实际权限");
      }
      const provider = parent.provider ?? 'openai';
      const target = await this.host.execution(parent);
      if (provider === 'openai' && (target.model !== "gpt-6.2-sol" || target.effort !== "medium")) throw new Error("宿主执行需要账户真实支持的 Sol／medium，不自动换档");
      if (provider !== 'openai' && target.provider !== provider) throw new Error('子任务 AI 服务与父会话不一致。');
      const fixed = await this.host.instructions(parent);
      const isolatedMcp = await this.#isolatedMcpConfig(cwd);
      const taskId = randomUUID(); const profileId = `tuyan-task-${taskId}`;
      const profile = { extends: ":read-only", filesystem: Object.fromEntries(writableFiles.map((file) => [file, "write"])), network: { enabled: false } };
      const config = { ...await this.host.providerConfig?.(provider), ...fixed.config, ...isolatedMcp, "features.apps": false, "features.plugins": false, web_search: "disabled",
        "features.multi_agent": false, "features.multi_agent_v2": false, "features.multi_agent_v2_dynamic_tools": false, "features.remote_plugin": false, model_reasoning_effort: target.effort,
        ...(writableFiles.length ? { default_permissions: profileId, permissions: { [profileId]: profile } } : {}) };
      // 创建前再次确认父回合与连接，防止长读取期间原请求失效。
      await this.host.parent(parentThreadId, parentTurnId, nonce);
      const started = await this.host.client.request<NativeSession>("thread/start", {
        cwd, model: target.model, modelProvider: provider, allowProviderModelFallback: false, historyMode: "legacy", environments: childEnvironment,
        approvalPolicy: "never", approvalsReviewer: "user", permissions: writableFiles.length ? profileId : ":read-only", config,
        dynamicTools: [], developerInstructions: `${fixed.instructions}\n\n工作台宿主管理执行末端。执行模型：${target.model}，思考强度：${target.effort}。只执行以下合同，不派子代理或创建新任务，不删除文件，不改 Git 历史或远端。网络与权限提升关闭。可写文件：${JSON.stringify(writableFiles)}。其他文件只读。材料不足、范围冲突或权限失败时停止并报告。\n任务：${args.message}`
      });
      const task: EchoHostTask = { kind: "tuyan-host", id: taskId, requestId, parentThreadId, parentTurnId, name: args.name.trim(), cwd,
        writableFiles, provider, model: target.model, effort: target.effort, status: "pendingInit" };
      child = { threadId: started.thread.id, provider, cwd, projectId: parent.projectId, createdAt: new Date().toISOString(), hostTask: task,
        ...(parent.echo ? { echo: parent.echo } : {}), ...(parent.echoHooks ? { echoHooks: parent.echoHooks } : {}) };
      await this.host.save(child);
      this.#assertSession(started, task, profileId);
      const tools = await this.host.client.request<{ data: Array<{ tools: Record<string, unknown> }>; nextCursor: string | null }>("mcpServerStatus/list", { threadId: child.threadId, detail: "full" });
      if (tools.nextCursor || tools.data.some((server) => Object.keys(server.tools).length > 0)) throw new Error("执行末端仍有外部工具入口，拒绝启动");
      await this.host.parent(parentThreadId, parentTurnId, nonce);
      const turn = await this.host.client.request<{ turn: { id: string } }>("turn/start", {
        threadId: child.threadId, model: target.model, effort: target.effort, environments: childEnvironment, approvalPolicy: "never", approvalsReviewer: "user",
        input: [{ type: "text", text: args.message }]
      });
      task.turnId = turn.turn.id; task.status = "running"; await this.host.save(child); this.host.publish(task);
      await this.host.parent(parentThreadId, parentTurnId, nonce);
      return structuredClone(task);
    } catch (e) {
      if (child?.hostTask?.turnId) await this.host.client.request("turn/interrupt", { threadId: child.threadId, turnId: child.hostTask.turnId });
      if (child?.hostTask) { child.hostTask.status = "errored"; child.hostTask.error = e instanceof Error ? e.message : String(e); await this.host.save(child); this.host.publish(child.hostTask); }
      throw e;
    } finally { this.#starting.delete(`${parentThreadId}:${requestId}`); }
  }

  #assertSession(session: NativeSession, task: Pick<EchoHostTask, "provider" | "model" | "effort" | "cwd" | "writableFiles">, profileId: string) {
    if((task.provider??'openai')!=='openai'&&session.thread.modelProvider!==task.provider)throw new Error('子任务实际 AI 服务与父会话不一致。');
    if (session.model !== task.model || session.reasoningEffort !== task.effort || session.approvalPolicy !== "never" || session.thread.cwd !== task.cwd || session.sandbox.networkAccess !== false ||
      !Array.isArray(session.thread.environments) || session.thread.environments.length !== 1 || record(session.thread.environments[0]).environmentId !== "local" || record(session.thread.environments[0]).cwd !== task.cwd) throw new Error("子任务实际模型、权限或环境与合同不一致");
    const sandbox = session.sandbox;
    if (!task.writableFiles.length) { if (sandbox.type !== "readOnly") throw new Error("只读子任务实际权限扩大"); }
    else if (session.activePermissionProfile?.id !== profileId || session.activePermissionProfile.extends !== ":read-only" || sandbox.type !== "workspaceWrite" ||
      sandbox.excludeTmpdirEnvVar !== true || sandbox.excludeSlashTmp !== true || JSON.stringify([...(sandbox.writableRoots ?? [])].sort()) !== JSON.stringify([...task.writableFiles].sort())) throw new Error("子任务单文件权限未准确生效");
  }

  async #materializedThread(threadId: string): Promise<CodexThread> {
    for (let attempt = 0; ; attempt++) {
      try { return (await this.host.client.request<{ thread: CodexThread }>("thread/read", { threadId, includeTurns: false })).thread; }
      catch (error) {
        if (!(error instanceof CodexRpcError) || error.code !== -32603 || error.method !== "thread/read" || !/^Codex -32603: failed to read thread: thread-store internal error: failed to read session metadata (\/(?:[^/\r\n]+\/)*rollout-[^/\r\n]+\.jsonl): rollout at \1 is empty(?![\s\S])/.test(error.message) || attempt >= 20) throw error;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
  }

  async #independentPolicy(task: CollaborationTask) {
    const cwd = await fs.realpath(task.cwd);
    if (cwd !== task.cwd) throw new Error("协作目录已变化");
    for (const file of task.contract.writableFiles) {
      if (!path.isAbsolute(file) || protectedFile(file) || !inside(cwd, file) || await fs.realpath(path.dirname(file)) !== path.dirname(file)) throw new Error("协作文件范围越界");
      try { const stat = await fs.lstat(file); if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || await fs.realpath(file) !== file) throw new Error("协作文件不再是普通文件"); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    }
    const profileId = `tuyan-collaboration-${task.taskId}`;
    const profile = { extends: ":read-only", filesystem: Object.fromEntries(task.contract.writableFiles.map(f => [f, "write"])), network: { enabled: false } };
    return { profileId, environments: [{ environmentId: "local", cwd, runtimeWorkspaceRoots: [cwd] }],
      permissions: task.contract.writableFiles.length ? profileId : ":read-only",
      config: { "features.apps": false, "features.plugins": false, web_search: "disabled", "features.multi_agent": false,
        "features.multi_agent_v2": false, "features.multi_agent_v2_dynamic_tools": false, "features.remote_plugin": false,
        ...(task.contract.writableFiles.length ? { default_permissions: profileId, permissions: { [profileId]: profile } } : {}) } };
  }

  /** 仅受控用户确认入口调用；不使用普通子任务的父回合 nonce 作为独立生命周期。 */
  async startIndependent(parent: ConversationLink, task: CollaborationTask, created: (threadId: string, execution: NonNullable<CollaborationTask["execution"]>) => Promise<void>, started: (turnId: string) => Promise<void>, continuation?: string): Promise<void> {
    if (parent.hostTask || parent.preparation || parent.collaboration || parent.cwd !== task.cwd) throw new Error("协作主控身份无效");
    const policy = await this.#independentPolicy(task);
    const { thread } = await this.host.client.request<{ thread: CodexThread }>("thread/read", { threadId: parent.threadId, includeTurns: false });
    if (thread.id !== parent.threadId || thread.cwd !== task.cwd) throw new Error("协作主控原生身份不匹配");
    if (task.contract.writableFiles.length) {
      const page = await this.host.client.request<{ data: CodexTurn[] }>("thread/turns/list", { threadId: parent.threadId, limit: 1, sortDirection: "desc", itemsView: "full" });
      if (!page.data[0]) throw new Error("尚无可核对的主控实际写入权限");
      const context = await this.#context(thread, page.data[0].id), sandbox = record(context.sandbox_policy);
      if (!["workspace-write", "workspaceWrite"].includes(String(sandbox.type))) throw new Error("主控实际权限不允许协作写入");
    }
    const execution = await this.host.execution(parent), fixed = await this.host.instructions(parent);
    const provider = parent.provider ?? "openai";
    if (provider === "openai" && (execution.model !== "gpt-6.2-sol" || execution.effort !== "medium") || provider !== "openai" && execution.provider !== provider) throw new Error("协作执行服务或档位不一致");
    const result = await this.host.client.request<NativeSession>("thread/start", {
      cwd: task.cwd, model: execution.model, modelProvider: provider, allowProviderModelFallback: false, historyMode: "paginated", environments: policy.environments,
      approvalPolicy: "never", approvalsReviewer: "user", permissions: policy.permissions,
      config: { ...await this.host.providerConfig?.(provider), ...fixed.config, ...policy.config, model_reasoning_effort: execution.effort }, dynamicTools: [],
      developerInstructions: `${fixed.instructions}\n\n工作台独立协作执行末端。按固定合同完成工作，同范围补充经宿主送达。只写合同文件；网络和权限提升关闭。遇到范围冲突或材料不足时提问并等待主控；不再派任务、不删除文件、不改 Git 历史或远端。合同：${JSON.stringify(task.contract)}`
    });
    if (!result.thread.id || result.thread.id === parent.threadId) throw new Error("协作新会话身份无效");
    const link: ConversationLink = { threadId: result.thread.id, cwd: task.cwd, provider, projectId: task.projectId, createdAt: new Date().toISOString(),
      collaboration: { kind: "independent", taskId: task.taskId, role: "executor" }, echo: parent.echo, echoHooks: parent.echoHooks };
    await this.host.save(link);
    await created(result.thread.id, { ...execution, provider });
    this.#assertSession(result, { ...execution, provider, cwd: task.cwd, writableFiles: task.contract.writableFiles }, policy.profileId);
    await this.#assertIndependentTools(result.thread.id);
    const response = await this.host.client.request<{ turn: { id: string } }>("turn/start", { threadId: result.thread.id,
      model: execution.model, effort: execution.effort, environments: policy.environments, approvalPolicy: "never", approvalsReviewer: "user", permissions: policy.permissions,
        input: [{ type: "text", text: continuation ?? task.contract.goal }] });
    await started(response.turn.id);
  }

  async #assertIndependentTools(threadId: string) {
    const tools = await this.host.client.request<{ data: Array<{ tools: Record<string, unknown> }>; nextCursor: string | null }>("mcpServerStatus/list", { threadId, detail: "full" });
    if (tools.nextCursor || tools.data.some(server => Object.keys(server.tools).length)) throw new Error("协作执行末端仍有外部工具入口");
  }

  async readControllerContinuationSource(parent: ConversationLink): Promise<CodexTurn> {
    if (parent.hostTask || parent.collaboration || parent.preparation) throw new Error("执行末端不能交接主控");
    const { thread } = await this.host.client.request<{ thread: CodexThread }>("thread/read", { threadId: parent.threadId, includeTurns: false });
    if (thread.id !== parent.threadId || thread.cwd !== parent.cwd || await fs.realpath(parent.cwd) !== parent.cwd) throw new Error("原主控身份或目录未核实");
    const page = await this.host.client.request<{ data: CodexTurn[] }>("thread/turns/list", { threadId: parent.threadId, limit: 1, sortDirection: "desc", itemsView: "full" });
    const turn = page.data[0];
    if (!turn || !["completed", "failed", "interrupted", "cancelled"].includes(turn.status)) throw new Error("原执行主控回合尚未结束");
    await this.#context(thread, turn.id);
    return turn;
  }

  async controllerContinuationEvidence(parent: ConversationLink) {
    const turn = await this.readControllerContinuationSource(parent);
    const { thread } = await this.host.client.request<{ thread: CodexThread }>("thread/read", { threadId: parent.threadId, includeTurns: false });
    const context = await this.#context(thread, turn.id);
    return { turn, cwd: context.cwd, model: context.model, effort: context.effort, sandbox: context.sandbox_policy, approvalPolicy: context.approval_policy };
  }

  async #controllerSourcePolicy(parent: ConversationLink) {
    const turn = await this.readControllerContinuationSource(parent);
    const { thread } = await this.host.client.request<{ thread: CodexThread }>("thread/read", { threadId: parent.threadId, includeTurns: false });
    const context = await this.#context(thread, turn.id), policy = record(context.sandbox_policy);
    const actual = await this.host.client.request<NativeSession>("thread/resume", { threadId: parent.threadId, excludeTurns: true, deferGoalContinuation: true });
    const sourceNetwork = sandboxNetworkAccess(policy), actualNetwork = sandboxNetworkAccess(record(actual.sandbox));
    if (typeof context.model !== "string" || !context.model || typeof context.effort !== "string" || !context.effort || actual.thread.id !== parent.threadId || actual.thread.cwd !== parent.cwd || actual.model !== context.model || actual.reasoningEffort !== context.effort || typeof context.approval_policy !== "string" || actual.approvalPolicy !== context.approval_policy ||
      !Array.isArray(actual.thread.environments) || actual.thread.environments.length !== 1 || record(actual.thread.environments[0]).environmentId !== "local" || record(actual.thread.environments[0]).cwd !== parent.cwd || sourceNetwork === undefined || actualNetwork === undefined || actualNetwork !== sourceNetwork) throw new Error("原主控有效模型、审批或权限信息缺失或变化");
    const readOnly = ["read-only", "readOnly"].includes(String(policy.type));
    const roots = policy.writable_roots ?? policy.writableRoots;
    if (readOnly) {
      if (actual.sandbox.type !== "readOnly") throw new Error("原主控实际只读权限与记录不一致");
    } else if (!["workspace-write", "workspaceWrite"].includes(String(policy.type)) || actual.sandbox.type !== "workspaceWrite" || !Array.isArray(roots) || !roots.some(root => typeof root === "string" && path.isAbsolute(root) && inside(root, parent.cwd)) || !actual.sandbox.writableRoots?.some(root => path.isAbsolute(root) && inside(root, parent.cwd))) throw new Error("无法证明项目目录属于原主控实际写入范围");
    return { turn, writable: !readOnly, execution: { model: context.model as string, effort: context.effort as string, provider: parent.provider ?? "openai" as const } };
  }

  #controllerPolicy(link: ConversationLink) {
    const binding = link.controllerContinuation!;
    const profileId = `tuyan-controller-${binding.previewId}`;
    const writableFiles = binding.writable ? [link.cwd] : [];
    const config = { "features.apps": false, "features.plugins": false, web_search: "disabled", "features.multi_agent": false, "features.multi_agent_v2": false, "features.multi_agent_v2_dynamic_tools": false, "features.remote_plugin": false,
      ...(binding.writable ? { default_permissions: profileId, permissions: { [profileId]: { extends: ":read-only", filesystem: { [link.cwd]: "write" }, network: { enabled: false } } } } : {}) };
    return { profileId, writableFiles, config, permissions: binding.writable ? profileId : ":read-only", environments: [{ environmentId: "local", cwd: link.cwd, runtimeWorkspaceRoots: [link.cwd] }] };
  }

  async startControllerContinuation(parent: ConversationLink, previewId: string, sourceTurnId: string, text: string, created: (link: ConversationLink) => Promise<void>, started: (turnId: string) => Promise<void>, attempting: () => Promise<void>): Promise<void> {
    const source = await this.#controllerSourcePolicy(parent);
    if (source.turn.id !== sourceTurnId) throw new Error("原主控回合变化");
    const fixed = await this.host.instructions(parent);
    const isolatedMcp = await this.#isolatedMcpConfig(parent.cwd);
    const link: ConversationLink = { threadId: "", cwd: parent.cwd, projectId: parent.projectId, provider: parent.provider, createdAt: new Date().toISOString(), echo: parent.echo, echoHooks: parent.echoHooks, hostTaskTools: 1,
      controllerContinuation: { previewId, writable: source.writable, state: "candidate" } };
    const policy = this.#controllerPolicy(link), execution = source.execution;
    await attempting();
    const response = await this.host.client.request<NativeSession>("thread/start", { cwd: link.cwd, model: execution.model, modelProvider: execution.provider, allowProviderModelFallback: false, historyMode: "legacy", environments: policy.environments,
      approvalPolicy: "never", approvalsReviewer: "user", permissions: policy.permissions, config: { ...await this.host.providerConfig?.(execution.provider), ...fixed.config, ...policy.config, ...isolatedMcp, model_reasoning_effort: execution.effort },
      dynamicTools: ECHO_TASK_TOOL_SPECS, developerInstructions: `${fixed.instructions}\n\n${ECHO_TASK_INSTRUCTIONS}\n同项目接续主控，权限收窄到本项目，外部服务访问关闭。接管既有任务关系，不重建独立执行者。\n${text}` });
    if (!response.thread.id || response.thread.id === parent.threadId) throw new Error("新主控原生身份无效");
    link.threadId = response.thread.id;
    await this.host.save(link); await created(link);
    this.#assertSession(response, { ...execution, cwd: link.cwd, writableFiles: policy.writableFiles }, policy.profileId);
    await this.#assertIndependentTools(link.threadId);
    const turn = await this.host.client.request<{ turn: { id: string } }>("turn/start", { threadId: link.threadId, model: execution.model, effort: execution.effort, environments: policy.environments,
      approvalPolicy: "never", approvalsReviewer: "user", permissions: policy.permissions, input: [{ type: "text", text }] });
    await started(turn.turn.id);
    await this.assertControllerContinuation(link, turn.turn.id, execution);
  }

  async assertControllerContinuation(link: ConversationLink, turnId: string, expected?: { model: string; effort: string }) {
    const thread = await this.#materializedThread(link.threadId);
    if (thread.id !== link.threadId || thread.cwd !== link.cwd) throw new Error("接续主控原生身份变化");
    const context = await this.#context(thread, turnId, Boolean(expected)), sandbox = record(context.sandbox_policy), policy = this.#controllerPolicy(link);
    if (expected && (context.model !== expected.model || context.effort !== expected.effort) || context.approval_policy !== "never" || sandboxNetworkAccess(sandbox) !== false) throw new Error("接续主控实际回合模型或审批、网络权限未核实");
    if (!policy.writableFiles.length) {
      if (!["read-only", "readOnly"].includes(String(sandbox.type))) throw new Error("接续主控只读权限扩大");
    } else if (!["workspace-write", "workspaceWrite"].includes(String(sandbox.type)) || JSON.stringify(sandbox.writable_roots ?? sandbox.writableRoots) !== JSON.stringify(policy.writableFiles) || sandbox.exclude_tmpdir_env_var !== true || sandbox.exclude_slash_tmp !== true) throw new Error("接续主控项目权限扩大");
    await this.#assertIndependentTools(link.threadId);
    return context;
  }

  async continueController(link: ConversationLink, action: "start" | "steer" | "compact", text: string, expectedTurnId?: string, naturalContext?: string) {
    const page = await this.host.client.request<{ data: CodexTurn[] }>("thread/turns/list", { threadId: link.threadId, limit: 1, sortDirection: "desc", itemsView: "full" });
    const last = page.data[0];
    if (!last || (action === "steer" ? last.id !== expectedTurnId || last.status !== "inProgress" : !["completed", "failed", "interrupted", "cancelled"].includes(last.status))) throw new Error("接续主控回合状态未核实");
    const context = await this.assertControllerContinuation(link, last.id), policy = this.#controllerPolicy(link);
    if (action === "steer") return this.host.client.request<{ turnId: string }>("turn/steer", { threadId: link.threadId, expectedTurnId, input: [{ type: "text", text }] });
    const fixed = await this.host.instructions(link), execution = { model: context.model as string, effort: context.effort as string, provider: link.provider ?? "openai" as const };
    const isolatedMcp = await this.#isolatedMcpConfig(link.cwd);
    const session = await this.host.client.request<NativeSession>("thread/resume", { threadId: link.threadId, excludeTurns: true, deferGoalContinuation: true, model: execution.model, modelProvider: execution.provider, approvalPolicy: "never", approvalsReviewer: "user", permissions: policy.permissions,
      config: { ...await this.host.providerConfig?.(execution.provider), ...fixed.config, ...policy.config, ...isolatedMcp, model_reasoning_effort: execution.effort }, developerInstructions: `${fixed.instructions}\n\n${ECHO_TASK_INSTRUCTIONS}` });
    this.#assertSession(session, { ...execution, cwd: link.cwd, writableFiles: policy.writableFiles }, policy.profileId);
    await this.#assertIndependentTools(link.threadId);
    if (action === "compact") { await this.host.client.request("thread/compact/start", { threadId: link.threadId }); return { ok: true as const }; }
    const result = await this.host.client.request<{ turn: { id: string } }>("turn/start", { threadId: link.threadId, model: execution.model, effort: execution.effort, permissions: policy.permissions, environments: policy.environments,
      approvalPolicy: "never", approvalsReviewer: "user", input: [{ type: "text", text }, ...(naturalContext ? [{type:"text", text:naturalContext}] : [])] });
    await this.assertControllerContinuation(link, result.turn.id, execution);
    return { turnId: result.turn.id };
  }

  async readIndependent(task: CollaborationTask, waitForContext = false): Promise<CodexTurn> {
    if (!task.executorThreadId || !task.currentTurnId || !task.execution) throw new Error("协作原生回执尚不完整");
    const link = (await this.host.links()).find(l => l.threadId === task.executorThreadId);
    if (link?.collaboration?.taskId !== task.taskId || link.cwd !== task.cwd) throw new Error("协作执行会话归属不匹配");
    const thread = await this.#materializedThread(task.executorThreadId);
    if (thread.id !== task.executorThreadId || thread.cwd !== task.cwd) throw new Error("协作原生会话身份变化");
    const page = await this.host.client.request<{ data: CodexTurn[] }>("thread/turns/list", { threadId: task.executorThreadId, limit: 1, sortDirection: "desc", itemsView: "full" });
    const turn = page.data[0];
    if (turn?.id !== task.currentTurnId) throw new Error("协作执行回合变化，拒绝操作其它回合");
    const context = await this.#context(thread, turn.id, waitForContext);
    if (context.model !== task.execution.model || context.effort !== task.execution.effort) throw new Error("协作实际执行档位未核实");
    const sandbox = record(context.sandbox_policy);
    if (context.approval_policy !== "never") throw new Error("协作实际审批权限扩大或未核实");
    if (sandbox.network_access === true || sandbox.networkAccess === true) throw new Error("协作实际网络权限扩大");
    if (!task.contract.writableFiles.length) {
      if (!["read-only", "readOnly"].includes(String(sandbox.type))) throw new Error("协作实际只读权限扩大");
    } else {
      const roots = sandbox.writable_roots ?? sandbox.writableRoots;
      if (!["workspace-write", "workspaceWrite"].includes(String(sandbox.type)) || !Array.isArray(roots) || JSON.stringify([...roots].sort()) !== JSON.stringify([...task.contract.writableFiles].sort()) || sandbox.exclude_tmpdir_env_var !== true || sandbox.exclude_slash_tmp !== true) throw new Error("协作实际单文件权限扩大");
    }
    return turn;
  }

  async sendIndependent(task: CollaborationTask, text: string): Promise<{ turnId: string; newTurn: false } | { turnId: string; newTurn: true; previousTurn: CodexTurn }> {
    const turn = await this.readIndependent(task), policy = await this.#independentPolicy(task);
    if (turn.status === "inProgress") {
      const response = await this.host.client.request<{ turnId: string }>("turn/steer", { threadId: task.executorThreadId, expectedTurnId: task.currentTurnId, input: [{ type: "text", text }] });
      if (response.turnId !== task.currentTurnId) throw new Error("协作补充回执回合不匹配");
      return { turnId: response.turnId, newTurn: false };
    }
    if (!["completed", "failed", "interrupted", "cancelled"].includes(turn.status)) throw new Error("协作回合状态无法确认");
    const link = (await this.host.links()).find(l => l.threadId === task.executorThreadId)!;
    const fixed = await this.host.instructions(link), execution = task.execution!;
    const resumed = await this.host.client.request<NativeSession>("thread/resume", { threadId: task.executorThreadId, excludeTurns: true, deferGoalContinuation: true,
      model: execution.model, modelProvider: execution.provider ?? "openai", approvalPolicy: "never", approvalsReviewer: "user", permissions: policy.permissions,
      config: { ...await this.host.providerConfig?.(execution.provider ?? "openai"), ...fixed.config, ...policy.config, model_reasoning_effort: execution.effort } });
    this.#assertSession(resumed, { ...execution, cwd: task.cwd, writableFiles: task.contract.writableFiles }, policy.profileId);
    await this.#assertIndependentTools(task.executorThreadId!);
    const response = await this.host.client.request<{ turn: { id: string } }>("turn/start", { threadId: task.executorThreadId, model: execution.model, effort: execution.effort,
      approvalPolicy: "never", approvalsReviewer: "user", permissions: policy.permissions, environments: policy.environments, input: [{ type: "text", text }] });
    return { turnId: response.turn.id, newTurn: true, previousTurn: turn };
  }

  async stopIndependent(task: CollaborationTask): Promise<CodexTurn> {
    const turn = await this.readIndependent(task);
    if (turn.status === "inProgress") await this.host.client.request("turn/interrupt", { threadId: task.executorThreadId, turnId: task.currentTurnId });
    return this.readIndependent(task);
  }

  async #locate(taskId: string, callerThreadId: string) {
    const links = await this.host.links();
    const child = this.host.authorize
      ? links.find(link => link.hostTask?.id === taskId)
      : links.find(link => link.hostTask?.id === taskId && link.hostTask.parentThreadId === callerThreadId);
    if (!child?.hostTask) throw new Error("子任务不属于此父会话");
    return child;
  }

  async #permit(child: ConversationLink, callerThreadId: string, action: HostTaskAccess, context?: HostTaskCallContext) {
    if (!this.host.authorize) return action;
    const access = await this.host.authorize({
      callerThreadId, callerTurnId: context?.turnId, nonce: context?.nonce, action,
      internal: context?.internal, userInterrupt: context?.userInterrupt, task: child.hostTask!, child
    });
    if (action === "stop" && access !== "stop") throw new Error("当前会话没有停止权限");
    return access;
  }

  async read(parentThreadId: string, requestedId: string, wait = false, context?: HostTaskCallContext) {
    const cursor = /^([a-f0-9-]{36})@(\d+)$/.exec(requestedId);
    const taskId = cursor?.[1] ?? requestedId;
    const resultOffset = cursor ? Number(cursor[2]) : 0;
    if (!Number.isSafeInteger(resultOffset) || resultOffset < 0) throw new Error("子任务结果游标无效");
    const child = await this.#locate(taskId, parentThreadId);
    await this.#permit(child, parentThreadId, "read", context);
    const task = child.hostTask!;
    if (!task.turnId || task.error) return { task: structuredClone(task), childThreadId: child.threadId, result: "" };
    if (wait && task.status === "running") {
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); this.host.client.off("event", listener); this.host.client.off("disconnect", done); resolve(); };
        const listener = (event: ConversationEvent) => { if (event.method === "turn/completed" && event.params.threadId === child.threadId && record(event.params.turn).id === task.turnId) done(); };
        const timer = setTimeout(done, 30000); this.host.client.on("event", listener); this.host.client.once("disconnect", done);
      });
      await this.#permit(child, parentThreadId, "read", context);
    }
    const { thread } = await this.host.client.request<{ thread: CodexThread }>("thread/read", { threadId: child.threadId, includeTurns: false });
    if (thread.id !== child.threadId || thread.cwd !== task.cwd) throw new Error("子任务原生身份不匹配");
    const page = await this.host.client.request<{ data: CodexTurn[] }>("thread/turns/list", { threadId: child.threadId, limit: 1, sortDirection: "desc", itemsView: "full" });
    const turn = page.data.find((turn) => turn.id === task.turnId);
    if (!turn) throw new Error("子任务回合身份不匹配");
    const native = await this.#context(thread, task.turnId);
    if (native.model !== task.model || native.effort !== task.effort) throw new Error("子任务真实 turn_context 模型或等级与目标不一致");
    task.execution = { model: native.model as string, effort: native.effort as string, evidence: "turn_context" };
    task.status = turn.status === "completed" ? "completed" : turn.status === "inProgress" ? "running" : turn.status === "interrupted" ? "interrupted" : "errored";
    await this.host.save(child); this.host.publish(task);
    const result = turn.status === "inProgress" ? "" : (turn.items ?? [])
      .filter((item) => item.type === "agentMessage" && item.phase === "final_answer" && typeof item.text === "string")
      .map((item) => item.text as string).join("\n\n");
    if (resultOffset > result.length || /^[\uDC00-\uDFFF]/.test(result.slice(resultOffset, resultOffset + 1)))
      throw new Error("子任务结果游标超出可读取范围");
    let end = Math.min(result.length, resultOffset + 8000);
    if (/^[\uDC00-\uDFFF]/.test(result.slice(end, end + 1))) end--;
    const nextResultOffset = end < result.length ? end : null;
    return { task: structuredClone(task), childThreadId: child.threadId, result: result.slice(resultOffset, end),
      resultTruncated: nextResultOffset !== null,
      nextResultTaskId: nextResultOffset === null ? null : `${taskId}@${nextResultOffset}` };
  }

  async stop(parentThreadId: string, taskId: string, context?: HostTaskCallContext) {
    const run = this.host.runHostTaskStop ?? (work => work());
    return run(() => this.#stopOnce(parentThreadId, taskId, context));
  }

  async #stopOnce(parentThreadId: string, taskId: string, context?: HostTaskCallContext) {
    const child = await this.#locate(taskId, parentThreadId);
    if (!child.hostTask?.turnId) throw new Error("子任务不存在或尚未启动");
    await this.#permit(child, parentThreadId, "stop", context);
    const page = await this.host.client.request<{ data: CodexTurn[] }>("thread/turns/list", { threadId: child.threadId, limit: 1, sortDirection: "desc", itemsView: "full" });
    if (page.data[0]?.id !== child.hostTask.turnId) throw new Error("子任务回合已变化，拒绝中断");
    await this.#permit(child, parentThreadId, "stop", context);
    if (page.data[0].status === "inProgress") await this.host.client.request("turn/interrupt", { threadId: child.threadId, turnId: child.hostTask.turnId });
    return this.read(parentThreadId, taskId, false, { turnId: context?.turnId, nonce: context?.nonce, userInterrupt: context?.userInterrupt });
  }
}
