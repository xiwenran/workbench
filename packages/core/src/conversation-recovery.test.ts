import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { CodexConversationClient } from "./codex-conversation-client.js";
import { ConversationRecoveryStore, recoveryText } from "./conversation-recovery.js";
import { ConversationService } from "./conversation-service.js";
import type { CodexThread, CodexTurn } from "./conversation-types.js";

class RecoveryEngine extends EventEmitter {
  connectionNonce = "fixture-connection";
  nativeProcessId: number | undefined;
  threads = new Map<string, { thread: CodexThread; turns: CodexTurn[] }>();
  sends: Array<Record<string, unknown>> = [];
  responses: object[] = [];
  resumeStatus = "idle";
  beforeStart?: () => Promise<void>;

  event(method: string, params: object, requestId?: string) {
    this.emit("event", { method, params, requestId, connectionNonce: this.connectionNonce });
  }

  async request(method: string, params: Record<string, unknown>) {
    const id = String(params.threadId);
    const chat = this.threads.get(id)!;
    if (method === "thread/start") {
      const thread = { id: `chat-${this.threads.size + 1}`, cwd: params.cwd as string, modelProvider: "openai", status: { type: "idle" }, turns: [] };
      this.threads.set(thread.id, { thread, turns: [] });
      return { thread };
    }
    if (method === "thread/read") return { thread: { ...chat.thread, turns: chat.turns } };
    if (method === "thread/turns/list") return { data: chat.turns.slice().reverse().slice(0, Number(params.limit)) };
    if (method === "thread/resume") return { thread: { ...chat.thread, status: { type: this.resumeStatus } } };
    if (method === "configRequirements/read") return { requirements: null };
    if (method === "permissionProfile/list") return { data: [{ id: ":read-only", allowed: true }] };
    if (method === "turn/interrupt") return {};
    if (method === "turn/start") {
      await this.beforeStart?.();
      this.sends.push(params);
      const turn = { id: `turn-${this.sends.length}`, status: "inProgress", items: [{ type: "userMessage", id: "input" }] };
      chat.turns.push(turn);
      chat.thread.status = { type: "active" };
      this.event("turn/started", { threadId: id, turn });
      return { turn };
    }
    throw new Error(`Unexpected method ${method}`);
  }

  respond(_threadId: string, _requestId: string, result: object) { this.responses.push(result); }
}

test("recovery rechecks the journal and native turn, skips stopped/completed chats and starts at most one safe continuation", async () => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "workbench-recovery-test-")));
  const journal = new ConversationRecoveryStore(path.join(dir, "conversation-recovery.json"));
  const engine = new RecoveryEngine();
  const processBeforeRestart = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  const exited = once(processBeforeRestart, "exit");
  await once(processBeforeRestart, "spawn");
  engine.nativeProcessId = processBeforeRestart.pid;
  const makeService = () => new ConversationService(dir, engine as unknown as CodexConversationClient, undefined, { namespace: "codex-managed" });
  const original = makeService();
  try {
    const begin = async (text: string) => {
      const { thread } = await original.start({ cwd: dir });
      engine.beforeStart = async () => {
        const entry = (await journal.list()).find(row => row.threadId === thread.id);
        assert.equal(entry?.turnId, undefined, "intent is persisted before native send");
        assert.equal(entry?.processId, engine.nativeProcessId);
      };
      const { turnId } = await original.startTurn(thread.id, { text });
      engine.beforeStart = undefined;
      return { id: thread.id, turnId, ...engine.threads.get(thread.id)! };
    };
    const safe = await begin("整理一段文字");
    const running = await begin("分析一个问题");
    const stopped = await begin("主动停止");
    const completed = await begin("已经完成");
    const risky = await begin("处理后续");
    const ambiguous = await begin("未落盘的操作");
    await original.interrupt(stopped.id, stopped.turnId);
    completed.turns[0]!.status = "completed";
    engine.event("turn/completed", { threadId: completed.id, turn: { id: completed.turnId, status: "completed" } });
    risky.turns[0]!.items!.push({ type: "commandExecution", id: "tool" });
    engine.event("item/started", { threadId: risky.id, turnId: risky.turnId, item: { type: "commandExecution" } });
    risky.turns[0]!.status = "failed";
    engine.event("turn/completed", { threadId: risky.id, turn: { id: risky.turnId, status: "failed" } });
    ambiguous.turns[0]!.items = [];
    for (const chat of [safe, stopped, completed, risky, ambiguous]) chat.thread.status = { type: "notLoaded" };
    processBeforeRestart.kill("SIGKILL");
    assert.deepEqual(await exited, [null, "SIGKILL"]);
    engine.nativeProcessId = process.pid;
    const restarted = makeService();
    const candidates = await restarted.recoveryCandidates();
    const byThread = new Map(candidates.map(entry => [entry.threadId, entry]));
    assert.deepEqual(new Map(candidates.map(({ threadId, state }) => [threadId, state])), new Map([
      [safe.id, "ready"], [running.id, "running"], [risky.id, "review"], [ambiguous.id, "review"]
    ]));
    assert.equal(engine.sends.length, 6);
    await assert.rejects(restarted.resumeRecovery(byThread.get(risky.id)!.id), /需要核对/);
    await assert.rejects(restarted.resumeRecovery(byThread.get(running.id)!.id), /需要核对/);
    const candidate = byThread.get(safe.id)!;
    engine.resumeStatus = "active";
    await assert.rejects(restarted.resumeRecovery(candidate.id), /无法安全续做/);
    engine.resumeStatus = "idle";
    engine.removeAllListeners("event");
    // Reopen with a fresh emitter subscription, like a restarted local service.
    const reopened = makeService();
    const attempts = await Promise.allSettled([reopened.resumeRecovery(candidate.id), reopened.resumeRecovery(candidate.id)]);
    assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(engine.sends.length, 7);
    const sent = engine.sends.at(-1)!;
    assert.equal(sent.threadId, safe.id);
    assert.equal(sent.permissions, ":read-only");
    assert.equal(sent.approvalPolicy, "on-request");
    assert.equal(sent.approvalsReviewer, "user");
    assert.deepEqual(sent.input, [{ type: "text", text: recoveryText }]);
    engine.event("item/tool/call", { threadId: safe.id, turnId: safe.turns.at(-1)!.id, tool: "tuyan_browser", arguments: {} }, "tool-request");
    assert.match(JSON.stringify(engine.responses.at(-1)), /续做首轮只能核对进度/);
    assert.equal((await reopened.recoveryCandidates()).some(row => row.id === candidate.id), false);
  } finally {
    if (processBeforeRestart.exitCode === null && processBeforeRestart.signalCode === null) processBeforeRestart.kill("SIGKILL");
    await exited;
  }
});
