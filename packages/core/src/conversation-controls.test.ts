import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ConversationService } from "./conversation-service.js";
import type { CodexConversationClient } from "./codex-conversation-client.js";
import { nativeActions, nativeParams, publicNativeResult } from "./conversation-native-actions.js";
import type { ApprovalRequirements, ApprovalMode } from "./conversation-permissions.js";

class NativeFixture extends EventEmitter {
  connectionNonce = "fixture-connection";
  calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  turns: Array<{ id: string; status: string; items: unknown[] }> = [];
  active = false;
  cwd = "";
  threadPath?: string;
  requirements: ApprovalRequirements | null = null;
  profiles = [":workspace", ":read-only", ":danger-full-access"].map((id) => ({ id, allowed: true }));
  async request(method: string, params: Record<string, unknown>) {
    this.calls.push({ method, params });
    if (method === "configRequirements/read") return { requirements: this.requirements };
    if (method === "permissionProfile/list") return { data: this.profiles };
    if (method === "plugin/list") return { marketplaces: [], marketplaceLoadErrors: [] };
    if (method === "plugin/installed") return { marketplaces: [{ path: "/fixture/marketplace.json", plugins: [{ id: "creative-production@openai-curated", installed: true }] }] };
    if (method === "plugin/uninstall") return {};
    const thread = { id: "fixture-thread", cwd: this.cwd, path: this.threadPath, status: { type: this.active ? "active" : "idle" }, turns: this.turns };
    if (method === "thread/start" || method === "thread/read" || method === "thread/resume") return { thread };
    if (method === "thread/turns/list") return { data: [...this.turns].reverse(), nextCursor: null };
    if (method === "turn/start") {
      this.active = true;
      const turn = { id: `turn-${this.turns.length + 1}`, status: "inProgress", items: [] };
      this.turns.push(turn);
      this.emit("event", { method: "turn/started", params: { threadId: thread.id, turn } });
      return { turn };
    }
    if (method === "turn/steer") return { turnId: params.expectedTurnId };
    if (method === "thread/compact/start" || method === "turn/interrupt") return {};
    if (method === "thread/realtime/start" || method === "thread/realtime/stop") return {};
    throw new Error(`unexpected RPC ${method}`);
  }
}
test("语音 WebRTC 显式选择 v3，让内置引擎发送服务要求的 quicksilver v2 请求头", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-realtime-version-"));
  const client = new NativeFixture(); client.cwd = root;
  client.threadPath = path.join(root, "native-thread.jsonl");
  await fs.writeFile(client.threadPath, "");
  const service = new ConversationService(root, client as unknown as CodexConversationClient, undefined,
    { managedCodexHome: root, ownsClient: false });
  try {
    const sdp = "v=0\r\n";
    await service.realtime("fixture-thread", "start", sdp);
    const start = client.calls.find((call) => call.method === "thread/realtime/start");
    assert.deepEqual(start?.params, { threadId: "fixture-thread", version: "v3", outputModality: "audio",
      transport: { type: "webrtc", sdp }, includeStartupContext: true });
    await service.realtime("fixture-thread", "stop");
    assert.equal(client.calls.filter((call) => call.method === "thread/realtime/stop").length, 1);
  } finally { await service.dispose(); }
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-controls-"));
  const client = new NativeFixture(); client.cwd = root;
  const defaults = { model: "catalog-model", effort: "medium" };
  const service = new ConversationService(root, client as unknown as CodexConversationClient, undefined, {
    ownsClient: false, getExecutionConfig: async (override) => ({ ...(override ?? defaults) })
  });
  await service.start({ cwd: root });
  return { service, client, root, defaults };
}
test("插件只读取本地目录，拒绝账户来源和远端卸载编号", async () => {
  const { service, client, root } = await fixture();
  try {
    await service.nativeAction("", "plugins", {});
    await service.nativeAction("", "plugins-refresh", {});
    assert.deepEqual(client.calls.filter((call) => call.method === "plugin/list").map((call) => call.params),
      [{ marketplaceKinds: ["local"] }, { marketplaceKinds: ["local"], forceRefetch: true }]);
    await assert.rejects(service.nativeAction("", "plugins-search", { searchTerm: "creative-production" }), /尚未登记/);
    await assert.rejects(service.nativeAction("", "plugin-install", { pluginName: "Plugin_fixture", remoteMarketplaceName: "openai-curated-remote", confirmed: true }), /不支持的字段/);
    await assert.rejects(service.nativeAction("", "plugin-read", { pluginName: "creative-production" }), /本地插件目录/);
    const uninstall = nativeActions.find((entry) => entry.id === "plugin-uninstall")!;
    assert.deepEqual(nativeParams(uninstall, { pluginId: "creative-production@openai-curated", confirmed: true }, ""), { pluginId: "creative-production@openai-curated" });
    const managed = new ConversationService(root, client as unknown as CodexConversationClient, undefined, { managedCodexHome: root, ownsClient: false });
    try {
      await assert.rejects(managed.nativeAction("", "plugin-uninstall", { pluginId: "Plugin_fixture", confirmed: true }), /本地插件编号/);
      await assert.rejects(managed.nativeAction("", "plugin-uninstall", { pluginId: "creative-production@openai-curated-remote", confirmed: true }), /已安装的本地插件/);
      assert.equal(client.calls.some((call) => call.method === "plugin/uninstall"), false);
      await managed.nativeAction("", "plugin-uninstall", { pluginId: "creative-production@openai-curated", confirmed: true });
      assert.deepEqual(client.calls.find((call) => call.method === "plugin/uninstall")?.params, { pluginId: "creative-production@openai-curated" });
    }
    finally { await managed.dispose(); }
    assert.equal(client.calls.some((call) => call.method === "plugin/install" || call.method === "plugin/search"), false);
  } finally { await service.dispose(); }
});
test("native events, history and expanded tool details hide credential fields", async () => {
  const { service, client } = await fixture();
  const secret = "fixture-private-value";
  const item = { id: "tool", type: "mcpToolCall", output: { title: "公开结果", apiKey: secret, nested: { authorization: secret, headers: { cookie: secret }, secret, token: secret } } };
  const { turnId } = await service.startTurn("fixture-thread", { text: "检查工具输出" });
  const pageBefore = await service.readPage("fixture-thread");
  const events: unknown[] = [];
  const close = service.onEvent("fixture-thread", (event) => events.push(event), `${pageBefore.eventEpoch}:${pageBefore.eventCursor}`);
  try {
    client.emit("event", { method: "item/completed", params: { threadId: "fixture-thread", turnId, item } });
    client.active = false;
    client.turns = [{ id: turnId, status: "completed", items: [item] }];
    const page = await service.readPage("fixture-thread");
    const detail = await service.readItemDetail("fixture-thread", turnId, "tool");
    for (const value of [JSON.stringify(events), JSON.stringify(page.turns), detail.text]) {
      assert.match(value, /公开结果/); assert.doesNotMatch(value, /fixture-private-value|apiKey|authorization|headers|secret|token/);
    }
  } finally { close(); await service.dispose(); }
});
test("文件夹以原生目录引用发送，目录不能冒充图片", async () => {
  const { service, client, root } = await fixture();
  try {
    await assert.rejects(service.startTurn("fixture-thread", { text: "读取资料", attachments: [{ path: root, name: "资料目录", type: "localImage" }] }), /图片附件必须是文件/);
    await assert.rejects(service.startTurn("fixture-thread", { text: "读取资料", attachments: [{ path: `${root}/.git/config`, name: "配置", type: "mention" }] }), /附件路径或类型不可用/);
    await service.startTurn("fixture-thread", { text: "读取资料", attachments: [{ path: root, name: "资料目录", type: "mention" }] });
    assert.deepEqual((client.calls.find((call) => call.method === "turn/start")!.params.input as unknown[])[1], { type: "mention", path: root, name: "资料目录" });
  } finally { await service.dispose(); }
});
test("审批预设与计划模式独立，完整传递且不修改全局默认", async () => {
  for (const [approvalMode, reviewer, policy, permissions] of [
    ["request", "user", "on-request", ":workspace"], ["auto", "auto_review", "on-request", ":workspace"], ["full", "user", "never", ":danger-full-access"]
  ] as const) {
    const { service, client, defaults } = await fixture();
    try {
      const result = await service.startTurn("fixture-thread", { text: "test", mode: "plan", approvalMode });
      const params = client.calls.find((call) => call.method === "turn/start")!.params;
      assert.equal(params.approvalPolicy, policy); assert.equal(params.approvalsReviewer, reviewer); assert.equal(params.permissions, permissions);
      assert.equal((params.collaborationMode as { mode: string }).mode, "plan");
      assert.equal(result.execution?.approvalMode, approvalMode); assert.equal(result.execution?.permissions, permissions);
      assert.deepEqual(defaults, { model: "catalog-model", effort: "medium" });
      await service.saveClientState("fixture-thread", { draft: "", controls: { approvalMode, permissions } });
      assert.equal((await service.clientState())["fixture-thread"].controls?.approvalMode, approvalMode);
    } finally { await service.dispose(); }
  }
});
test("审批方式受原生要求和访问范围约束，拒绝静默提权或不允许的审查者", async () => {
  const { service, client } = await fixture();
  try {
    client.requirements = { allowedApprovalPolicies: ["on-request"], allowedApprovalsReviewers: ["user"] };
    await assert.rejects(service.startTurn("fixture-thread", { text: "test", approvalMode: "auto" }), /不允许选择此审批方式/);
    await assert.rejects(service.startTurn("fixture-thread", { text: "test", approvalMode: "full" }), /不允许选择此审批方式/);
    client.requirements = null; client.profiles.find((entry) => entry.id === ":danger-full-access")!.allowed = false;
    await assert.rejects(service.startTurn("fixture-thread", { text: "test", approvalMode: "full" }), /不允许选择此权限配置/);
    await assert.rejects(service.startTurn("fixture-thread", { text: "test", approvalMode: "full", permissions: ":workspace" }), /不一致/);
    await assert.rejects(service.startTurn("fixture-thread", { text: "test", approvalMode: "invalid" as ApprovalMode }), /审批方式无效/);
    assert.equal(client.calls.filter((call) => call.method === "turn/start").length, 0);
  } finally { await service.dispose(); }
});
test("per-turn model and mode preserve defaults; steer stays on the original turn", async () => {
  const { service, client, defaults } = await fixture();
  const turn = await service.startTurn("fixture-thread", { text: "first", model: "selected-model", effort: "high", mode: "plan" });
  const request = client.calls.find((call) => call.method === "turn/start")!.params;
  assert.equal(request.model, "selected-model"); assert.equal(request.summary, "auto");
  assert.deepEqual(request.collaborationMode, { mode: "plan", settings: { model: "selected-model", reasoning_effort: "high", developer_instructions: null } });
  assert.deepEqual(defaults, { model: "catalog-model", effort: "medium" });
  await service.steer("fixture-thread", { text: "adjust", expectedTurnId: turn.turnId });
  const steer = client.calls.find((call) => call.method === "turn/steer")!.params;
  assert.equal(steer.expectedTurnId, turn.turnId); assert.equal("model" in steer, false);
  await assert.rejects(service.steer("fixture-thread", { text: "wrong", expectedTurnId: "different-turn" }), /不匹配/);
  await assert.rejects(service.compact("fixture-thread"), /进行中的回合/);
  await service.dispose();
});
test("queued next turn waits for native idle, fires once and rejects stale interruption", async () => {
  const { service, client } = await fixture();
  const first = await service.startTurn("fixture-thread", { text: "first" });
  await service.queue("fixture-thread", first.turnId, { text: "remaining work", model: "next-model", effort: "low" });
  client.turns[0].status = "interrupted";
  client.emit("event", { method: "turn/completed", params: { threadId: "fixture-thread", turn: client.turns[0] } });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(client.calls.filter((call) => call.method === "turn/start").length, 1);
  client.active = false;
  client.emit("event", { method: "thread/status/changed", params: { threadId: "fixture-thread", status: { type: "idle" } } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(client.calls.filter((call) => call.method === "turn/start").length, 2);
  assert.equal(client.calls.filter((call) => call.method === "turn/start")[1].params.model, "next-model");
  assert.equal(service.queued("fixture-thread"), null);
  await assert.rejects(service.interrupt("fixture-thread", first.turnId), /回合已变化/);
  await service.dispose();
});
test("draft storage stays separate per conversation; native operation cannot override identity", async () => {
  const { service } = await fixture();
  await service.saveClientState("a", { draft: "one", controls: { model: "a", effort: "low" } });
  await service.saveClientState("b", { draft: "two", controls: { model: "b", effort: "high" } });
  const state = await service.clientState(); assert.equal(state.a.draft, "one"); assert.equal(state.b.draft, "two");
  const archive = nativeActions.find((entry) => entry.id === "archive")!;
  assert.throws(() => nativeParams(archive, { threadId: "other", confirmed: true }, "owned"), /不支持/);
  assert.throws(() => nativeParams(archive, {}, "owned"), /确认/);
  assert.deepEqual(publicNativeResult({ api_key: "secret", access_token: "secret", tokenBudget: 100, name: "safe" }), { tokenBudget: 100, name: "safe" });
  await service.dispose();
});
