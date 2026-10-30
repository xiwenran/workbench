import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { PublishingWorkspaceService } from '../../../packages/core/src/publishing-workspace.js';
import { PublishingLedger } from '../../../packages/core/src/publishing-ledger.js';
import { createPublishingWorkspaceRouter } from './publishing-workspace.js';

test('原页编号仅重新准备路由接收，严格校验后传到核心，普通重试保持无编号', async () => {
  const calls: unknown[][] = [];
  const service = { retryPreparation: async (...args: unknown[]) => { calls.push(args); return {}; }, prepare: async () => { throw new Error('不应调用'); } } as unknown as PublishingWorkspaceService;
  const app = createPublishingWorkspaceRouter(service, { port: 48991, sessionToken: 'retry-test' });
  const request = (action: string, body: object) => app.request(`http://localhost:48991/publishing/projects/p1/tasks/t1/${action}`, { method: 'POST', headers: { host: 'localhost:48991', 'content-type': 'application/json', 'x-tuyan-session': 'retry-test' }, body: JSON.stringify(body) });
  const body = { revision: 1, digest: 'digest' }, target = 'A'.repeat(32);
  for (const value of ['', 'a'.repeat(31), 'g'.repeat(32), 12, null]) assert.equal((await request('retry-preparation', { ...body, target: value })).status, 400);
  assert.equal((await request('prepare', { revision: 1, target })).status, 400);
  assert.equal((await request('retry-preparation', { ...body, target, extra: true })).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await request('retry-preparation', { ...body, target })).status, 200);
  assert.equal((await request('retry-preparation', body)).status, 200);
  assert.deepEqual(calls, [['p1', 1, 't1', 'digest', target], ['p1', 1, 't1', 'digest', undefined]]);
});

test('真实路由通过同一核心完成绑定、准备、授权和一次提交；跨来源、旧摘要及任意文件预览拒绝', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'publishing-router-')), project = path.join(root, 'project'); await mkdir(project);
  const image = path.join(project, 'image.png'), bytes = Buffer.from('89504e470d0a1a0a', 'hex'); await writeFile(image, bytes);
  const hash = createHash('sha256').update(bytes).digest('hex'); let submits = 0;
  const service = new PublishingWorkspaceService({ projectRoot: async id => { if (id !== 'p1') throw new Error('项目不存在'); return project; }, ledger: new PublishingLedger(path.join(root, 'ledger')), adapter: () => ({ account: async () => ({ id: 'authorA', name: 'A' }), close() {}, prepare: async task => ({ accountId: task.accountId, title: task.title, content: task.content, imageCount: 1, imageKeys: [hash], targetId: 'tab' }), inspect: async (_task, preview) => preview, submit: async () => { submits++; }, verify: async () => ({ status: 'unknown', reason: '离线测试' }) }) });
  const app = createPublishingWorkspaceRouter(service, { port: 48991, sessionToken: 'test-session' });
  const base = 'http://localhost:48991/publishing/projects/p1';
  const request = (suffix = '', body?: unknown, extra: Record<string, string> = {}) => app.request(base + suffix, { method: body === undefined ? 'GET' : 'POST', headers: { host: 'localhost:48991', 'x-tuyan-session': 'test-session', 'Content-Type': 'application/json', ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  assert.equal((await app.request(base, { headers: { host: 'localhost:48991' } })).status, 401);
  assert.equal((await request('', undefined, { origin: 'https://attacker.example' })).status, 403);
  let response = await request('/bindings', { revision: 0, name: '账号A', accountId: 'authorA', channel: 'bitbrowser', connectionId: 'windowA' }); assert.equal(response.status, 200);
  let view = await response.json() as any; const bindingId = view.bindings[0].id;
  view = await (await request(`/bindings/${bindingId}/verify`, { revision: view.revision })).json();
  view = await (await request('/tasks', { revision: view.revision, bindingId, title: '标题', content: '正文', images: [image], scheduledAt: new Date().toISOString(), review: { rightsConfirmed: true, factsConfirmed: true, platformRulesConfirmed: true, aiGenerated: false, commercial: false } })).json();
  const task = view.tasks[0]; assert.equal(submits, 0);
  response = await request(`/tasks/${task.id}/media/0`); assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'image/png'); assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.equal((await request(`/tasks/${task.id}/media/-1`)).status, 400);
  assert.equal((await request(`/tasks/${task.id}/run`, { revision: view.revision })).status, 400);
  view = await (await request(`/tasks/${task.id}/prepare`, { revision: view.revision })).json();
  assert.equal((await request(`/tasks/${task.id}/approve`, { revision: view.revision, digest: 'old' })).status, 400);
  view = await (await request(`/tasks/${task.id}/approve`, { revision: view.revision, digest: task.digest })).json();
  view = await (await request(`/tasks/${task.id}/run`, { revision: view.revision })).json();
  assert.equal(view.tasks[0].status, 'unknown'); assert.equal(submits, 1);
  assert.equal((await request(`/tasks/${task.id}/run`, { revision: view.revision })).status, 400); assert.equal(submits, 1);
  await service.dispose();
});

test('比特连接密钥仅内存保存、响应和项目文件无明文，非法远端地址拒绝', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'publishing-connection-'));
  const service = new PublishingWorkspaceService({ projectRoot: async () => root, ledger: new PublishingLedger(path.join(root, 'ledger')), adapter: () => { throw new Error('本测试不应连接'); } });
  let view = await service.view('p1');
  view = await service.setConnection('p1', view.revision, { address: 'http://127.0.0.1:54346', apiKey: 'session-private-key' });
  assert.equal(JSON.stringify(view).includes('session-private-key'), false); assert.equal(view.connection.apiKeyConfigured, true);
  const { readFile } = await import('node:fs/promises');
  assert.equal((await readFile(path.join(root, '.publishing/workspace.json'), 'utf8')).includes('session-private-key'), false);
  await assert.rejects(service.setConnection('p1', view.revision, { address: 'https://external.example', apiKey: null }), /本机/);
  const reopened = new PublishingWorkspaceService({ projectRoot: async () => root, ledger: service.ledger, adapter: () => { throw new Error('unexpected'); } });
  assert.equal((await reopened.view('p1')).connection.apiKeyConfigured, false);
  await service.dispose(); await reopened.dispose();
});

test('人工登记路由要求本机会话、当前摘要和明确确认，登记后只读核验且不提交', async () => {
  const project = await mkdtemp(path.join(tmpdir(), 'publishing-manual-router-')), image = path.join(project, 'image.png');
  const bytes = Buffer.from('89504e470d0a1a0a', 'hex'); await writeFile(image, bytes);
  const hash = createHash('sha256').update(bytes).digest('hex'); let submits = 0, observes = 0;
  const service = new PublishingWorkspaceService({ projectRoot: async () => project, ledger: new PublishingLedger(path.join(project, 'ledger')), adapter: () => ({ account: async () => ({ id: 'authorA', name: 'A' }), close() {}, prepare: async task => ({ accountId: task.accountId, title: task.title, content: task.content, imageCount: 1, imageKeys: [hash], targetId: 'test' }), inspect: async (_task, preview) => preview, submit: async () => { submits++; }, verify: async () => ({ status: 'unknown' as const, reason: '离线' }), observeManualPublication: async (_task, postId) => { observes++; return { status: 'pending' as const, postId }; } }) });
  let view = await service.addBinding('p1', 0, { name: 'A', channel: 'bitbrowser', accountId: 'authorA', connectionId: 'window' });
  view = await service.verifyBinding('p1', view.revision, view.bindings[0]!.id);
  view = await service.createTask('p1', view.revision, { bindingId: view.bindings[0]!.id, title: '标题', content: '正文', images: [image], scheduledAt: new Date().toISOString(), review: { rightsConfirmed: true, factsConfirmed: true, platformRulesConfirmed: true, aiGenerated: false, commercial: false } });
  view = await service.prepare('p1', view.revision, view.tasks[0]!.id);
  const item = view.tasks[0]!, app = createPublishingWorkspaceRouter(service, { port: 48991, sessionToken: 'manual-session' });
  const url = `http://localhost:48991/publishing/projects/p1/tasks/${item.id}/manual-publication`;
  const body = { revision: view.revision, digest: item.digest, reference: 'a'.repeat(24), confirmed: true };
  const request = (data: object, headers: Record<string, string> = {}) => app.request(url, { method: 'POST', headers: { host: 'localhost:48991', 'content-type': 'application/json', 'x-tuyan-session': 'manual-session', ...headers }, body: JSON.stringify(data) });
  assert.equal((await app.request(url, { method: 'POST', headers: { host: 'localhost:48991' }, body: JSON.stringify(body) })).status, 401);
  assert.equal((await request(body, { origin: 'https://attacker.example' })).status, 403);
  assert.equal((await request({ ...body, confirmed: false })).status, 400);
  assert.equal((await request({ ...body, digest: 'old' })).status, 400);
  assert.equal((await request({ ...body, extra: true })).status, 400);
  assert.equal(observes, 0);
  const response = await request(body); assert.equal(response.status, 200);
  const result = await response.json() as typeof view;
  assert.equal(result.tasks[0]!.record?.manualPublication?.postId, 'a'.repeat(24));
  assert.equal(result.tasks[0]!.record?.evidence?.status, 'pending'); assert.equal(observes, 1); assert.equal(submits, 0);
  await service.dispose();
});

test('清理计划和执行仅POST并复用本机会话，HTTP不能注入清理路径或Trash实现', async () => {
  const calls: unknown[][] = [], plan = { digest: 'a'.repeat(64), taskId: 't1', taskDigest: 'b'.repeat(64), directory: '/isolated/snapshot', files: [{ path: '/isolated/snapshot/0.png', bytes: 8, sha256: 'c'.repeat(64) }], totalBytes: 8, destination: 'trash' };
  const service = { previewSnapshotCleanup: async (...args: unknown[]) => { calls.push(['plan', ...args]); return plan; }, cleanupSnapshot: async (...args: unknown[]) => { calls.push(['cleanup', ...args]); return { revision: 2 }; } } as unknown as PublishingWorkspaceService;
  const app = createPublishingWorkspaceRouter(service, { port: 48991, sessionToken: 'cleanup-test' });
  const base = 'http://localhost:48991/publishing/projects/p1/tasks/t1';
  const request = (path: string, body?: object, headers: Record<string, string> = {}) => app.request(base + path, { method: body ? 'POST' : 'GET', headers: { host: 'localhost:48991', 'content-type': 'application/json', 'x-tuyan-session': 'cleanup-test', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  assert.equal((await request('/snapshot-cleanup-plan')).status, 404);
  assert.equal((await request('/snapshot-cleanup')).status, 404);
  assert.equal((await request('/snapshot-cleanup-plan', { revision: 1 }, { origin: 'https://attacker.example' })).status, 403);
  assert.equal((await request('/snapshot-cleanup', { revision: 1, planDigest: plan.digest, directory: '/user/data' })).status, 400);
  assert.equal((await request('/snapshot-cleanup', { revision: 1, planDigest: plan.digest, trash: 'custom' })).status, 400);
  assert.deepEqual(calls, []);
  assert.deepEqual(await (await request('/snapshot-cleanup-plan', { revision: 1 })).json(), plan);
  assert.equal((await request('/snapshot-cleanup', { revision: 1, planDigest: plan.digest })).status, 200);
  assert.deepEqual(calls, [['plan', 'p1', 1, 't1'], ['cleanup', 'p1', 1, 't1', plan.digest]]);
});
