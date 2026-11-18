import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CodexNativeWorkflow, type CodexNativeWorkflowOptions } from "./codex-native-workflow.js";
import { createChatProvider } from "./provider-factory.js";
import { createImageProvider } from "./image-provider-factory.js";
import { WorkbenchService } from "./workbench-service.js";
import type { NativeWorkflowThreadLink } from "./codex-native-workflow.js";

type Turn = { id: string; status: string; items: object[] };
test('背景出图取消时中断当前原生会话轮次', async () => {
  const rpc = new FakeRpc(); rpc.auto = false;
  const workflow = new CodexNativeWorkflow({ client: rpc, cwd: process.cwd(), generatedRoots: [process.cwd()], getExecutionConfig: async () => ({ model: 'fixture', effort: 'medium' }) });
  const controller = new AbortController();
  const pending = workflow.image('fixture background', { signal: controller.signal });
  for (let i = 0; i < 100 && !rpc.calls.some(call => call.method === 'turn/start'); i++) await new Promise(resolve => setTimeout(resolve, 1));
  controller.abort();
  await assert.rejects(pending, /已取消/);
  assert.ok(rpc.calls.some(call => call.method === 'turn/interrupt'));
  await workflow.dispose();
});
class FakeRpc extends EventEmitter {
  calls: { method: string; params: any }[] = [];
  turns = new Map<string, Turn>();
  count = 0;
  auto = true;
  items: object[] = [{ type: "reasoning", text: "summary" }, { type: "agentMessage", phase: "commentary", text: "progress" }, { type: "agentMessage", phase: "final_answer", text: "final" }];
  status = "completed";
  async request<T>(method: string, params: any): Promise<T> {
    this.calls.push({ method, params });
    if (method === "thread/start") return { thread: { id: `t${++this.count}` }, model: params.model, reasoningEffort: params.config.model_reasoning_effort } as T;
    if (method === "turn/start") {
      const turn = { id: `u${params.threadId}`, status: "inProgress", items: [] };
      this.turns.set(params.threadId, turn);
      if (this.auto) this.complete(params.threadId, this.items, this.status);
      return { turn } as T;
    }
    if (method === "thread/read") return { thread: { turns: [this.turns.get(params.threadId)] } } as T;
    return {} as T;
  }
  complete(threadId: string, items: object[], status = "completed") {
    const turn = { id: `u${threadId}`, status, items };
    this.turns.set(threadId, turn);
    this.emit("event", { method: "turn/completed", params: { threadId, turn } });
  }
}
const opts = (client: FakeRpc, cwd = os.tmpdir()): CodexNativeWorkflowOptions => ({ client, cwd, generatedRoots: [cwd], getExecutionConfig: async () => ({ model: "account-model", effort: "medium" }), timeoutMs: 1000 });
const ready = async () => { await new Promise<void>((resolve) => setImmediate(resolve)); };

class BackgroundRpc extends FakeRpc {
  ephemeral: boolean | undefined = true;
  override async request<T>(method: string, params: any): Promise<T> {
    if (method === "config/read") {
      this.calls.push({ method, params });
      return { config: { mcp_servers: {
        "fixture.server": { command: "fixture-command", args: ["mcp"], enabled: true, tool_timeout_sec: null },
        "fixture.remote": { url: "https://example.test/mcp", enabled: false, startup_timeout_sec: null }
      }, plugins: { 'fixture@local': { enabled: true } } } } as T;
    }
    if (method === "thread/unsubscribe") {
      this.calls.push({ method, params });
      return { status: "unsubscribed" } as T;
    }
    if (method === "thread/start") {
      const started = await super.request<{ thread: object; model: string; reasoningEffort: string }>(method, params);
      return { ...started, thread: { ...started.thread, ephemeral: this.ephemeral, environments: [] },
        sandbox: { type: "readOnly", networkAccess: false }, approvalPolicy: "never", approvalsReviewer: "user" } as T;
    }
    return super.request(method, params);
  }
  override complete(threadId: string, items: object[], status = "completed") {
    for (const [index, item] of items.entries()) this.emit("event", { method: "item/completed", params: { threadId, turnId: `u${threadId}`, item: { ...item, id: `item-${index}` } } });
    super.complete(threadId, [], status);
  }
}

test("后台分析只发送到当前模型的临时线程，从早到的最终正文事件取结果", async () => {
  const rpc = new BackgroundRpc();
  rpc.items = [{ type: "agentMessage", phase: "commentary", text: "过程" }, { type: "agentMessage", phase: "final_answer", text: '{"groups":[]}' }];
  const unexpected = () => assert.fail("后台分析不加载 Echo 或登记会话");
  const workflow = new CodexNativeWorkflow({ ...opts(rpc),
    getExecutionConfig: async kind => { assert.equal(kind, 'text'); return { model: "chosen-model", effort: "low", provider: "deepseek" }; },
    getProviderConfig: async provider => { assert.equal(provider, "deepseek"); return { model_catalog_json: "fixture" }; },
    echoRules: { instructionsForNew: unexpected }, echoHooks: { configForNew: unexpected }, onThreadStarted: unexpected, onTurnStarted: unexpected
  });
  assert.equal(await workflow.backgroundText("输入资料"), '{"groups":[]}');
  assert.deepEqual(rpc.calls.map(call => call.method), ["config/read", "thread/start", "turn/start", "thread/unsubscribe"]);
  const [, thread, turn] = rpc.calls.map(call => call.params);
  assert.equal(thread.ephemeral, true); assert.equal(thread.modelProvider, "deepseek"); assert.equal(thread.model, "chosen-model");
  assert.equal(thread.sandbox, "read-only"); assert.equal(thread.approvalPolicy, "never"); assert.deepEqual(thread.environments, []);
  for (const key of ["features.hooks", "features.shell_tool"]) assert.equal(thread.config[key], false);
  assert.deepEqual(thread.config.mcp_servers, {
    "fixture.server": { command: "node", args: ["--version"], enabled: false },
    "fixture.remote": { command: "node", args: ["--version"], enabled: false }
  });
  assert.deepEqual(thread.config.plugins, { 'fixture@local': { enabled: false } });
  assert.equal(thread.config.model_catalog_json, "fixture");
  assert.equal(turn.approvalPolicy, "never"); assert.deepEqual(turn.environments, []);
  assert.deepEqual(turn.sandboxPolicy, { type: "readOnly", networkAccess: false });
  assert.equal(turn.input[0].text, "输入资料");
  assert.equal(rpc.listenerCount("event"), 0); assert.equal(rpc.listenerCount("disconnect"), 0);
});

test("后台分析未确认临时线程时不会提交正文", async () => {
  const rpc = new BackgroundRpc(); rpc.ephemeral = undefined;
  await assert.rejects(new CodexNativeWorkflow(opts(rpc)).backgroundText("输入资料"), /未确认临时线程/);
  assert.deepEqual(rpc.calls.map(call => call.method), ["config/read", "thread/start", "thread/unsubscribe"]);
});

test("后台分析忽略其他回合和服务断连，失败时不交正文", async () => {
  const rpc = new BackgroundRpc(); rpc.auto = false;
  const workflow = new CodexNativeWorkflow(opts(rpc));
  const pending = workflow.backgroundText("输入资料");
  const rejected = assert.rejects(pending, /后台分析失败/);
  await ready();
  rpc.emit("disconnect", new Error("other"), "deepseek");
  rpc.complete("other", [{ type: "agentMessage", text: "别的线程" }]);
  rpc.emit("event", { method: "item/completed", params: { threadId: "t1", turnId: "wrong", item: { id: "foreign", type: "agentMessage", text: "别的回合" } } });
  rpc.emit("event", { method: "turn/completed", params: { threadId: "t1", turn: { id: "wrong", status: "completed" } } });
  rpc.complete("t1", [{ type: "agentMessage", text: "未完成" }], "failed");
  await rejected;
  const next = assert.rejects(workflow.backgroundText("再分析"), /连接已中断/);
  await ready();
  rpc.emit("disconnect", new Error("current"), "openai");
  await next;
  assert.equal(rpc.calls.some(call => call.method === "turn/interrupt"), false);
  assert.equal(rpc.listenerCount("event"), 0); assert.equal(rpc.listenerCount("disconnect"), 0);
});

test("后台分析取消、关闭或超时后中断自己的回合并释放临时线程", async () => {
  for (const cause of ["signal", "dispose", "timeout"]) {
    const rpc = new BackgroundRpc(); rpc.auto = false;
    const workflow = new CodexNativeWorkflow({ ...opts(rpc), timeoutMs: cause === "timeout" ? 10 : 1000 });
    const controller = new AbortController();
    const rejected = assert.rejects(workflow.backgroundText("输入资料", { signal: controller.signal }), cause === "timeout" ? /超时/ : /取消/);
    assert.equal(workflow.hasActiveWork(), true);
    await ready();
    if (cause === "signal") controller.abort();
    if (cause === "dispose") await workflow.dispose();
    await rejected;
    assert.deepEqual(rpc.calls.slice(-2), [{ method: "turn/interrupt", params: { threadId: "t1", turnId: "ut1" } }, { method: "thread/unsubscribe", params: { threadId: "t1" } }]);
    assert.equal(workflow.hasActiveWork(), false);
    assert.equal(rpc.listenerCount("event"), 0); assert.equal(rpc.listenerCount("disconnect"), 0);
  }
});

test("后台分析启动回执超时后，先向临时线程提交启动中断再取消订阅", async () => {
  const rpc = new BackgroundRpc(); rpc.auto = false;
  const request = rpc.request.bind(rpc);
  rpc.request = async <T>(method: string, params: any): Promise<T> => {
    const response = await request<T>(method, params);
    if (method === "turn/start") throw new Error("Codex turn/start 超时");
    if (method === "turn/interrupt") {
      // 回合已经启动，启动通知晚于 RPC 超时。
      assert.equal(rpc.turns.get(params.threadId)?.status, "inProgress");
      assert.equal(params.turnId, "");
      setImmediate(() => {
        rpc.emit("event", { method: "turn/started", params: { threadId: params.threadId, turn: rpc.turns.get(params.threadId) } });
        rpc.complete(params.threadId, [], "interrupted");
      });
    }
    if (method === "thread/unsubscribe") assert.equal(rpc.turns.get(params.threadId)?.status, "interrupted");
    return response;
  };
  const workflow = new CodexNativeWorkflow(opts(rpc));
  await assert.rejects(workflow.backgroundText("输入资料"), /turn\/start 超时/);
  assert.deepEqual(rpc.calls.slice(-2), [{ method: "turn/interrupt", params: { threadId: "t1", turnId: "" } }, { method: "thread/unsubscribe", params: { threadId: "t1" } }]);
  assert.equal(rpc.turns.get("t1")?.status, "interrupted");
  assert.equal(rpc.listenerCount("event"), 0);
});

test("后台分析无法确认中断时返回稳定错误码，不暴露远端诊断", async () => {
  const rpc = new BackgroundRpc(); rpc.auto = false;
  const request = rpc.request.bind(rpc);
  rpc.request = async <T>(method: string, params: any): Promise<T> => {
    if (method === "turn/interrupt") throw new Error("远端内部信息");
    return request<T>(method, params);
  };
  const controller = new AbortController();
  const workflow = new CodexNativeWorkflow(opts(rpc));
  const rejected = assert.rejects(workflow.backgroundText("输入资料", { signal: controller.signal }), {
    code: "BACKGROUND_STOP_UNCONFIRMED", message: "AI 后台分析未确认停止，请重启工作台后再试"
  });
  await ready();
  controller.abort();
  await rejected;
  assert.equal(rpc.listenerCount("event"), 0);
});

test("文字和图片工作流创建前加载通用核与Hook，后置登记绑定与配置相同", async () => {
  const rpc = new FakeRpc(); const registered: NativeWorkflowThreadLink[] = [];
  const binding = { sha256: "a".repeat(64), adapterVersion: 1 as const, engineVersion: "0.160.0" as const };
  const echo = { sha256: "b".repeat(64), adapterVersion: 1 as const, scope: "common-kernel" as const };
  const workflow = new CodexNativeWorkflow({ ...opts(rpc),
    echoHooks: { configForNew: async (cwd) => { assert.equal(cwd, os.tmpdir()); assert.equal(rpc.calls.filter((call) => call.method === "thread/start").length, registered.length); return { binding, config: { "hooks.state": { owned: { enabled: true, trusted_hash: "native" } } } }; } },
    echoRules: { instructionsForNew: async () => ({ binding: echo, developerInstructions: "规则" }) },
    onThreadStarted: (link) => { assert.equal(rpc.calls.at(-1)!.method, "thread/start"); registered.push(link); }
  });
  assert.equal(await workflow.text("text", { taskId: "text-task", projectId: "project" }), "final");
  rpc.items = [{ type: "imageGeneration", status: "completed", result: png.toString("base64") }];
  assert.equal((await workflow.image("image", { taskId: "image-task" })).mimeType, "image/png");
  assert.deepEqual(registered.map((link) => [link.kind, link.echoHooks, link.echo]), [["text", binding, echo], ["image", binding, echo]]);
  for (const call of rpc.calls.filter((entry) => entry.method === "thread/start")) {
    assert.equal(call.params.developerInstructions, "规则");
    assert.deepEqual(call.params.config, { model_reasoning_effort: "medium", "hooks.state": { owned: { enabled: true, trusted_hash: "native" } }, "features.multi_agent": false, "features.multi_agent_v2": false });
    assert.equal(call.params.historyMode, undefined);
    assert.equal(call.params.model, "account-model"); assert.equal(call.params.sandbox, "read-only");
  }
});

test("工作流Hook加载失败或关联失败不发送turn", async () => {
  const rpc = new FakeRpc();
  const bad = new CodexNativeWorkflow({ ...opts(rpc), echoHooks: { configForNew: async () => { throw new Error("包损坏"); } } });
  await assert.rejects(bad.text("text"), /包损坏/); assert.equal(rpc.calls.length, 0);
  const badRegistration = new CodexNativeWorkflow({ ...opts(rpc), onThreadStarted: () => { throw new Error("关联失败"); } });
  await assert.rejects(badRegistration.text("text"), /关联失败/);
  assert.deepEqual(rpc.calls.map((call) => call.method), ["thread/start"]);
});

test("实际模型不匹配不发送，回合绑定失败只中断自己且不会误交正文", async () => {
  const rpc = new FakeRpc();
  const method = rpc.request.bind(rpc);
  rpc.request = async <T>(name: string, input: any): Promise<T> => {
    const result = await method<any>(name, input);
    return name === "thread/start" ? { ...result, model: "other" } as T : result as T;
  };
  await assert.rejects(new CodexNativeWorkflow(opts(rpc)).text("test"), /实际模型/);
  assert.equal(rpc.calls.some(call => call.method === "turn/start"), false);
  const active = new FakeRpc(); active.auto = false;
  const workflow = new CodexNativeWorkflow({ ...opts(active), onTurnStarted: async () => { throw new Error("实际回合绑定失败"); } });
  await assert.rejects(workflow.text("test"), /实际回合绑定失败/);
  assert.deepEqual(active.calls.find(call => call.method === "turn/interrupt")!.params, { threadId: "t1", turnId: "ut1" });
});

test("原生并发任务按thread和turn隔离，正文只取完成快照", async () => {
  const rpc = new FakeRpc(); rpc.auto = false;
  const workflow = new CodexNativeWorkflow(opts(rpc));
  const a = workflow.text("A"); const b = workflow.text("B");
  await ready();
  rpc.emit("event", { method: "turn/completed", params: { threadId: "t1", turn: { id: "wrong", status: "completed", items: [{ type: "agentMessage", text: "wrong" }] } } });
  rpc.complete("t2", [{ type: "agentMessage", text: "B" }]);
  rpc.complete("t1", [{ type: "reasoning", text: "hidden" }, { type: "agentMessage", phase: "commentary", text: "progress" }, { type: "agentMessage", phase: "final_answer", text: "A" }]);
  assert.deepEqual(await Promise.all([a, b]), ["A", "B"]);
  const start = rpc.calls.find((entry) => entry.method === "turn/start")!;
  assert.equal(start.params.model, "account-model"); assert.equal(start.params.effort, "medium");
  assert.equal(start.params.approvalPolicy, "never");
});

test("早到completion不丢帧，失败回合不交假正文", async () => {
  const rpc = new FakeRpc(); const workflow = new CodexNativeWorkflow(opts(rpc));
  assert.equal(await workflow.text("prompt"), "final");
  rpc.status = "failed";
  await assert.rejects(workflow.text("failure"), /失败/);
});

test("取消仅interrupt自己的turn，另一workflow仍可完成", async () => {
  const rpc = new FakeRpc(); rpc.auto = false;
  const a = new CodexNativeWorkflow(opts(rpc)); const b = new CodexNativeWorkflow(opts(rpc));
  const taskA = a.text("A"); const taskB = b.text("B");
  const rejection = assert.rejects(taskA, /取消/);
  await ready(); await a.dispose();
  rpc.complete("t2", [{ type: "agentMessage", text: "B" }]);
  await rejection; assert.equal(await taskB, "B");
  assert.deepEqual(rpc.calls.filter((entry) => entry.method === "turn/interrupt").map((entry) => entry.params.threadId), ["t1"]);
  assert.equal(rpc.listenerCount("event"), 0);
});

const png = Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]);
test("原生出图只接已完成imageGeneration和合法有界图片", async () => {
  const rpc = new FakeRpc(); const changes: string[] = [];
  const workflow = new CodexNativeWorkflow({ ...opts(rpc), onImageCapabilityChanged: () => changes.push(workflow.imageCapability) });
  assert.equal(workflow.imageCapability, "unverified");
  assert.deepEqual(changes, []);
  rpc.items = [{ type: "imageGeneration", status: "completed", result: Buffer.from("not image").toString("base64") }];
  await assert.rejects(workflow.image("image"), /不是支持的图片/);
  assert.equal(workflow.imageCapability, "unverified");
  assert.deepEqual(changes, []);
  rpc.items = [{ type: "imageGeneration", status: "completed", result: png.toString("base64") }];
  assert.deepEqual((await workflow.image("image")).binary, png);
  assert.equal(workflow.imageCapability, "supported");
  assert.deepEqual(changes, ["supported"]);
  rpc.items = [{ type: "agentMessage", text: "fake image" }];
  await assert.rejects(workflow.image("image"), /尚不可用/);
  assert.equal(workflow.imageCapability, "unsupported");
  assert.deepEqual(changes, ["supported", "unsupported"]);
  rpc.items = [{ type: "imageGeneration", status: "completed", result: Buffer.from("not image").toString("base64") }];
  await assert.rejects(workflow.image("image"), /不是支持的图片/);
  assert.deepEqual(changes, ["supported", "unsupported"]);
});

test("savedPath只读owned目录图片，拒绝auth路径和symlink外逃", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "native-images-"));
  const owned = path.join(root, "generated"); await fs.mkdir(owned);
  await fs.writeFile(path.join(owned, "image.png"), png);
  const rpc = new FakeRpc(); const workflow = new CodexNativeWorkflow({ ...opts(rpc, owned), generatedRoots: [owned] });
  rpc.items = [{ type: "imageGeneration", status: "completed", result: "", savedPath: path.join(owned, "image.png") }];
  assert.deepEqual((await workflow.image("image")).binary, png);
  // 使用自造敏感路径样本，不读取真实凭据。
  const forbidden = path.join(root, "auth.json"); await fs.writeFile(forbidden, "PRIVATE");
  rpc.items = [{ type: "imageGeneration", status: "completed", result: "", savedPath: forbidden }];
  await assert.rejects(workflow.image("image"), /不属于/);
  await fs.symlink(forbidden, path.join(owned, "escape.png"));
  rpc.items = [{ type: "imageGeneration", status: "completed", result: "", savedPath: path.join(owned, "escape.png") }];
  await assert.rejects(workflow.image("image"), /不属于/);
});

test("managed factories忽略旧Claude/Google配置，统一同账号RPC", async () => {
  const rpc = new FakeRpc(); const workflow = new CodexNativeWorkflow(opts(rpc));
  const fetchFail = async () => { throw new Error("旧服务不应调用"); };
  const chat = createChatProvider({ id: "old", kind: "claude-cli", label: "old", model: "old-model" }, fetchFail, workflow);
  assert.equal((await chat.chat({ content: "text", targetLanguage: "zh", mode: "standard" })).text, "final");
  rpc.items = [{ type: "imageGeneration", status: "completed", result: png.toString("base64") }];
  const image = createImageProvider({ id: "old", kind: "google-images", label: "old" }, fetchFail, workflow);
  assert.equal((await image.generate({ prompt: "image" })).mimeType, "image/png");
});

test("managed设置有效投影保留磁盘旧凭据，本地非AI工具无需登录", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "native-workbench-"));
  const state = path.join(root, "state"); await fs.mkdir(state);
  const prior = { projectRoot: path.join(root, "projects"), providers: [{ id: "old", kind: "anthropic", label: "old", apiKey: "fixture-private" }], imageProviders: [{ id: "old-image", kind: "google-images", label: "old", apiKey: "fixture-private" }], imagineRunner: { enabled: true, command: "forbidden", args: [] }, extensions: [] };
  await fs.writeFile(path.join(state, "settings.json"), JSON.stringify(prior));
  const workflow = new CodexNativeWorkflow({ ...opts(new FakeRpc(), root), getExecutionConfig: async () => { throw new Error("未登录"); } });
  const service = new WorkbenchService({ appDataDir: root, projectsRoot: prior.projectRoot, nativeWorkflow: workflow });
  try {
    const effective = await service.loadSettings();
    assert.equal(effective.providers[0]?.id, "provider-codex"); assert.equal(effective.providers[0]?.apiKey, undefined);
    assert.equal("imagineRunner" in effective, false);
    await service.saveSettings({ ...effective, autoPublish: false });
    const saved = JSON.parse(await fs.readFile(path.join(state, "settings.json"), "utf8"));
    assert.deepEqual(saved.providers, prior.providers); assert.deepEqual(saved.imageProviders, prior.imageProviders);
    assert.equal("imagineRunner" in saved, false);
    await assert.rejects(service.saveSettings({ ...effective, providers: [{ ...effective.providers[0]!, apiKey: "reject" }] }), /不接受/);
    const project = await service.createProject({ name: "Local", primaryLanguage: "zh" });
    const source = await service.ingestSource({ projectId: project.id, type: "text", content: "# local\n\n正文" });
    assert.match(source.sourceMarkdown, /正文/);
  } finally { await service.dispose(); }
});

test("managed目录视觉只走native，线程关联实际task/project且不复制正文", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "native-catalog-"));
  const rpc = new FakeRpc();
  rpc.items = [{ type: "imageGeneration", status: "completed", result: png.toString("base64") }];
  const links: Array<{ taskId: string; projectId?: string; kind: string }> = [];
  const workflow = new CodexNativeWorkflow({ ...opts(rpc, root), onThreadStarted: (link) => { links.push(link); } });
  const service = new WorkbenchService({ appDataDir: root, projectsRoot: path.join(root, "projects"), workspaceRoot: process.cwd(), nativeWorkflow: workflow,
    shellExec: async () => { throw new Error("旧runner不应被调用"); } });
  try {
    const project = await service.createProject({ name: "Catalog", primaryLanguage: "zh" });
    await service.ingestSource({ projectId: project.id, type: "text", content: "# 标题\n\n## 一\n正文" });
    const result = await service.runCatalogVisualSkill({ projectId: project.id, skillName: "tuyan-illustration", dimensions: { style: "article-flat", count: "1" } });
    assert.ok(result.imagePaths.length);
    assert.ok(links.length);
    assert.ok(links.every((link) => link.taskId === result.task.id && link.projectId === project.id && link.kind === "image"));
    assert.deepEqual(await fs.readFile(result.imagePaths[0]!), png);
    assert.ok(!("text" in links[0]!));
  } finally { await service.dispose(); }
});
