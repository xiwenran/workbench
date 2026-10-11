import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConversationService } from "./conversation-service.js";
import type { CodexConversationClient } from "./codex-conversation-client.js";

test("持久化宿主子线程恢复后，发送、审查、语音、原生管理、业务工具和权限审批均不能旁路", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-host-guards-"));
  await fs.writeFile(path.join(dir, "codex-managed-conversation-links.json"), JSON.stringify([{ threadId: "child", cwd: dir, createdAt: "now", hostTask: {
    kind: "tuyan-host", id: "task", requestId: "request", parentThreadId: "parent", parentTurnId: "parent-turn", name: "执行末端", cwd: dir,
    writableFiles: [], model: "gpt-6.1-sol", effort: "medium", turnId: "child-turn", status: "completed"
  } }]));
  let called = false;
  class Client extends EventEmitter { async request() { called = true; throw new Error("不应调用原生引擎"); } }
  const service = new ConversationService(dir, new Client() as unknown as CodexConversationClient, undefined, { namespace: "codex-managed", managedCodexHome: dir, ownsClient: false });
  await assert.rejects(service.startTurn("child", { text: "再派发" }), /执行末端/);
  await assert.rejects(service.review("child", { type: "uncommittedChanges" }), /独立启动审查/);
  await assert.rejects(service.realtime("child", "start", "v=0\n"), /独立启动语音/);
  await assert.rejects(service.nativeAction("child", "goal-set", { objective: "继续" }), /父会话管理/);
  await assert.rejects(service.runTool("child", "tuyan_generate_image", {}), /执行末端/);
  await assert.rejects(service.approve("child", "request", { decision: "accept" }), /提升权限/);
  await assert.rejects(service.interrupt("child"), /父会话工具管理/);
  assert.equal(called, false);
  await service.dispose();
});
