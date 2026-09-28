import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CodexConversationClient } from "./codex-conversation-client.js";
import type { ConversationEvent } from "./conversation-types.js";

test("原生进程重连后旧审批与旧工具回执不能命中复用的请求 ID", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-fake-codex-"));
  const bin = path.join(dir, "codex");
  await fs.writeFile(bin, `#!/usr/bin/env node
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.150.1\\n'); process.exit(0); }
let input = '';
process.stdin.on('data', chunk => { input += chunk; let at;
  while ((at = input.indexOf('\\n')) >= 0) { const line = input.slice(0, at); input = input.slice(at + 1);
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') process.stdout.write(JSON.stringify({id: msg.id, result: {}}) + '\\n');
    if (msg.method === 'initialized') { for (const request of [
      {id: 7, method: 'item/commandExecution/requestApproval', params: {threadId: 'thread-1'}},
      {id: 8, method: 'item/permissions/requestApproval', params: {threadId: 'thread-1', permissions: {network: {enabled: true}}}},
      {id: 9, method: 'mcpServer/elicitation/request', params: {threadId: 'thread-1', mode: 'form', requestedSchema: {type: 'object', properties: {name: {type: 'string', pattern: '^safe'}}}}},
      {id: 10, method: 'item/tool/requestUserInput', params: {threadId: 'thread-1', questions: [{id: 'q', isOther: true, options: [{label: '选项', description: '说明'}]}]}},
      {id: 11, method: 'item/tool/requestUserInput', params: {threadId: 'thread-1', questions: [{id: 'q2', isOther: false, options: [{label: '选项', description: '说明'}]}]}}
    ]) process.stdout.write(JSON.stringify(request) + '\\n');
      setTimeout(() => process.exit(0), 350); }
  }
});
`, { mode: 0o755 });
  const prior = process.env.CODEX_CLI_PATH;
  process.env.CODEX_CLI_PATH = bin;
  const client = new CodexConversationClient();
  try {
    const observed: ConversationEvent[] = [];
    client.on("event", (event: ConversationEvent) => observed.push(event));
    const firstEvent = once(client, "event") as Promise<[ConversationEvent]>;
    await client.connect();
    const first = (await firstEvent)[0];
    assert.equal(first.requestId, "7");
    assert.ok(first.connectionNonce);
    await new Promise<void>((resolve) => { const timer = setInterval(() => { if (observed.length >= 5) { clearInterval(timer); resolve(); } }, 1); });
    assert.throws(() => client.respondApproval("thread-1", "8", { permissions: { network: { enabled: true } }, scope: "session" }, first.connectionNonce), /当前回合/);
    assert.throws(() => client.respondApproval("thread-1", "9", { action: "accept", content: { name: "unsafe" } }, first.connectionNonce), /不支持的约束/);
    client.respondApproval("thread-1", "8", { permissions: { network: { enabled: true } }, scope: "turn" }, first.connectionNonce);
    client.respondApproval("thread-1", "9", { action: "cancel" }, first.connectionNonce);
    client.respondApproval("thread-1", "10", { answers: { q: { answers: ["用户自由输入"] } } }, first.connectionNonce);
    assert.throws(() => client.respondApproval("thread-1", "11", { answers: { q2: { answers: ["越过选项"] } } }, first.connectionNonce), /当前选项/);
    await once(client, "disconnect");
    const secondEvent = once(client, "event") as Promise<[ConversationEvent]>;
    await client.connect();
    const second = (await secondEvent)[0];
    assert.equal(second.requestId, "7");
    assert.notEqual(second.connectionNonce, first.connectionNonce);
    assert.throws(() => client.respondApproval("thread-1", "7", { decision: "accept" }, first.connectionNonce), /失效/);
    assert.throws(() => client.respond("thread-1", "7", { success: true }, first.connectionNonce), /失效/);
    client.respondApproval("thread-1", "7", { decision: "decline" }, second.connectionNonce);
  } finally {
    client.dispose();
    if (prior === undefined) delete process.env.CODEX_CLI_PATH;
    else process.env.CODEX_CLI_PATH = prior;
  }
});
