import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { WechatChatImportService } from './wechat-chat-import-service.js';
import type { ConversationService } from './conversation-service.js';

async function setup(accountReady?: () => boolean) {
  const root = path.resolve('.tmp/wechat-service-tests', randomUUID()); await fs.mkdir(root, { recursive: true });
  const inbox = path.join(root, 'inbox'); const appData = path.join(root, 'app');
  let starts = 0, sends = 0;
  const listeners = new Map<string, (event: any) => void>();
  const mock = { onEvent: (id: string, listener: (event: any) => void) => { listeners.set(id, listener); return () => { listeners.delete(id); }; },
    emit: (id: string, event: any) => listeners.get(id)?.(event),
    start: async (v: any) => { assert.ok(v.chatAnalysis.batchId); starts++; return { thread: { id: `thread-${starts}` } }; },
    startTurn: async (_: string, v: any) => { sends++; assert.match(v.text, /来源/); return { turnId: 'turn-1' }; },
    read: async () => ({ turns: [{ id: 'turn-1', status: 'completed' }] }) };
  const service = new WechatChatImportService(appData, mock as unknown as ConversationService, { supported: true, inbox, accountReady });
  async function batch(activation: string, wrong = false, text = '·西里\n2026年10月28日\n这是一段合成聊天。\n') {
    const id = randomUUID().toUpperCase(); const folder = path.join(inbox, id); await fs.mkdir(folder);
    const bytes = Buffer.from(text); await fs.writeFile(path.join(folder, 'input-001.txt'), bytes);
    await fs.writeFile(path.join(folder, 'manifest.json'), JSON.stringify({ version: 1, id, files: [{ name: 'input-001.txt', bytes: bytes.length, sha256: wrong ? '0'.repeat(64) : createHash('sha256').update(bytes).digest('hex') }] }));
    await fs.writeFile(path.join(folder, 'workbench-ready.json'), JSON.stringify({ version: 1, activation }));
    return id;
  }
  return { root, inbox, appData, mock, service, batch, counts: () => ({ starts, sends }), activation: async () => JSON.parse(await fs.readFile(path.join(inbox, 'workbench-receiver.json'), 'utf8')).activation };
}

test('启用后离开设置也能接收，摘要核对后创建独立会话；同内容不重复分析', async () => {
  const s = await setup();
  try {
    assert.equal((await s.service.status()).enabled, false);
    await s.service.configure(true, true); const activation = await s.activation();
    const id = await s.batch(activation); await s.service.tick(); await s.service.tick();
    let status = await s.service.status(); assert.equal(status.tasks.find(t => t.id === id)?.threadId, 'thread-1'); assert.deepEqual(s.counts(), { starts: 1, sends: 1 });
    assert.equal(status.tasks.find(t => t.id === id)?.state, 'needs_answer');
    s.mock.emit('thread-1', { method: 'conversation/chatAnalysisAnswer', params: { threadId: 'thread-1', turnId: 'turn-2', text: '我是西里' } });
    s.mock.emit('thread-1', { method: 'turn/completed', params: { turn: { id: 'turn-2', status: 'completed' } } });
    assert.equal((await s.service.status()).tasks.find(t => t.id === id)?.identity, '西里');
    const duplicate = await s.batch(activation); await s.service.tick();
    status = await s.service.status(); assert.equal(status.tasks.find(t => t.id === duplicate)?.state, 'duplicate'); assert.deepEqual(s.counts(), { starts: 1, sends: 1 });
  } finally { s.service.dispose(); }
});
test('摘要不符停止；旧开启周期的标记和关闭后的新分享均不受理', async () => {
  const s = await setup();
  try {
    await assert.rejects(s.service.configure(true, false), /确认/);
    await s.service.configure(true, true); const old = await s.activation();
    const bad = await s.batch(old, true); await s.service.tick(); await s.service.tick();
    assert.match((await s.service.status()).tasks.find(t => t.id === bad)?.error ?? '', /摘要/); assert.equal(s.counts().sends, 0);
    await s.service.configure(false, false); const off = await s.batch(old); await s.service.tick();
    assert.equal((await s.service.status()).tasks.some(t => t.id === off), false);
    await s.service.configure(true, true); assert.notEqual(await s.activation(), old); await s.service.tick();
    assert.equal((await s.service.status()).tasks.some(t => t.id === off), false);
  } finally { s.service.dispose(); }
});
test('提交结果未知保留原会话，不自动重发；启动读取坏配置明确报错', async () => {
  const s = await setup();
  try {
    s.mock.startTurn = async () => { throw new Error('连接中断，结果未知'); };
    await s.service.configure(true, true); const id = await s.batch(await s.activation()); await s.service.tick(); await s.service.tick();
    const task = (await s.service.status()).tasks.find(t => t.id === id)!;
    assert.equal(task.state, 'uncertain'); assert.ok(task.threadId);
    await assert.rejects(s.service.retry(id), /核对/);
  } finally { s.service.dispose(); }
  const bad = path.join(s.root, 'bad'); await fs.mkdir(bad); await fs.writeFile(path.join(bad, 'wechat-chat-import.json'), '{}');
  const restored = new WechatChatImportService(bad, s.mock as unknown as ConversationService, { supported: true, inbox: s.inbox });
  try { assert.match((await restored.status()).error ?? '', /格式/); } finally { restored.dispose(); }
});
test('创建会话途中关闭开关不提交模型，已读提示持久保存', async () => {
  const s = await setup(); let release!: () => void; let entered!: () => void;
  const gate = new Promise<void>(r => { release = r; }); const began = new Promise<void>(r => { entered = r; });
  const start = s.mock.start;
  s.mock.start = async value => { entered(); await gate; return start(value); };
  try {
    await s.service.configure(true, true); const id = await s.batch(await s.activation());
    const processing = s.service.tick(); await began;
    await s.service.configure(false, false); release(); await processing;
    let task = (await s.service.status()).tasks.find(t => t.id === id)!;
    assert.equal(task.state, 'waiting'); assert.equal(s.counts().sends, 0);
    await s.service.acknowledge(id, task.state); task = (await s.service.status()).tasks.find(t => t.id === id)!;
    assert.equal(task.seenState, 'waiting');
  } finally { release(); s.service.dispose(); }
});
test('未连接时保持待分析，账号恢复后继续；多来源在分析前拒绝', async () => {
  let online = false; const s = await setup(() => online);
  try {
    await s.service.configure(true, true); const id = await s.batch(await s.activation()); await s.service.tick();
    assert.equal((await s.service.status()).tasks.find(t => t.id === id)?.state, 'waiting'); assert.equal(s.counts().starts, 0);
    online = true; await s.service.tick(); await s.service.tick();
    assert.equal(s.counts().sends, 1);
    s.mock.emit('thread-1', { method: 'conversation/chatAnalysisAnswer', params: { turnId: 'turn-2', text: '我是西里' } });
    s.mock.emit('thread-1', { method: 'turn/completed', params: { turn: { id: 'turn-2', status: 'completed' } } });
    const multiple = await s.batch(await s.activation(), false, '不同来源');
    const manifestFile = path.join(s.inbox, multiple, 'manifest.json'); const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
    manifest.files.push({ ...manifest.files[0], name: 'input-002.txt' }); await fs.writeFile(manifestFile, JSON.stringify(manifest));
    await s.service.tick(); assert.match((await s.service.status()).tasks.find(t => t.id === multiple)?.error ?? '', /一份聊天记录/); assert.equal(s.counts().sends, 1);
  } finally { s.service.dispose(); }
});
