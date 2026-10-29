import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CodexConversationClient } from "./codex-conversation-client.js";
import type { ConversationEvent } from "./conversation-types.js";
import type { CodexRuntimeDescription } from "./codex-runtime.js";

test('惰性 resolver 失败或空结果明确拒绝，不借宿主 CLI', async () => {
  for (const resolveRuntime of [async () => { throw new Error('fixture unavailable'); }, async () => undefined as unknown as CodexRuntimeDescription]) {
    const client = new CodexConversationClient(undefined, { resolveRuntime });
    try {
      await assert.rejects(client.request('account/read'), /fixture unavailable|运行资源不可用/);
      assert.equal(client.runtime, undefined); assert.equal(client.connectionNonce, undefined);
    } finally { client.dispose(); }
  }
});

test('惰性解析并发复用连接，config 重入后继续原请求且保持活跃连接', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazy-codex-'));
  const bin = path.join(dir, 'codex');
  await fs.writeFile(bin, `#!/usr/bin/env node
let input='';process.stdin.on('data',chunk=>{input+=chunk;let at;
while((at=input.indexOf('\\n'))>=0){const msg=JSON.parse(input.slice(0,at));input=input.slice(at+1);
if(msg.id!==undefined)process.stdout.write(JSON.stringify({id:msg.id,result:{method:msg.method}})+'\\n');
if(msg.method==='fixture/exit')setTimeout(()=>process.exit(0),10);}});
`, { mode: 0o755 });
  const runtime: CodexRuntimeDescription = { source: 'bundled', executablePath: bin, codexHome: path.join(dir, 'home'), platform: process.platform, arch: process.arch, version: 'fixture' };
  let resolves = 0, preparations = 0;
  let preparation: Promise<void> | undefined;
  let nonce: string | undefined;
  const client = new CodexConversationClient(undefined, {
    resolveRuntime: async () => { resolves++; return runtime; },
    beforeRequest: async method => {
      if (method.startsWith('config/') || nonce === client.connectionNonce) return;
      preparation ??= (async () => {
        preparations++;
        assert.deepEqual(await client.request('config/write'), { method: 'config/write' });
        nonce = client.connectionNonce;
      })();
      await preparation;
    }
  });
  try {
    const results = await Promise.all([client.request('thread/start', {}, 2000), client.request('model/list', {}, 2000)]);
    assert.deepEqual(results, [{ method: 'thread/start' }, { method: 'model/list' }]);
    assert.equal(resolves, 1); assert.equal(preparations, 1);
    const connected = client.connectionNonce;
    assert.deepEqual(await client.request('thread/read', {}, 2000), { method: 'thread/read' });
    assert.equal(client.connectionNonce, connected); assert.equal(resolves, 1); assert.equal(preparations, 1);
    const disconnected = once(client, 'disconnect');
    await client.request('fixture/exit', {}, 2000); await disconnected;
  } finally { await client.dispose(); }
});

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

test("连接等待期间关闭客户端：之后不再启动引擎进程", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-dispose-race-"));
  const bin = path.join(dir, "codex"), marker = path.join(dir, "started");
  await fs.writeFile(bin, `#!/usr/bin/env node
require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes');
process.stdin.on('data', () => {});
`, { mode: 0o755 });
  const runtime: CodexRuntimeDescription = { source: 'bundled', executablePath: bin, codexHome: path.join(dir, 'home'), platform: process.platform, arch: process.arch, version: 'fixture' };
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const client = new CodexConversationClient(undefined, { resolveRuntime: async () => { await gate; return runtime; } });
  const pending = client.request('account/read', {}, 2000).catch(error => error);
  await new Promise(resolve => setTimeout(resolve, 20));
  const disposing = client.dispose();
  release();
  await disposing;
  assert.ok((await pending) instanceof Error);
  await new Promise(resolve => setTimeout(resolve, 200));
  await assert.rejects(fs.stat(marker), { code: "ENOENT" });
});
