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
