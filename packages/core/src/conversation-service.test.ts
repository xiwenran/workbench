import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConversationService } from "./conversation-service.js";
import type { CodexConversationClient } from "./codex-conversation-client.js";
import type { WorkbenchService } from "./workbench-service.js";

class FakeClient extends EventEmitter {
  calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  status = "completed";
  runtimeStatus = "idle";
  unmaterialized = false;
  completeDuringStart = false;
  listGate?: Promise<void>;
  listFailure = false;
  responses: Array<{ requestId: string; result: Record<string, unknown> }> = [];
  async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    this.calls.push({ method, params });
    if (method === "thread/list") {
      await this.listGate;
      if (this.listFailure) throw new Error("list failed");
      return { data: [{ id: "thread-1", cwd: "/tmp" }], nextCursor: "opaque-next" } as T;
    }
    if (method === "thread/start") return { thread: { id: "thread-1", cwd: "/tmp", status: { type: this.runtimeStatus }, turns: [] } } as T;
    if (method === "thread/read") {
      if (this.unmaterialized) throw new Error("Codex -32600: thread thread-1 is not materialized yet; includeTurns is unavailable before first user message");
      return { thread: { id: "thread-1", cwd: "/tmp", status: { type: this.runtimeStatus }, turns: [{ id: "turn-1", status: this.status }] } } as T;
    }
    if (method === "turn/start") {
      if (this.completeDuringStart) this.emit("event", { method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-2" } } });
      return { turn: { id: "turn-2" } } as T;
    }
    if (method === "turn/interrupt") return {} as T;
    if (method === "thread/resume") return { thread: { id: "thread-1" } } as T;
    if (method === "skills/list") return { data: [{ cwd: "/tmp", skills: [{ name: "demo", path: "/tmp/demo/SKILL.md" }] }] } as T;
    throw new Error(`Unexpected ${method}`);
  }
  respond(_threadId: string, requestId: string, result: Record<string, unknown>) { this.responses.push({ requestId, result }); }
  dispose() {}
}

test("会话列表默认快速分页，显式扫描旧索引时仍只取一页", async () => {
  const fake = new FakeClient();
  const service = new ConversationService(path.join(os.tmpdir(), randomUUID()), fake as unknown as CodexConversationClient);
  assert.deepEqual(await service.list(), { threads: [{ id: "thread-1", cwd: "/tmp" }], nextCursor: "opaque-next" });
  assert.deepEqual(fake.calls[0], { method: "thread/list", params: {
    limit: 30, sortKey: "recency_at", sourceKinds: ["cli", "vscode", "appServer"], useStateDbOnly: true
  } });
  await service.list("/tmp", "opaque-cursor", true);
  assert.deepEqual(fake.calls[1], { method: "thread/list", params: {
    cwd: "/tmp", cursor: "opaque-cursor", limit: 30, sortKey: "recency_at",
    sourceKinds: ["cli", "vscode", "appServer"], useStateDbOnly: false
  } });
});

test("同参数的并发列表请求只发一次，完成或失败后都允许重试", async () => {
  const fake = new FakeClient();
  const service = new ConversationService(path.join(os.tmpdir(), randomUUID()), fake as unknown as CodexConversationClient);
  let release!: () => void;
  fake.listGate = new Promise<void>((resolve) => { release = resolve; });
  const first = service.list("/tmp");
  const second = service.list("/tmp");
  assert.equal(fake.calls.length, 1);
  release();
  assert.deepEqual(await first, await second);
  await service.list("/tmp");
  assert.equal(fake.calls.length, 2);
  fake.listFailure = true;
  await assert.rejects(service.list("/tmp", "another-page"), /list failed/);
  fake.listFailure = false;
  await service.list("/tmp", "another-page");
  assert.equal(fake.calls.length, 4);
});

test("会话界面偏好只保存允许的元数据，跨服务重启可读取", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-conversation-preferences-"));
  const first = new ConversationService(dir, new FakeClient() as unknown as CodexConversationClient);
  assert.deepEqual(await first.getPreferences(), { pinnedThreads: [], collapsedCwds: [] });
  const input = {
    pinnedThreads: [{ id: "thread-1", title: "标题", cwd: "/tmp" }, { id: "thread-1", title: "重复", cwd: "/tmp" }],
    collapsedCwds: ["/tmp", "/tmp"]
  };
  const saved = await first.setPreferences(input);
  assert.deepEqual(saved, { pinnedThreads: [{ id: "thread-1", title: "标题", cwd: "/tmp" }], collapsedCwds: ["/tmp"] });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, "conversation-preferences.json"), "utf8")), saved);
  const restarted = new ConversationService(dir, new FakeClient() as unknown as CodexConversationClient);
  assert.deepEqual(await restarted.getPreferences(), saved);
});

test("会话界面偏好拒绝正文、未知字段和无效路径，损坏文件明确报错", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-conversation-preferences-"));
  const service = new ConversationService(dir, new FakeClient() as unknown as CodexConversationClient);
  await assert.rejects(service.setPreferences({ pinnedThreads: [], collapsedCwds: [], turns: [] }), /未知字段/);
  await assert.rejects(service.setPreferences({ pinnedThreads: [{ id: "one", title: "标题", cwd: "/tmp", body: "正文" }], collapsedCwds: [] }), /未知字段/);
  await assert.rejects(service.setPreferences({ pinnedThreads: [{ id: "", title: "标题", cwd: "/tmp" }], collapsedCwds: [] }), /会话 ID/);
  await assert.rejects(service.setPreferences({ pinnedThreads: [{ id: "one", title: "x".repeat(161), cwd: "/tmp" }], collapsedCwds: [] }), /160/);
  await assert.rejects(service.setPreferences({ pinnedThreads: [], collapsedCwds: ["relative"] }), /绝对路径/);
  await assert.rejects(service.setPreferences({ pinnedThreads: [], collapsedCwds: Array(501).fill("/tmp") }), /上限/);
  await fs.writeFile(path.join(dir, "conversation-preferences.json"), "{broken", "utf8");
  await assert.rejects(service.getPreferences(), /会话偏好文件格式错误/);
});

test("本连接新建空闲 thread 首发不读取未落盘历史，后续及外部 thread 仍读取", async () => {
  const fake = new FakeClient();
  fake.unmaterialized = true;
  const service = new ConversationService(path.join(os.tmpdir(), randomUUID()), fake as unknown as CodexConversationClient);
  await service.start({ cwd: "/tmp" });
  const result = await service.startTurn("thread-1", { text: "第一条" });
  assert.equal(result.turnId, "turn-2");
  assert.deepEqual(fake.calls.map((call) => call.method), ["thread/start", "turn/start"]);

  await assert.rejects(service.startTurn("thread-1", { text: "第二条" }), /not materialized yet/);
  assert.equal(fake.calls.at(-1)?.method, "thread/read");

  const external = new ConversationService(path.join(os.tmpdir(), randomUUID()), fake as unknown as CodexConversationClient);
  await assert.rejects(external.startTurn("thread-1", { text: "外部会话" }), /not materialized yet/);
  assert.equal(fake.calls.at(-1)?.method, "thread/read");
});

test("新建 thread 的初始状态异常时不跳过原生读取", async () => {
  const fake = new FakeClient();
  fake.runtimeStatus = "active";
  fake.unmaterialized = true;
  const service = new ConversationService(path.join(os.tmpdir(), randomUUID()), fake as unknown as CodexConversationClient);
  await service.start({ cwd: "/tmp" });
  await assert.rejects(service.startTurn("thread-1", { text: "第一条" }), /not materialized yet/);
  assert.deepEqual(fake.calls.map((call) => call.method), ["thread/start", "thread/read"]);
});

test("本连接首轮停止使用 turn/start 返回的精确 turnId，未知回合仍读取原生状态", async () => {
  const fake = new FakeClient();
  fake.unmaterialized = true;
  const service = new ConversationService(path.join(os.tmpdir(), randomUUID()), fake as unknown as CodexConversationClient);
  await service.start({ cwd: "/tmp" });
  await service.startTurn("thread-1", { text: "第一条" });
  await service.interrupt("thread-1");
  assert.deepEqual(fake.calls.map((call) => call.method), ["thread/start", "turn/start", "turn/interrupt"]);
  assert.deepEqual(fake.calls.at(-1)?.params, { threadId: "thread-1", turnId: "turn-2" });

  await assert.rejects(service.interrupt("thread-1"), /not materialized yet/);
  assert.equal(fake.calls.at(-1)?.method, "thread/read");

  const external = new ConversationService(path.join(os.tmpdir(), randomUUID()), fake as unknown as CodexConversationClient);
  await assert.rejects(external.interrupt("thread-1"), /not materialized yet/);
  assert.equal(fake.calls.at(-1)?.method, "thread/read");
});

test("turn/completed 早于 turn/start 响应时不保留旧回合停止入口", async () => {
  const fake = new FakeClient();
  fake.unmaterialized = true;
  fake.completeDuringStart = true;
  const service = new ConversationService(path.join(os.tmpdir(), randomUUID()), fake as unknown as CodexConversationClient);
  await service.start({ cwd: "/tmp" });
  await service.startTurn("thread-1", { text: "第一条" });
  await assert.rejects(service.interrupt("thread-1"), /not materialized yet/);
  assert.equal(fake.calls.at(-1)?.method, "thread/read");
});

test("复用原生 thread 前检查运行状态，且不会覆盖该 thread 的模型", async () => {
  const fake = new FakeClient();
  const service = new ConversationService(path.join(os.tmpdir(), randomUUID()), fake as unknown as CodexConversationClient);
  fake.status = "inProgress";
  await assert.rejects(service.startTurn("thread-1", { text: "你好" }), /进行中的回合/);
  assert.deepEqual(fake.calls.map((call) => call.method), ["thread/read"]);

  fake.status = "completed";
  fake.runtimeStatus = "active";
  await assert.rejects(service.startTurn("thread-1", { text: "继续" }), /无法确认.*空闲/);
  fake.runtimeStatus = "idle";
  const result = await service.startTurn("thread-1", { text: "继续", skillPaths: [{ name: "demo", path: "/tmp/demo/SKILL.md" }] });
  assert.equal(result.turnId, "turn-2");
  assert.deepEqual(fake.calls.slice(1).map((call) => call.method), ["thread/read", "thread/read", "skills/list", "thread/resume", "turn/start"]);
  const sent = fake.calls.at(-1)!.params;
  assert.equal(sent.threadId, "thread-1");
  assert.equal("model" in sent, false);
  assert.deepEqual(sent.input, [{ type: "text", text: "继续" }, { type: "skill", name: "demo", path: "/tmp/demo/SKILL.md" }]);
  fake.runtimeStatus = "active";
  await assert.rejects(service.startTurn("thread-1", { text: "又一条" }), /无法确认.*空闲/);
  assert.equal(fake.calls.at(-1)?.method, "thread/read");
});

test("拒绝未经当前 cwd skills/list 返回的裸 Skill 路径", async () => {
  const fake = new FakeClient();
  const service = new ConversationService(path.join(os.tmpdir(), randomUUID()), fake as unknown as CodexConversationClient);
  await assert.rejects(service.startTurn("thread-1", { text: "用技能", skillPaths: [{ name: "demo", path: "/elsewhere/SKILL.md" }] }), /不属于此会话/);
  assert.deepEqual(fake.calls.map((call) => call.method), ["thread/read", "skills/list"]);
});

test("同一 thread 的 read/resume/start 串行执行", async () => {
  const fake = new FakeClient();
  const service = new ConversationService(path.join(os.tmpdir(), randomUUID()), fake as unknown as CodexConversationClient);
  await Promise.all([service.startTurn("thread-1", { text: "第一条" }), service.startTurn("thread-1", { text: "第二条" })]);
  assert.deepEqual(fake.calls.map((call) => call.method), ["thread/read", "thread/resume", "turn/start", "thread/read", "turn/start"]);
});

test("图言工具只使用关联项目，拒绝超量和非法技能，产物返回原生可读 JSON", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-tool-test-"));
  const projectPath = path.join(root, "project");
  await fs.mkdir(projectPath);
  const imagePath = path.join(projectPath, "image.png");
  const promptPath = path.join(projectPath, "prompt.md");
  await fs.writeFile(imagePath, "fake-image");
  await fs.writeFile(promptPath, "fake-prompt");
  const calls: unknown[] = [];
  const workbench = {
    getProject: async (id: string) => ({ id, path: projectPath }),
    generateAiImages: async (input: unknown) => { calls.push(input); return { imagePaths: [imagePath], promptPaths: [promptPath], providerId: "configured" }; },
    listProjectArtifacts: async () => [],
    listVisualCatalogs: () => [],
    runCatalogVisualSkill: async () => { throw new Error("不应执行视觉技能"); }
  } as unknown as WorkbenchService;
  const fake = new FakeClient();
  const service = new ConversationService(root, fake as unknown as CodexConversationClient, workbench);
  await service.start({ cwd: projectPath, projectId: "project-a" });
  assert.equal((fake.calls[0]!.params.dynamicTools as unknown[]).length, 4);
  await assert.rejects(service.runTool("thread-1", "tuyan_generate_image", { prompt: "test", count: 5, aspectRatio: "1:1" }), /1 到 4/);
  await assert.rejects(service.runTool("thread-1", "tuyan_generate_image", { projectId: "project-b", prompt: "test", count: 1, aspectRatio: "1:1" }), /不支持 projectId/);
  await assert.rejects(service.runTool("thread-1", "tuyan_generate_visual", { skillName: "danger", dimensions: {} }), /不是可用的视觉技能/);
  assert.equal(calls.length, 0);
  const result = await service.runTool("thread-1", "tuyan_generate_image", { prompt: "一张封面", count: 1, aspectRatio: "1:1" });
  assert.deepEqual(result.artifactPaths, [imagePath, promptPath]);
  assert.deepEqual(calls, [{ projectId: "project-a", prompt: "一张封面", count: 1, aspectRatio: "1:1" }]);
  const read = await service.read("thread-1");
  assert.deepEqual(read.link?.artifactPaths, [imagePath, promptPath]);
  fake.emit("event", { method: "item/tool/call", requestId: "request-1", params: {
    threadId: "thread-1", tool: "tuyan_generate_image", arguments: { prompt: "test", count: 5, aspectRatio: "1:1" }
  } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fake.responses[0]?.result.success, false);
  assert.match(JSON.stringify(fake.responses[0]?.result), /1 到 4/);
});
