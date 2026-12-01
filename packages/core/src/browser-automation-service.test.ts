import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BrowserAutomationService } from './browser-automation-service.js';

async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'browser-service-'));
  const cwd = path.join(root, 'project');
  await mkdir(cwd);
  const calls: unknown[] = [];
  let handler: () => Promise<unknown> = async () => ({ content: [{ type: 'text' as const, text: '### Page\n- Page URL: https://example.com\n### Snapshot\n```yaml\n- document\n```' }] });
  let closed = 0;
  const service = new BrowserAutomationService({ appDataDir: root, launch: { command: process.execPath, args: ['cli.js'] }, transportFactory: async () => ({ callTool: async (name, args) => { calls.push({ name, args }); return handler(); }, close: async () => { closed++; } }) });
  await service.configure({ enabled: true });
  return { root, cwd, calls, service, owner: { threadId: 'thread-a', cwd }, setHandler: (value: typeof handler) => { handler = value; }, closed: () => closed };
}

test('首次真实网页调用后才连接，单会话占用，暂停和恢复重新核对页面', async () => {
  const s = await setup();
  assert.equal((await s.service.control('connect')).state, 'waiting_page');
  await assert.rejects(s.service.execute(s.owner, 'click', { target: 'a', element: 'a' }), /核对/);
  await s.service.execute(s.owner, 'snapshot', {});
  assert.equal((await s.service.status()).state, 'connected');
  await assert.rejects(s.service.execute({ ...s.owner, threadId: 'other' }, 'snapshot', {}), /占用/);
  await s.service.control('pause');
  assert.equal(s.closed(), 1);
  await s.service.control('resume');
  await assert.rejects(s.service.execute(s.owner, 'click', { target: 'a', element: 'a' }), /核对/);
  await s.service.dispose();
});

test('暂停撤销正在执行的调用，迟到结果不能恢复状态', async () => {
  const s = await setup();
  let release!: (value: { content: { type: 'text'; text: string }[] }) => void;
  s.setHandler(() => new Promise(resolve => { release = resolve; }));
  const pending = s.service.execute(s.owner, 'snapshot', {});
  while (!release) await new Promise(resolve => setTimeout(resolve, 1));
  await assert.rejects(s.service.execute(s.owner, 'snapshot', {}), /执行中/);
  const rejected = assert.rejects(pending, /撤销/);
  const pausing = s.service.control('pause');
  await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal((await s.service.status()).occupied, true);
  const resuming = s.service.control('resume');
  await assert.rejects(s.service.execute({ ...s.owner, threadId: 'other' }, 'snapshot', {}), /撤销|占用/);
  release({ content: [{ type: 'text', text: 'late' }] });
  await rejected;
  await Promise.all([pausing, resuming]);
  assert.equal((await s.service.status()).state, 'waiting_page');
  assert.equal((await s.service.status()).occupied, false);
});

test('损坏配置显示错误但可修复，暂停后新实例保持关闭', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'browser-config-'));
  await writeFile(path.join(root, 'browser-automation.json'), '{broken');
  const options = { appDataDir: root, launch: { command: process.execPath, args: [] } };
  const service = new BrowserAutomationService(options);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await service.status()).state, 'error');
  await service.configure({ enabled: true });
  assert.equal((await service.status()).state, 'waiting_page');
  await service.control('pause');
  assert.equal((await service.status()).state, 'paused');
  const restarted = new BrowserAutomationService(options);
  assert.equal((await restarted.status()).enabled, false);
  assert.equal((await restarted.status()).state, 'off');
  await service.control('resume');
  assert.equal((await service.status()).state, 'waiting_page');
});

test('tabs 成功提示不能代替真实页面快照，transport 断开撤销连接状态', async () => {
  const s = await setup();
  s.setHandler(async () => ({ content: [{ type: 'text', text: 'No open tabs. Navigate to a URL to create one.' }] }));
  await s.service.execute(s.owner, 'tabs', { action: 'list' });
  assert.equal((await s.service.status()).state, 'waiting_page');
  await assert.rejects(s.service.execute(s.owner, 'click', { target: 'e1' }), /核对/);
  let connected = true;
  const service = new BrowserAutomationService({ appDataDir: s.root, launch: { command: 'node', args: [] }, transportFactory: async () => ({ isConnected: () => connected, close: async () => {}, callTool: async () => ({ content: [{ type: 'text', text: '### Page\n- Page URL: https://example.com\n### Snapshot\n- document' }] }) }) });
  await service.execute(s.owner, 'snapshot', {});
  assert.equal((await service.status()).state, 'connected');
  connected = false;
  assert.equal((await service.status()).state, 'error');
  assert.equal((await service.status()).occupied, false);
  await s.service.dispose();
});

test('严格白名单拒绝任意工具、额外参数和用户输出路径', async () => {
  const s = await setup();
  await assert.rejects(s.service.execute(s.owner, 'evaluate' as never, {}), /工具/);
  await assert.rejects(s.service.execute(s.owner, 'snapshot', { filename: '/tmp/out' }), /参数/);
  await assert.rejects(s.service.execute(s.owner, 'tabs', { action: 'close' }), /参数/);
  await assert.rejects(s.service.execute(s.owner, 'navigate', { url: 'file:///etc/passwd' }), /网址/);
  await s.service.execute(s.owner, 'snapshot', {});
  await assert.rejects(s.service.execute(s.owner, 'screenshot', { filename: '/tmp/out' }), /参数/);
  await s.service.dispose();
});

test('上传只接受任务目录内普通文件，拒绝秘密、目录和符号链接逃逸', async () => {
  const s = await setup();
  await writeFile(path.join(s.cwd, 'normal.txt'), 'ok');
  await writeFile(path.join(s.cwd, '.env'), 'test');
  await writeFile(path.join(s.root, 'outside.txt'), 'outside');
  await symlink(path.join(s.root, 'outside.txt'), path.join(s.cwd, 'link.txt'));
  await s.service.execute(s.owner, 'snapshot', {});
  for (const name of ['.env', 'Login Data', 'Cookies', 'link.txt', '.', '../outside.txt']) {
    await assert.rejects(s.service.execute(s.owner, 'upload', { paths: [name] }), /文件/);
  }
  await s.service.execute(s.owner, 'upload', { paths: ['normal.txt'] });
  assert.equal(s.calls.length, 2);
  await s.service.dispose();
});

test('回合停止撤销网页操作和占用，其他会话需要重新核对页面', async () => {
  const s = await setup();
  let pendingCall!: (value: unknown) => void;
  s.setHandler(() => new Promise(resolve => { pendingCall = resolve; }));
  const call = new AbortController();
  const rejected = assert.rejects(s.service.execute(s.owner, 'snapshot', {}, call.signal), /撤销/);
  while (!pendingCall) await new Promise(resolve => setImmediate(resolve));
  call.abort();
  assert.equal((await s.service.status()).occupied, true);
  pendingCall({});
  await rejected;
  while ((await s.service.status()).occupied) await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.closed(), 1);
  assert.equal((await s.service.status()).state, 'waiting_page');
  await s.service.dispose();
});

test('连接初始化中重配会关闭迟到连接，不会发出网页调用', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'browser-reconfigure-'));
  let release!: (transport: { callTool: () => Promise<unknown>; close: () => Promise<void> }) => void;
  let closed = 0;
  let called = 0;
  const service = new BrowserAutomationService({ appDataDir: root, launch: { command: 'node', args: [] }, transportFactory: () => new Promise(resolve => { release = resolve; }) });
  await service.configure({ enabled: true });
  const pending = service.execute({ threadId: 'a', cwd: root }, 'snapshot', {});
  while (!release) await new Promise(resolve => setTimeout(resolve, 1));
  const rejected = assert.rejects(pending, /撤销/);
  const configuring = service.configure({ enabled: false });
  await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal((await service.status()).occupied, true);
  const reconnecting = service.control('resume');
  await assert.rejects(service.execute({ threadId: 'b', cwd: root }, 'snapshot', {}), /撤销|占用/);
  release({ callTool: async () => { called++; return {}; }, close: async () => { closed++; } });
  await rejected;
  await Promise.all([configuring, reconnecting]);
  assert.equal(closed, 1);
  assert.equal(called, 0);
  assert.equal((await service.status()).state, 'waiting_page');
  assert.equal((await service.status()).occupied, false);
});

test('选择、新建标签和导航后均需重新读取快照才能写入', async () => {
  const s = await setup();
  for (const [tool, args] of [['tabs', { action: 'select', index: 0 }], ['tabs', { action: 'new' }], ['navigate', { url: 'https://example.com' }]] as const) {
    await s.service.execute(s.owner, 'snapshot', {});
    await s.service.execute(s.owner, tool, args);
    assert.equal((await s.service.status()).state, 'waiting_page');
    await assert.rejects(s.service.execute(s.owner, 'type', { target: 'e1', text: 'write' }), /核对/);
  }
  await s.service.dispose();
});

test('关闭失败继续保留占用，确认关闭后才能建立另一连接', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'browser-close-'));
  let failClose = true;
  let opened = 0;
  const service = new BrowserAutomationService({ appDataDir: root, launch: { command: 'node', args: [] }, transportFactory: async () => {
    opened++;
    return { close: async () => { if (failClose) throw new Error('unknown'); }, callTool: async () => ({ content: [{ type: 'text', text: '### Page\n- Page URL: https://example.com\n### Snapshot\n- document' }] }) };
  } });
  await service.configure({ enabled: true });
  await service.execute({ threadId: 'a', cwd: root }, 'snapshot', {});
  await service.control('pause');
  assert.equal((await service.status()).occupied, true);
  await service.control('resume');
  await assert.rejects(service.execute({ threadId: 'b', cwd: root }, 'snapshot', {}), /关闭|占用/);
  assert.equal(opened, 1);
  failClose = false;
  await service.control('disconnect');
  assert.equal((await service.status()).occupied, false);
  await service.control('resume');
  await service.execute({ threadId: 'b', cwd: root }, 'snapshot', {});
  assert.equal(opened, 2);
  await service.dispose();
});

test('空闲连接关闭尚未完成时，并发暂停恢复不能提前释放占用', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'browser-control-queue-'));
  let release!: () => void;
  let closing = false, opened = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const service = new BrowserAutomationService({ appDataDir: root, launch: { command: 'node', args: [] }, transportFactory: async () => {
    opened++;
    return { close: async () => { closing = true; await gate; }, callTool: async () => ({ content: [{ type: 'text', text: '### Page\n- Page URL: https://example.com\n### Snapshot\n- document' }] }) };
  } });
  await service.configure({ enabled: true });
  await service.execute({ threadId: 'a', cwd: root }, 'snapshot', {});
  const pausing = service.control('pause');
  while (!closing) await new Promise(resolve => setImmediate(resolve));
  const resuming = service.control('resume');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await service.status()).occupied, true);
  await assert.rejects(service.execute({ threadId: 'b', cwd: root }, 'snapshot', {}), /撤销|占用/);
  assert.equal(opened, 1);
  release();
  await Promise.all([pausing, resuming]);
  assert.equal((await service.status()).occupied, false);
  await service.execute({ threadId: 'b', cwd: root }, 'snapshot', {});
  assert.equal(opened, 2);
  await service.dispose();
});

test('网页内容限定文本和图片总量，错误回执不报告已连接', async () => {
  const s = await setup();
  s.setHandler(async () => ({ content: [{ type: 'text', text: 'a'.repeat(100_000) }] }));
  const result = await s.service.execute(s.owner, 'snapshot', {});
  assert.ok(JSON.stringify(result).length < 33_000);
  s.setHandler(async () => ({ isError: true, content: [{ type: 'text', text: 'missing page' }] }));
  assert.equal((await s.service.execute(s.owner, 'snapshot', {})).isError, true);
  assert.equal((await s.service.status()).state, 'error');
  s.setHandler(async () => ({ content: [{ type: 'image', data: 'a'.repeat(5_000_000), mimeType: 'image/png' }] }));
  const omitted = await s.service.execute(s.owner, 'snapshot', {});
  assert.equal(omitted.content.some(item => item.type === 'image'), false);
  assert.ok(omitted.content.some(item => item.type === 'text' && item.text.includes('省略')));
  await s.service.dispose();
  const unavailable = new BrowserAutomationService({ appDataDir: s.root });
  assert.equal((await unavailable.status()).state, 'unavailable');
});
