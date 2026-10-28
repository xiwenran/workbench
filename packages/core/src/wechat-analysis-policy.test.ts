import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ConversationService } from "./conversation-service.js";
import { CODEX_ENGINE_VERSION } from "./codex-engine-version.js";
import type { CodexConversationClient } from "./codex-conversation-client.js";
import type { ConversationApprovalInput, ConversationTurnInput } from "./conversation-types.js";

class AnalysisClient extends EventEmitter {
  runtime = { version: CODEX_ENGINE_VERSION };
  connectionNonce = "wechat-test-connection";
  calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  approvals: unknown[] = [];
  toolResponse?: (result: { success: boolean; contentItems: Array<{ text: string }> }) => void;
  turns: Array<{ id: string; status: string; items: unknown[] }> = [];
  unsafeStart = false;
  unsafeResume = false;
  nonemptyResume = false;
  coldRead = false;
  name?: string;
  constructor(readonly cwd: string) { super(); }
  thread() { return { id: "analysis-thread", cwd: this.cwd, name: this.name, modelProvider: "openai", environments: [], status: { type: "idle" }, turns: this.turns }; }
  async request(method: string, params: Record<string, unknown>) {
    this.calls.push({ method, params });
    if (method === "config/read") return { config: { mcp_servers: { "test.remote": { enabled: true } }, plugins: { "test@local": { enabled: true } } } };
    if (method === "thread/start" || method === "thread/resume") return {
      thread: { ...this.thread(), environments: method === "thread/resume" && this.nonemptyResume ? [{ type: "local" }] : [] },
      sandbox: { type: "readOnly", networkAccess: method === "thread/start" ? this.unsafeStart : this.unsafeResume },
      approvalPolicy: "never", approvalsReviewer: "user"
    };
    if (method === "thread/read") return { thread: { ...this.thread(), ...(this.coldRead ? { environments: null } : {}) } };
    if (method === "thread/list") return { data: [this.thread()], nextCursor: null };
    if (method === "thread/turns/list") return { data: [...this.turns].reverse(), nextCursor: null };
    if (method === "turn/start") {
      const turn = { id: `turn-${this.turns.length + 1}`, status: "completed", items: [] };
      this.turns.push(turn);
      return { turn };
    }
    if (method === "turn/steer") return { turnId: params.expectedTurnId };
    if (method === "turn/interrupt" || method === "thread/compact/start") return {};
    throw new Error(`Unexpected RPC: ${method}`);
  }
  respondApproval(...args: unknown[]) { this.approvals.push(args); }
  respond(_threadId: string, _requestId: string, result: { success: boolean; contentItems: Array<{ text: string }> }) { this.toolResponse?.(result); }
}

async function fixture() {
  const root = path.resolve(".tmp/wechat-readonly-tests", randomUUID());
  await fs.mkdir(root, { recursive: true });
  const client = new AnalysisClient(root);
  const make = () => new ConversationService(root, client as unknown as CodexConversationClient, undefined, {
    namespace: "codex-managed", managedCodexHome: root, ownsClient: false,
    getDefaultProvider: async () => "deepseek",
    echoRulePackages: { instructionsForNew: async () => { throw new Error("分析会话不得加载普通规则"); } } as never,
    echoHooks: { configForNew: async () => { throw new Error("分析会话不得启用宿主 Hook"); } } as never,
    larkDocuments: { suggestionContext: () => { throw new Error("分析会话不得启用飞书建议"); } } as never
  });
  return { root, client, make, service: make(), batchId: randomUUID() };
}

test("微信分析通过实际 RPC 固定空环境和只读策略，落盘并恢复相同绑定", async () => {
  const f = await fixture();
  const created = await f.service.start({ cwd: f.root, chatAnalysis: { batchId: f.batchId } });
  const answers: Array<Record<string, unknown>> = [];
  f.service.onEvent(created.thread.id, event => { if (event.method === "conversation/chatAnalysisAnswer") answers.push(event.params); });
  assert.deepEqual(created.link.chatAnalysis, { batchId: f.batchId });
  assert.equal(created.link.hostTaskTools, undefined);
  assert.equal((await f.service.list()).threads[0]?.name, "微信聊天分析");
  assert.equal((await f.service.read(created.thread.id)).thread.name, "微信聊天分析");
  assert.equal((await f.service.readPage(created.thread.id)).thread.name, "微信聊天分析");
  f.client.name = "本人保留的标题";
  assert.equal((await f.service.list()).threads[0]?.name, "本人保留的标题");
  assert.equal((await f.service.read(created.thread.id)).thread.name, "本人保留的标题");
  const start = f.client.calls.find(call => call.method === "thread/start")!.params;
  assert.deepEqual(start.environments, []);
  assert.equal(start.sandbox, "read-only");
  assert.equal(start.approvalPolicy, "never");
  assert.equal(start.modelProvider, "openai");
  assert.equal(start.dynamicTools, undefined);
  const config = start.config as Record<string, unknown>;
  for (const key of ["features.shell_tool", "features.multi_agent", "features.hooks", 'mcp_servers."test.remote".enabled', 'plugins."test@local".enabled']) assert.equal(config[key], false);
  assert.equal(config.web_search, "disabled");
  assert.match(String(start.developerInstructions), /先确认.*身份/);
  assert.match(String(start.developerInstructions), /原始行号/);
  await f.service.startTurn(created.thread.id, { text: "我叫西里，分析这段聊天", composerText: "我叫西里，分析这段聊天" });
  assert.deepEqual(answers, [{ threadId: created.thread.id, turnId: "turn-1", text: "我叫西里，分析这段聊天" }]);
  f.client.emit("event", { method: "item/completed", params: { threadId: created.thread.id, turnId: "turn-1", item: { type: "agentMessage", text: "模型说用户叫他人" } } });
  assert.equal(answers.length, 1, "模型输出不能成为本人回答事件");
  await f.service.dispose();
  f.client.coldRead = true;
  const restored = f.make();
  try {
    assert.deepEqual((await restored.read(created.thread.id)).link?.chatAnalysis, { batchId: f.batchId });
    await restored.startTurn(created.thread.id, { text: "再分析表达习惯" });
    const resumes = f.client.calls.filter(call => call.method === "thread/resume");
    assert.equal(resumes.length, 2);
    for (const { params } of resumes) {
      assert.equal(params.approvalPolicy, "never");
      assert.equal(params.sandbox, "read-only");
      assert.deepEqual(params.environments, []);
      assert.equal(params.developerInstructions, start.developerInstructions);
      assert.equal((params.config as Record<string, unknown>).web_search, "disabled");
    }
    for (const { params } of f.client.calls.filter(call => call.method === "turn/start")) {
      assert.deepEqual(params.sandboxPolicy, { type: "readOnly", networkAccess: false });
      assert.equal(params.approvalPolicy, "never");
      assert.deepEqual(params.environments, []);
      assert.deepEqual((params.input as unknown[]).length, 1);
    }
  } finally { await restored.dispose(); }
});

test("微信分析拒绝策略变更、混合审批和宿主/原生/协作/维护旁路", async () => {
  const f = await fixture();
  const { thread } = await f.service.start({ cwd: f.root, chatAnalysis: { batchId: f.batchId } });
  const answerEvents: unknown[] = [];
  f.service.onEvent(thread.id, event => { if (event.method === "conversation/chatAnalysisAnswer") answerEvents.push(event.params); });
  try {
    for (const override of [{ permissions: ":danger-full-access" }, { approvalMode: "full" }, { mode: "plan" }, { skillPaths: [] }, { attachments: [] }, { chatAnalysis: undefined }]) {
      const before = f.client.calls.length;
      await assert.rejects(f.service.startTurn(thread.id, { text: "提高权限", ...override } as ConversationTurnInput), /微信分析/);
      assert.equal(f.client.calls.length, before);
    }
    await assert.rejects(f.service.runTool(thread.id, "tuyan_generate_image", {}), /微信分析/);
    const blocked = new Promise<{ success: boolean; contentItems: Array<{ text: string }> }>(resolve => { f.client.toolResponse = resolve; });
    f.client.emit("event", { method: "item/tool/call", requestId: "injected-tool", connectionNonce: f.client.connectionNonce,
      params: { threadId: thread.id, turnId: "turn-injected", tool: "prepare_knowledge_maintenance", arguments: {} } });
    const toolResult = await blocked;
    assert.equal(toolResult.success, false);
    assert.match(toolResult.contentItems[0]!.text, /微信分析/);
    await assert.rejects(f.service.nativeAction(thread.id, "goal-resume", {}), /微信分析/);
    await assert.rejects(f.service.realtime(thread.id, "start", "v=0"), /普通会话/);
    await assert.rejects(f.service.readCollaboration(thread.id), /协作入口/);
    await assert.rejects(f.service.saveCaptureDraft(thread.id, { projectId: "project", turnId: "turn", itemId: "item", expectedTextSha256: "a".repeat(64), confirmed: true }));
    const answers = { identity: { answers: ["西里是我"] } };
    for (const override of [{ action: "accept" }, { permissions: {} }, { scope: "turn" }, { decision: "accept" }, { content: {} }, { arbitraryPermission: true }]) {
      await assert.rejects(f.service.approve(thread.id, "question", { answers, ...override } as ConversationApprovalInput), /微信分析/);
    }
    assert.equal(f.client.approvals.length, 0);
    await f.service.approve(thread.id, "question", { answers });
    assert.equal(f.client.approvals.length, 1);
    assert.equal(f.client.calls.some(call => call.method === "turn/start"), false);
    assert.deepEqual(answerEvents, [], "拒绝的提权输入不能成为身份确认来源");
  } finally { await f.service.dispose(); }
});

test("微信分析拒绝不合法绑定，实际引擎未兑现只读或空环境时不发送", async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.service.start({ cwd: f.root, chatAnalysis: { batchId: "../bad" } }), /绑定无效/);
    assert.equal(f.client.calls.length, 0);
    f.client.unsafeStart = true;
    await assert.rejects(f.service.start({ cwd: f.root, chatAnalysis: { batchId: f.batchId } }), /未恢复只读/);
    f.client.unsafeStart = false;
    const { thread } = await f.service.start({ cwd: f.root, chatAnalysis: { batchId: f.batchId } });
    f.client.unsafeResume = true;
    await assert.rejects(f.service.startTurn(thread.id, { text: "分析" }), /未恢复只读/);
    f.client.unsafeResume = false;
    f.client.nonemptyResume = true;
    await assert.rejects(f.service.startTurn(thread.id, { text: "分析" }), /空执行环境/);
    assert.equal(f.client.calls.some(call => call.method === "turn/start"), false);
  } finally { await f.service.dispose(); }
});
