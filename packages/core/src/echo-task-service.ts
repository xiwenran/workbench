import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { CodexConversationClient } from "./codex-conversation-client.js";
import type { CodexThread, CodexTurn, ConversationEvent, ConversationLink } from "./conversation-types.js";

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
  { type: "function", name: "tuyan_read_task", description: "读取当前父会话的实际子任务状态和公开结果。等待最多 30 秒，未结束时继续返回运行中，不把父轮结束当子任务成功。", inputSchema: {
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
};
const inside = (root: string, file: string) => { const relative = path.relative(root, file); return relative === "" || relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative); };
const protectedFile = (file: string) => /(?:^|[\\/])(?:\.env[^\\/]*|\.ssh|\.git|\.codex|\.claude|\.agents|[^\\/]*(?:credentials|secrets)[^\\/]*)(?:[\\/]|$)|\.(?:key|pem)$/i.test(file);
const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};

/** 宿主关联与原生执行记录分别保存；不构造官方 subagent 来源。 */
export class EchoTaskService {
  hasPendingStarts(){return this.#starting.size>0;}
  #launches = new Map<string, Promise<EchoHostTask>>();
  #starting = new Set<string>();
  constructor(readonly host: TaskHost) {}

  async #context(thread: CodexThread, turnId: string): Promise<Record<string, unknown>> {
    const home = await fs.realpath(this.host.home);
    if (typeof thread.path !== "string" || !path.isAbsolute(thread.path)) throw new Error("执行记录路径缺失");
    const file = await fs.realpath(thread.path);
    if (!inside(path.join(home, "sessions"), file) || !(await fs.stat(file)).isFile()) throw new Error("执行记录不属于工作台独立运行目录");
    if ((await fs.stat(file)).size > 30_000_000) throw new Error("执行记录过大，无法核对身份");
    const rows = (await fs.readFile(file, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
    if (!rows.some((r) => r.type === "session_meta" && r.payload?.id === thread.id)) throw new Error("执行记录身份不匹配");
    const context = rows.filter((r) => r.type === "turn_context" && r.payload?.turn_id === turnId).at(-1)?.payload;
    if (!context || context.cwd !== thread.cwd) throw new Error("真实回合身份或执行目录未核实");
    return context;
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
    if (parent.preparation || parent.hostTask) throw new Error("只读准备和执行末端没有派发入口");
    const links = await this.host.links();
    const old = links.find((link) => link.hostTask?.requestId === requestId && link.hostTask.parentThreadId === parentThreadId && link.hostTask.parentTurnId === parentTurnId);
    if (old?.hostTask) return old.hostTask;
    if (links.filter((link) => ["pendingInit", "running"].includes(link.hostTask?.status ?? "")).length + this.#starting.size >= 5) throw new Error("工作台子任务执行槽已满，请等待现有任务");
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
      if (provider === 'openai' && (target.model !== "gpt-6.1-sol" || target.effort !== "medium")) throw new Error("宿主执行需要账户真实支持的 Sol／medium，不自动换档");
      if (provider !== 'openai' && target.provider !== provider) throw new Error('子任务 AI 服务与父会话不一致。');
      const fixed = await this.host.instructions(parent);
      const taskId = randomUUID(); const profileId = `tuyan-task-${taskId}`;
      const profile = { extends: ":read-only", filesystem: Object.fromEntries(writableFiles.map((file) => [file, "write"])), network: { enabled: false } };
      const config = { ...await this.host.providerConfig?.(provider), ...fixed.config, "features.apps": false, "features.plugins": false, web_search: "disabled",
        "features.multi_agent": false, "features.multi_agent_v2": false, "features.multi_agent_v2_dynamic_tools": false, "features.remote_plugin": false, model_reasoning_effort: target.effort,
        ...(writableFiles.length ? { default_permissions: profileId, permissions: { [profileId]: profile } } : {}) };
      // 创建前再次确认父回合与连接，防止长读取期间原请求失效。
      await this.host.parent(parentThreadId, parentTurnId, nonce);
      const started = await this.host.client.request<NativeSession>("thread/start", {
        cwd, model: target.model, modelProvider: provider, allowProviderModelFallback: false, historyMode: "paginated", environments: childEnvironment,
        approvalPolicy: "never", approvalsReviewer: "user", permissions: writableFiles.length ? profileId : ":read-only", config,
        dynamicTools: [], developerInstructions: `${fixed.instructions}\n\n工作台宿主管理执行末端。执行模型：${target.model}，思考强度：${target.effort}。只执行以下合同，不派子代理或创建新任务，不删除文件，不改 Git 历史或远端。网络与权限提升关闭。可写文件：${JSON.stringify(writableFiles)}。其他文件只读。材料不足、范围冲突或权限失败时停止并报告。\n任务：${args.message}`
      });
      const task: EchoHostTask = { kind: "tuyan-host", id: taskId, requestId, parentThreadId, parentTurnId, name: args.name.trim(), cwd,
        writableFiles, provider, model: target.model, effort: target.effort, status: "pendingInit" };
      child = { threadId: started.thread.id, provider, cwd, createdAt: new Date().toISOString(), hostTask: task,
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

  #assertSession(session: NativeSession, task: EchoHostTask, profileId: string) {
    if((task.provider??'openai')!=='openai'&&session.thread.modelProvider!==task.provider)throw new Error('子任务实际 AI 服务与父会话不一致。');
    if (session.model !== task.model || session.reasoningEffort !== task.effort || session.approvalPolicy !== "never" || session.thread.cwd !== task.cwd || session.sandbox.networkAccess !== false ||
      !Array.isArray(session.thread.environments) || session.thread.environments.length !== 1 || record(session.thread.environments[0]).environmentId !== "local" || record(session.thread.environments[0]).cwd !== task.cwd) throw new Error("子任务实际模型、权限或环境与合同不一致");
    const sandbox = session.sandbox;
    if (!task.writableFiles.length) { if (sandbox.type !== "readOnly") throw new Error("只读子任务实际权限扩大"); }
    else if (session.activePermissionProfile?.id !== profileId || session.activePermissionProfile.extends !== ":read-only" || sandbox.type !== "workspaceWrite" ||
      sandbox.excludeTmpdirEnvVar !== true || sandbox.excludeSlashTmp !== true || JSON.stringify([...(sandbox.writableRoots ?? [])].sort()) !== JSON.stringify([...task.writableFiles].sort())) throw new Error("子任务单文件权限未准确生效");
  }

  async read(parentThreadId: string, taskId: string, wait = false) {
    const child = (await this.host.links()).find((link) => link.hostTask?.id === taskId && link.hostTask.parentThreadId === parentThreadId);
    if (!child?.hostTask) throw new Error("子任务不属于此父会话");
    const task = child.hostTask;
    if (!task.turnId || task.error) return { task: structuredClone(task), result: "" };
    if (wait && task.status === "running") {
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); this.host.client.off("event", listener); this.host.client.off("disconnect", done); resolve(); };
        const listener = (event: ConversationEvent) => { if (event.method === "turn/completed" && event.params.threadId === child.threadId && record(event.params.turn).id === task.turnId) done(); };
        const timer = setTimeout(done, 30000); this.host.client.on("event", listener); this.host.client.once("disconnect", done);
      });
    }
    const { thread } = await this.host.client.request<{ thread: CodexThread }>("thread/read", { threadId: child.threadId, includeTurns: false });
    if (thread.id !== child.threadId || thread.cwd !== task.cwd) throw new Error("子任务原生身份不匹配");
    const page = await this.host.client.request<{ data: CodexTurn[] }>("thread/turns/list", { threadId: child.threadId, limit: 1, sortDirection: "desc", itemsView: "full" });
    const turn = page.data.find((turn) => turn.id === task.turnId);
    if (!turn) throw new Error("子任务回合身份不匹配");
    const context = await this.#context(thread, task.turnId);
    if (context.model !== task.model || context.effort !== task.effort) throw new Error("子任务真实 turn_context 模型或等级与目标不一致");
    task.execution = { model: context.model as string, effort: context.effort as string, evidence: "turn_context" };
    task.status = turn.status === "completed" ? "completed" : turn.status === "inProgress" ? "running" : turn.status === "interrupted" ? "interrupted" : "errored";
    await this.host.save(child); this.host.publish(task);
    const result = (turn.items ?? []).filter((item) => item.type === "agentMessage" && item.phase === "final_answer" && typeof item.text === "string").map((item) => item.text as string).join("\n\n");
    return { task: structuredClone(task), childThreadId: child.threadId, result: result.slice(0, 16000), resultTruncated: result.length > 16000 };
  }

  async stop(parentThreadId: string, taskId: string) {
    const link = (await this.host.links()).find((link) => link.hostTask?.id === taskId && link.hostTask.parentThreadId === parentThreadId);
    if (!link?.hostTask?.turnId) throw new Error("子任务不存在或尚未启动");
    const page = await this.host.client.request<{ data: CodexTurn[] }>("thread/turns/list", { threadId: link.threadId, limit: 1, sortDirection: "desc", itemsView: "full" });
    if (page.data[0]?.id !== link.hostTask.turnId) throw new Error("子任务回合已变化，拒绝中断");
    if (page.data[0].status === "inProgress") await this.host.client.request("turn/interrupt", { threadId: link.threadId, turnId: link.hostTask.turnId });
    return this.read(parentThreadId, taskId);
  }
}
