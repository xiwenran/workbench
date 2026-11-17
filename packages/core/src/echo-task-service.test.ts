import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { EchoTaskService, type HostTaskCall } from "./echo-task-service.js";
import { CodexRpcError, type CodexConversationClient } from "./codex-conversation-client.js";
import type { ConversationLink, CodexThread, CollaborationTask } from "./conversation-types.js";

async function fixture(provider: 'openai' | 'deepseek' = 'openai') {
  const selectedModel = provider === 'deepseek' ? 'deepseek-flash' : 'gpt-6.1-sol', selectedEffort = provider === 'deepseek' ? 'high' : 'medium';
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-host-task-")));
  const home = path.join(root, "managed"); const cwd = path.join(root, "work");
  await fs.mkdir(path.join(home, "sessions"), { recursive: true }); await fs.mkdir(cwd);
  const links: ConversationLink[] = [{ threadId: "parent", provider, cwd, createdAt: "now" }];
  const threads = new Map<string, CodexThread>();
  const log = async (id: string, turn: string, policy = "workspace-write", model = selectedModel, effort = selectedEffort) => {
    const file = path.join(home, "sessions", `rollout-${id}.jsonl`);
    await fs.writeFile(file, [{ type: "session_meta", payload: { id, model_provider: provider } }, { type: "turn_context", payload: { turn_id: turn, cwd, sandbox_policy: { type: policy }, model, effort } }].map((row) => JSON.stringify(row)).join("\n") + "\n");
    threads.set(id, { id, cwd, modelProvider: provider, path: file, environments: [{ environmentId: "local", cwd, runtimeWorkspaceRoots: [cwd] }], turns: [] });
  };
  await log("parent", "parent-turn");
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let broad = false; let wrongModel = false; let externalTool = false; let turnStatus = "completed"; let listedTurn = "child-turn";
  let resultText = "真实结果";
  class Client extends EventEmitter {
    async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
      calls.push({ method, params });
      if (method === "config/read") return { config: {} } as T;
      if (method === "thread/read") return { thread: threads.get(String(params.threadId)) } as T;
      if (method === "mcpServerStatus/list") return { data: externalTool && params.threadId === "child" ? [{ tools: { forbidden: {} } }] : [], nextCursor: null } as T;
      if (method === "thread/start") {
        await log("child", "child-turn");
        const config = params.config as { permissions?: Record<string, { filesystem: Record<string, string> }> };
        const profile = config.permissions ? Object.values(config.permissions)[0] : undefined;
        return { thread: threads.get("child"), model: wrongModel ? "other" : selectedModel, reasoningEffort: selectedEffort, approvalPolicy: "never",
          activePermissionProfile: { id: params.permissions, extends: ":read-only" }, sandbox: profile ? { type: "workspaceWrite", writableRoots: broad ? [cwd] : Object.keys(profile.filesystem), networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true } : { type: "readOnly", networkAccess: false } } as T;
      }
      if (method === "turn/start") return { turn: { id: "child-turn" } } as T;
      if (method === "thread/turns/list") return { data: [{ id: listedTurn, status: turnStatus, items: [{ type: "agentMessage", phase: "commentary", text: "过程正文" }, { type: "agentMessage", phase: "final_answer", text: resultText }, { type: "reasoning", text: "PRIVATE" }] }] } as T;
      if (method === "turn/interrupt") { turnStatus = "interrupted"; return {} as T; }
      throw new Error(method);
    }
  }
  const client = new Client();
  let parentValid = true;
  const service = new EchoTaskService({ home, client: client as unknown as CodexConversationClient,
    parent: async () => { if (!parentValid) throw new Error("父回合失效"); return links[0]!; },
    links: async () => structuredClone(links), save: async (link) => { const index = links.findIndex((entry) => entry.threadId === link.threadId); if (index < 0) links.push(structuredClone(link)); else links[index] = structuredClone(link); },
    instructions: async () => ({ instructions: "固定规则", config: {} }), execution: async () => ({ model: selectedModel, effort: selectedEffort, provider }), publish: () => {}
  });
  const spawn = (files: string[] = [], id = "call") => service.spawn("parent", "parent-turn", id, "nonce", { name: "测试", message: "只完成合同", writableFiles: files });
  return { root, home, cwd, links, log, calls, service, spawn, setResult: (value: string) => { resultText = value; }, invalidate: () => { parentValid = false; }, broaden: () => { broad = true; }, wrongModel: () => { wrongModel = true; }, external: () => { externalTool = true; }, running: () => { turnStatus = "inProgress"; }, driftTurn: () => { listedTurn = "other-turn"; } };
}

async function authorizedFixture() {
  const f = await fixture();
  const authorized: HostTaskCall[] = [];
  let access: "read" | "stop" | Error = "stop";
  let stopRuns = 0;
  const inner = f.service.host;
  const service = new EchoTaskService({
    ...inner,
    authorize: async (call) => {
      authorized.push(call);
      if (access instanceof Error) throw access;
      return access;
    },
    runHostTaskStop: async work => { stopRuns++; return work(); }
  });
  const spawn = (files: string[] = [], id = "call") => service.spawn("parent", "parent-turn", id, "nonce", { name: "测试", message: "只完成合同", writableFiles: files });
  return {
    ...f, service, spawn, authorized,
    allow: (value: "read" | "stop") => { access = value; },
    deny: (error: Error) => { access = error; },
    stopRuns: () => stopRuns
  };
}

test("宿主默认只读，准确回读子回合与真实模型；不输出过程或隐藏推理", async () => {
  const f = await fixture(); const task = await f.spawn();
  const result = await f.service.read("parent", task.id);
  assert.equal(result.task.status, "completed"); assert.equal(result.result, "真实结果");
  assert.deepEqual(result.task.execution, { model: "gpt-6.1-sol", effort: "medium", evidence: "turn_context" });
  const start = f.calls.find((call) => call.method === "thread/start")!.params;
  assert.equal(start.historyMode, "legacy");
  assert.equal(start.permissions, ":read-only"); assert.equal(start.approvalPolicy, "never"); assert.deepEqual(start.dynamicTools, []);
  assert.equal((start.config as Record<string, unknown>)["features.multi_agent"], false);
  await assert.rejects(f.service.read("other-parent", task.id), /不属于/);
});
test('DeepSeek 子任务继承服务和实际模型并保留只读、禁再次派发权限', async () => {
  const f = await fixture('deepseek'), task = await f.spawn();
  const result = await f.service.read('parent', task.id);
  assert.equal(result.task.provider, 'deepseek'); assert.equal(result.task.status, 'completed');
  assert.deepEqual(result.task.execution, { model: 'deepseek-flash', effort: 'high', evidence: 'turn_context' });
  const start = f.calls.find(call => call.method === 'thread/start')!.params;
  assert.equal(start.modelProvider, 'deepseek'); assert.equal(start.allowProviderModelFallback, false);
  assert.equal(start.permissions, ':read-only'); assert.equal(start.approvalPolicy, 'never'); assert.deepEqual(start.dynamicTools, []);
  assert.match(String(start.developerInstructions), /deepseek-flash/); assert.doesNotMatch(String(start.developerInstructions), /目标档位：Sol/);
});

test("宿主创建前关闭合并配置中的 MCP，特殊名称准确引用且固定配置不能重新开启", async () => {
  const f = await fixture(), request = f.service.host.client.request.bind(f.service.host.client);
  const names = ["inherited", 'server.with."quote"\\slash'];
  f.service.host.client.request = async <T>(method: string, params: object | null | undefined): Promise<T> => {
    if (method === "config/read") {
      assert.deepEqual(params, { cwd: f.cwd, includeLayers: true });
      return { config: { mcp_servers: Object.fromEntries(names.map(name => [name, { enabled: true }])) } } as T;
    }
    return request<T>(method, params);
  };
  const enabled = Object.fromEntries(names.map(name => [`mcp_servers.${JSON.stringify(name)}.enabled`, true]));
  f.service.host.providerConfig = async () => enabled;
  f.service.host.instructions = async () => ({ instructions: "固定规则", config: enabled });
  await f.spawn();
  const config = f.calls.find(call => call.method === "thread/start")!.params.config as Record<string, unknown>;
  for (const name of names) assert.equal(config[`mcp_servers.${JSON.stringify(name)}.enabled`], false);
  assert.equal(config["features.shell_tool"], undefined);
  assert.equal(config["features.unified_exec"], undefined);
  assert.equal(f.calls.some(call => call.method === "turn/start"), true);
});

test("MCP 合并配置读取失败或形状错误时在创建子线程前明确拒绝", async () => {
  for (const value of [undefined, null, [], {}, { config: null }, { config: [] }, { config: { mcp_servers: null } },
    { config: { mcp_servers: [] } }, { config: { mcp_servers: { bad: null } } }, { config: { mcp_servers: { bad: [] } } }]) {
    const f = await fixture(), request = f.service.host.client.request.bind(f.service.host.client);
    f.service.host.client.request = async <T>(method: string, params: object | null | undefined): Promise<T> => {
      if (method === "config/read") return value as T;
      return request<T>(method, params);
    };
    await assert.rejects(f.spawn(), /(?:子任务|执行会话)无法确认工具边界.*(?:配置|声明)/);
    assert.equal(f.calls.some(call => call.method === "thread/start" || call.method === "turn/start"), false);
  }
  const f = await fixture(), request = f.service.host.client.request.bind(f.service.host.client);
  f.service.host.client.request = async <T>(method: string, params: object | null | undefined): Promise<T> => {
    if (method === "config/read") throw new Error("config/read unavailable");
    return request<T>(method, params);
  };
  await assert.rejects(f.spawn(), /(?:子任务|执行会话)无法读取合并配置.*config\/read unavailable/);
  assert.equal(f.calls.some(call => call.method === "thread/start" || call.method === "turn/start"), false);
});

test("写入收窄到指定文件，父只读及保护路径拒绝，目录权限扩大拒绝实际启动", async () => {
  const f = await fixture(); const file = path.join(f.cwd, "allowed.txt"); await fs.writeFile(file, "old");
  await f.spawn([file]); const start = f.calls.find((call) => call.method === "thread/start")!.params;
  assert.deepEqual(Object.values((start.config as { permissions: Record<string, { filesystem: unknown }> }).permissions)[0]!.filesystem, { [file]: "write" });
  const readonly = await fixture(); await readonly.log("parent", "parent-turn", "read-only");
  await assert.rejects(readonly.spawn([path.join(readonly.cwd, "file.txt")]), /父会话没有/); assert.equal(readonly.calls.some((call) => call.method === "thread/start"), false);
  const protectedCase = await fixture(); await assert.rejects(protectedCase.spawn([path.join(protectedCase.cwd, ".env")]), /保护路径/);
  const broad = await fixture(); broad.broaden(); await assert.rejects(broad.spawn([path.join(broad.cwd, "new.txt")]), /单文件权限/);
  assert.equal(broad.calls.some((call) => call.method === "turn/start"), false); assert.equal(broad.links[1]!.hostTask!.status, "errored");
});

test("同调用只建一次，父回合失效、执行末端、外部工具和模型变化均拒绝", async () => {
  const f = await fixture(); const [a, b] = await Promise.all([f.spawn(), f.spawn()]); assert.equal(a.id, b.id);
  assert.equal(f.calls.filter((call) => call.method === "thread/start").length, 1);
  const invalid = await fixture(); invalid.invalidate(); await assert.rejects(invalid.spawn(), /父回合失效/);
  const endpoint = await fixture(); endpoint.links[0]!.hostTask = a; await assert.rejects(endpoint.spawn(), /执行末端/);
  const external = await fixture(); external.external(); await assert.rejects(external.spawn(), /外部工具/); assert.equal(external.calls.some((call) => call.method === "turn/start"), false);
  const model = await fixture(); model.wrongModel(); await assert.rejects(model.spawn(), /实际模型/); assert.equal(model.calls.some((call) => call.method === "turn/start"), false);
});

test("真实执行身份变化不算成功，停止只中断准确回合，失败结果保留原状态", async () => {
  const f = await fixture(); const task = await f.spawn();
  await f.log("child", "child-turn", "read-only", "different");
  await assert.rejects(f.service.read("parent", task.id), /真实 turn_context/);
  const stop = await fixture(); stop.running(); const active = await stop.spawn();
  const result = await stop.service.stop("parent", active.id); assert.equal(result.task.status, "interrupted");
  assert.deepEqual(stop.calls.find((call) => call.method === "turn/interrupt")!.params, { threadId: "child", turnId: "child-turn" });
});

test("普通宿主和独立执行末端均不能绕过用户入口再建独立任务", async () => {
  const f = await fixture(), task = await f.spawn();
  f.links[0]!.hostTask = task; const before = f.calls.length;
  await assert.rejects(f.service.startIndependent(f.links[0]!, {} as CollaborationTask, async () => {}, async () => {}), /主控身份/);
  assert.equal(f.calls.length, before);
  const independent = { ...f.links[0]!, hostTask: undefined, collaboration: { kind: "independent" as const, taskId: "independent-task", role: "executor" as const } };
  await assert.rejects(f.service.startIndependent(independent, {} as CollaborationTask, async () => {}, async () => {}), /主控身份/);
  assert.equal(f.calls.length, before);
});

async function independentFixture() {
  const f = await fixture(); await f.spawn();
  const file = path.join(f.home, "sessions", "rollout-child.jsonl");
  const meta = { type: "session_meta", payload: { id: "child" } };
  const context = { type: "turn_context", payload: { turn_id: "child-turn", cwd: f.cwd, model: "gpt-6.1-sol", effort: "medium", approval_policy: "never", sandbox_policy: { type: "read-only", network_access: false } } };
  const write = (rows: unknown[]) => fs.writeFile(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  await write([meta, context]);
  f.links[1] = { threadId: "child", cwd: f.cwd, createdAt: "now", collaboration: { kind: "independent", taskId: "independent-task", role: "executor" } };
  const task: CollaborationTask = { kind: "independent", taskId: "independent-task", revision: 1, controllerThreadId: "parent", executorThreadId: "child", cwd: f.cwd,
    contract: { name: "读取", goal: "核对资料", references: [], writableFiles: [], completionCriteria: ["有结果"], resultLocations: [] }, contractHash: "hash", previewId: "preview", generation: 1, currentTurnId: "child-turn",
    executionState: "running", reviewState: "unreviewed", execution: { model: "gpt-6.1-sol", effort: "medium" }, evidenceRefs: [], createdAt: "now", updatedAt: "now" };
  const body = (first = file, second = first) => `failed to read thread: thread-store internal error: failed to read session metadata ${first}: rollout at ${second} is empty`;
  return { ...f, file, meta, context, write, task, body };
}

test("仅完整空 rollout 原生错误按相同路径有限重读，相似 migration 错误只读一次", async () => {
  const f = await independentFixture(), request = f.service.host.client.request.bind(f.service.host.client);
  let reads = 0;
  const exact = new CodexRpcError(-32603, "thread/read", f.body());
  f.service.host.client.request = async <T>(method: string, params: object | null | undefined): Promise<T> => {
    if (method === "thread/read" && ++reads <= 2) throw exact;
    return request<T>(method, params);
  };
  assert.equal((await f.service.readIndependent(f.task)).id, "child-turn"); assert.equal(reads, 3);
  for (const error of [
    new CodexRpcError(-32603, "thread/read", "failed to read thread: thread-store internal error: rollout migration is empty"),
    new CodexRpcError(-32603, "thread/read", f.body(f.file, path.join(f.home, "sessions", "rollout-other.jsonl"))),
    new CodexRpcError(-32603, "thread/read", `${f.body()} extra`),
    new CodexRpcError(-32603, "thread/read", `${f.body()}\n`),
    new CodexRpcError(-32602, "thread/read", f.body()),
    new CodexRpcError(-32603, "thread/resume", f.body()),
    new Error(exact.message)
  ]) {
    reads = 0;
    f.service.host.client.request = async <T>(method: string, params: object | null | undefined): Promise<T> => {
      if (method === "thread/read" && ++reads === 1) throw error;
      return request<T>(method, params);
    };
    await assert.rejects(f.service.readIndependent(f.task), actual => actual === error);
    assert.equal(reads, 1);
  }
});

test("候选只等待准确 turn_context；身份或目录不匹配立即拒绝", async t => {
  const f = await independentFixture(), original = fs.open.bind(fs);
  let reads = 0;
  const open = t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    if (args[0] === f.file) reads++;
    return original(...args);
  });
  await f.write([f.meta, { ...f.context, payload: { ...f.context.payload, turn_id: "old-turn" } }]);
  const writing = new Promise<void>((resolve, reject) => setTimeout(() => { f.write([f.meta, f.context]).then(resolve, reject); }, 50));
  assert.equal((await f.service.readIndependent(f.task, true)).id, "child-turn"); await writing;
  assert.ok(reads >= 2);
  for (const [rows, expected] of [
    [[{ ...f.meta, payload: { id: "different-thread" } }, f.context], /执行记录身份不匹配/],
    [[f.meta, { ...f.context, payload: { ...f.context.payload, cwd: path.join(f.cwd, "other") } }], /执行目录未核实/]
  ] as const) {
    await f.write([...rows]); reads = 0;
    await assert.rejects(f.service.readIndependent(f.task, true), expected); assert.equal(reads, 1);
  }
  await f.write([f.meta, { ...f.context, payload: { ...f.context.payload, turn_id: "old-turn" } }]); reads = 0;
  await assert.rejects(f.service.readIndependent(f.task, true), /真实回合身份或执行目录未核实/);
  assert.equal(reads, 21); open.mock.restore();
});

test("超过 30 MB 的父回合可派发，并按游标读完原生结果", async () => {
  const f = await fixture();
  const file = path.join(f.home, "sessions", "rollout-parent.jsonl");
  const [meta, context] = (await fs.readFile(file, "utf8")).trim().split("\n");
  const event = JSON.stringify({ type: "response_item", payload: { text: "x".repeat(1_050_000) } });
  await fs.writeFile(file, [meta, ...Array(30).fill(event), context, '{"type":"event_msg",'].join("\n"));
  const result = "甲".repeat(7999) + "😀" + "乙".repeat(14_000) + "全文结尾";
  f.setResult(result);
  const task = await f.spawn();
  let cursor: string | null = task.id, assembled = "";
  do {
    const page = await f.service.read("parent", cursor);
    assembled += page.result;
    cursor = page.nextResultTaskId ?? null;
  } while (cursor !== null);
  assert.equal(assembled, result);
  await assert.rejects(f.service.read("parent", `${task.id}@8000`), /游标/);
  await assert.rejects(f.service.read("different-parent", `${task.id}@7999`), /不属于/);
  await fs.writeFile(file, [meta, context, '{"type":"event_msg",', ""].join("\n"));
  await assert.rejects(f.spawn([], "corrupt-line"), SyntaxError);
  await fs.writeFile(file, [meta, context!.replace(f.cwd, "/mismatched"), ""].join("\n"));
  await assert.rejects(f.spawn([], "second-call"), /执行目录未核实/);
});

test("主控来源的已知只读和工作区策略按协议补缺省网络false，并交叉核实实际会话", async () => {
  const f = await independentFixture(), request = f.service.host.client.request.bind(f.service.host.client), sentinel = new Error("来源核实完成，测试不创建接收者");
  let actualSandbox: Record<string, unknown> = { type: "readOnly", networkAccess: false };
  f.service.host.client.request = async <T>(method: string, params: object | null | undefined): Promise<T> => {
    if (method === "thread/turns/list" && (params as { threadId?: string }).threadId === "parent") return { data: [{ id: "parent-turn", status: "completed", items: [] }] } as T;
    if (method === "thread/resume") return { thread: { id: "parent", cwd: f.cwd, environments: [{ environmentId: "local", cwd: f.cwd }] }, model: "gpt-6.1-sol", reasoningEffort: "medium", approvalPolicy: "on-request", sandbox: actualSandbox } as T;
    return request<T>(method, params);
  };
  const check = async (sandbox: Record<string, unknown>) => {
    await fs.writeFile(path.join(f.home, "sessions", "rollout-parent.jsonl"), [
      { type: "session_meta", payload: { id: "parent" } },
      { ...f.context, payload: { ...f.context.payload, turn_id: "parent-turn", approval_policy: "on-request", sandbox_policy: sandbox } }
    ].map(row => JSON.stringify(row)).join("\n"));
    return f.service.startControllerContinuation(f.links[0]!, "preview-controller", "parent-turn", "接续", async () => {}, async () => {}, async () => { throw sentinel; });
  };
  for (const type of ["read-only", "readOnly", "workspace-write", "workspaceWrite"]) {
    const writable = type.startsWith("workspace");
    actualSandbox = writable ? { type: "workspaceWrite", writableRoots: [f.cwd], networkAccess: false } : { type: "readOnly", networkAccess: false };
    await assert.rejects(check({ type, ...(writable ? { writable_roots: [f.cwd] } : {}) }), error => error === sentinel);
  }
  actualSandbox = { type: "readOnly", networkAccess: false };
  for (const sandbox of [
    { type: "read-only", network_access: true }, { type: "read-only", networkAccess: "false" }, { type: "read-only", network_access: null },
    { type: "read-only", network_access: false, networkAccess: true }, { type: "unknown" }
  ]) await assert.rejects(check(sandbox), /权限信息缺失或变化/);
  actualSandbox = { type: "readOnly", networkAccess: true };
  await assert.rejects(check({ type: "read-only" }), /权限信息缺失或变化/);
  // Existing source access can be wider; the new controller is still narrowed separately.
  await assert.rejects(check({ type: "read-only", network_access: true }), error => error === sentinel);
  actualSandbox = { type: "readOnly" };
  await assert.rejects(check({ type: "read-only" }), error => error === sentinel);
});

test("接续主控接受已知策略省略false，显式true、无效值和未知策略仍拒绝", async () => {
  const f = await independentFixture();
  for (const type of ["read-only", "readOnly", "workspace-write", "workspaceWrite"]) {
    const writable = type.startsWith("workspace"), link: ConversationLink = { ...f.links[1]!, collaboration: undefined, controllerContinuation: { previewId: "preview-controller", writable, state: "active" } };
    await f.write([f.meta, { ...f.context, payload: { ...f.context.payload, sandbox_policy: { type, ...(writable ? { writable_roots: [f.cwd], exclude_tmpdir_env_var: true, exclude_slash_tmp: true } : {}) } } }]);
    await f.service.assertControllerContinuation(link, "child-turn");
  }
  const link: ConversationLink = { ...f.links[1]!, collaboration: undefined, controllerContinuation: { previewId: "preview-controller", writable: false, state: "active" } };
  for (const sandbox of [
    { type: "read-only", network_access: true }, { type: "readOnly", networkAccess: true }, { type: "read-only", network_access: false, networkAccess: true },
    { type: "read-only", network_access: "false" }, { type: "read-only", networkAccess: null }, { type: "unknown", networkAccess: false }
  ]) {
    await f.write([f.meta, { ...f.context, payload: { ...f.context.payload, sandbox_policy: sandbox } }]);
    await assert.rejects(f.service.assertControllerContinuation(link, "child-turn"), /网络权限未核实/);
  }
});

test("按原任务 ID 定位后走宿主授权，保留原父字段；未授权在原生副作用前拒绝", async () => {
  const f = await authorizedFixture(); f.running(); const task = await f.spawn();
  const read = await f.service.read("successor", task.id, false, { turnId: "s-turn", nonce: "nonce" });
  assert.equal(read.task.id, task.id); assert.equal(read.task.parentThreadId, "parent"); assert.equal(read.task.parentTurnId, "parent-turn");
  assert.equal(read.task.requestId, "call"); assert.equal(read.childThreadId, "child"); assert.equal(read.task.turnId, "child-turn");
  assert.equal(f.authorized.at(-1)!.action, "read"); assert.equal(f.authorized.at(-1)!.task.parentThreadId, "parent");
  const before = f.calls.filter(call => call.method === "turn/interrupt").length;
  const stopped = await f.service.stop("successor", task.id, { turnId: "s-turn", nonce: "nonce" });
  assert.equal(stopped.task.status, "interrupted"); assert.equal(stopped.task.parentThreadId, "parent"); assert.equal(stopped.task.turnId, "child-turn");
  assert.deepEqual(f.calls.find(call => call.method === "turn/interrupt")!.params, { threadId: "child", turnId: "child-turn" });
  assert.equal(f.stopRuns(), 1); assert.equal(f.authorized.filter(call => call.action === "stop").length, 2);
  const denied = await authorizedFixture(); denied.running(); const blocked = await denied.spawn();
  denied.deny(new Error("未列入确认范围"));
  await assert.rejects(denied.service.stop("forged", blocked.id, { turnId: "s-turn", nonce: "nonce" }), /未列入确认范围/);
  assert.equal(denied.calls.some(call => call.method === "turn/interrupt"), false);
  assert.equal(denied.calls.filter(call => call.method === "thread/start").length, 1);
  const drifted = await authorizedFixture(); drifted.running(); const live = await drifted.spawn(); drifted.driftTurn();
  await assert.rejects(drifted.service.stop("successor", live.id, { turnId: "s-turn", nonce: "nonce" }), /回合已变化/);
  assert.equal(drifted.calls.some(call => call.method === "turn/interrupt"), false);
});

test("只读授权不能 stop；内部刷新不走活动回合门禁；stop 后回读不再入锁", async () => {
  const f = await authorizedFixture(); f.running(); const task = await f.spawn(); f.allow("read");
  const read = await f.service.read("retired-parent", task.id, false, { internal: true });
  assert.equal(read.task.parentThreadId, "parent"); assert.equal(f.authorized.at(-1)!.internal, true);
  await assert.rejects(f.service.stop("retired-parent", task.id, { turnId: "old", nonce: "nonce" }), /没有停止权限/);
  assert.equal(f.calls.some(call => call.method === "turn/interrupt"), false);
  f.allow("stop");
  const before = f.stopRuns();
  await f.service.stop("successor", task.id, { turnId: "s-turn", nonce: "nonce" });
  assert.equal(f.stopRuns(), before + 1);
});
