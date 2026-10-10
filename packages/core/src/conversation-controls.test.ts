import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ConversationService } from "./conversation-service.js";
import type { CodexConversationClient } from "./codex-conversation-client.js";
import { nativeActions, nativeParams, publicNativeResult } from "./conversation-native-actions.js";

class NativeFixture extends EventEmitter {
  connectionNonce = "fixture-connection";
  calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  turns: Array<{ id: string; status: string; items: unknown[] }> = [];
  active = false;
  cwd = "";
  async request(method: string, params: Record<string, unknown>) {
    this.calls.push({ method, params });
    const thread = { id: "fixture-thread", cwd: this.cwd, status: { type: this.active ? "active" : "idle" }, turns: this.turns };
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
    throw new Error(`unexpected RPC ${method}`);
  }
}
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
test("native events, history and expanded tool details hide credential fields", async () => {
  const { service, client } = await fixture();
  const secret = "fixture-private-value";
  const item = { id: "tool", type: "mcpToolCall", output: { title: "公开结果", apiKey: secret, nested: { authorization: secret, headers: { cookie: secret }, secret, token: secret } } };
  const events: unknown[] = [];
  const close = service.onEvent("fixture-thread", (event) => events.push(event));
  try {
    client.emit("event", { method: "item/completed", params: { threadId: "fixture-thread", turnId: "tool-turn", item } });
    client.turns = [{ id: "tool-turn", status: "completed", items: [item] }];
    const page = await service.readPage("fixture-thread");
    const detail = await service.readItemDetail("fixture-thread", "tool-turn", "tool");
    for (const value of [JSON.stringify(events), JSON.stringify(page.turns), detail.text]) {
      assert.match(value, /公开结果/); assert.doesNotMatch(value, /fixture-private-value|apiKey|authorization|headers|secret|token/);
    }
  } finally { close(); await service.dispose(); }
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
