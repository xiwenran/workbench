import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { renameSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { publishingCliPath, startPublishingCli } from '../src/publishing-cli.js';
import { createZhifaIntegrationRouter } from '../../../server/src/routes/zhifa-integration.js';
import { ZhifaIntegrationService } from '../../../packages/core/src/zhifa-integration.js';
import { YixiaoerPublishingAdapter } from '../../../packages/core/src/publishing-yixiaoer.js';
import { createPublishingWorkspaceRouter } from '../../../server/src/routes/publishing-workspace.js';
import type { PublishingWorkspaceService } from '../../../packages/core/src/publishing-workspace.js';

const unix = { skip: process.platform === 'win32' };
const publish = await import(new URL('../../../scripts/workbench-publish.mjs', import.meta.url).href);
async function fixture() {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'wb-lifecycle-'));
  await fs.chmod(dir, 0o700);
  return { dir, socketPath: path.join(dir, 'cli.sock') };
}
function start(socketPath: string) { return startPublishingCli({ socketPath, session: () => undefined }); }
async function absent(file: string) { await assert.rejects(fs.lstat(file), { code: 'ENOENT' }); }
async function stale(socketPath: string) {
  const temporary = path.join(path.dirname(socketPath), 'crashed.sock');
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(temporary, resolve));
  await fs.chmod(temporary, 0o600); await fs.rename(temporary, socketPath);
  await new Promise<void>(resolve => server.close(() => resolve()));
}
async function reachable(socketPath: string) {
  const value = await publish.sendPublishingRequest(socketPath, { command: 'context' });
  assert.equal(value.backend, 'workbench'); assert.equal(value.ok, false);
  assert.match(value.error, /尚未就绪/);
}

test('首次启动、正常退出和连续重开都可连接，重复关闭幂等', unix, async () => {
  const f = await fixture();
  for (let i = 0; i < 3; i++) {
    const bridge = await start(f.socketPath); await reachable(f.socketPath);
    assert.equal((await fs.lstat(f.socketPath)).mode & 0o777, 0o600);
    const one = bridge.close(), two = bridge.close(); assert.equal(one, two); await one;
    await absent(f.socketPath); await absent(`${f.socketPath}.startup`);
    assert.deepEqual(await fs.readdir(f.dir), []);
  }
});

test('属于本用户的失效socket恢复后，制作与发布都通过同一连接', unix, async () => {
  const f = await fixture(); await stale(f.socketPath);
  const bridge = await start(f.socketPath);
  try {
    await reachable(f.socketPath);
    const value = await publish.sendPublishingRequest(f.socketPath, { command: 'notes:context' });
    assert.equal(value.backend, 'workbench'); assert.equal(value.ok, false); assert.match(value.error, /尚未就绪/);
  } finally { await bridge.close(); }
});

test('活跃socket不替换，探测不发送业务命令', unix, async () => {
  const f = await fixture(), received: Buffer[] = [];
  const server = net.createServer(socket => { socket.on('data', x => received.push(x)); socket.end(); });
  await new Promise<void>(resolve => server.listen(f.socketPath, resolve)); await fs.chmod(f.socketPath, 0o600);
  const before = await fs.lstat(f.socketPath);
  try {
    await assert.rejects(start(f.socketPath), /占用/);
    assert.equal((await fs.lstat(f.socketPath)).ino, before.ino); assert.equal(received.length, 0);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('普通文件、符号链接和开放权限端点均拒绝且原件保留', unix, async () => {
  for (const kind of ['file', 'symlink', 'public-socket']) {
    const f = await fixture();
    if (kind === 'file') await fs.writeFile(f.socketPath, 'original', { mode: 0o600 });
    else if (kind === 'symlink') { await fs.writeFile(path.join(f.dir, 'target'), 'original'); await fs.symlink(path.join(f.dir, 'target'), f.socketPath); }
    else { await stale(f.socketPath); await fs.chmod(f.socketPath, 0o666); }
    const before = await fs.lstat(f.socketPath);
    await assert.rejects(start(f.socketPath), /类型或权限/);
    assert.equal((await fs.lstat(f.socketPath)).ino, before.ino); await absent(`${f.socketPath}.startup`);
  }
});

test('目录权限或符号链接不合规时停止，不创建入口', unix, async () => {
  const f = await fixture(); await fs.chmod(f.dir, 0o755);
  await assert.rejects(start(f.socketPath), /目录权限/); await absent(f.socketPath);
  await fs.chmod(f.dir, 0o700);
  const alias = `${f.dir}-alias`; await fs.symlink(f.dir, alias);
  await assert.rejects(start(path.join(alias, 'cli.sock')), /目录权限/); await absent(f.socketPath);
});

test('探测期间端点被替换时保留替换文件', unix, async t => {
  const f = await fixture(); await stale(f.socketPath);
  const original = net.createConnection;
  t.mock.method(net, 'createConnection', (...args: any[]) => {
    const socket = (original as any)(...args) as net.Socket;
    socket.prependOnceListener('error', () => {
      renameSync(f.socketPath, path.join(f.dir, 'old.sock'));
      writeFileSync(f.socketPath, 'replacement', { mode: 0o600 });
    });
    return socket;
  });
  await assert.rejects(start(f.socketPath), /连接.*变化|类型或权限/);
  assert.equal(await fs.readFile(f.socketPath, 'utf8'), 'replacement');
});

test('旧实例退出不删除后来替换的活跃实例', unix, async () => {
  const f = await fixture(), old = await start(f.socketPath);
  await fs.rename(f.socketPath, path.join(f.dir, 'old-public.sock'));
  const replacement = await start(f.socketPath);
  try { await old.close(); await reachable(f.socketPath); }
  finally { await replacement.close(); }
});

test('启动失败后进程内状态释放，不留下需要回收的PID锁', unix, async () => {
  const f = await fixture(); await fs.chmod(f.dir, 0o755);
  await assert.rejects(start(f.socketPath), /目录权限/); await fs.chmod(f.dir, 0o700);
  const bridge = await start(f.socketPath); await reachable(f.socketPath); await bridge.close();
  assert.deepEqual(await fs.readdir(f.dir), []);
});

test('同一进程并发初始化只保留一个可用入口', unix, async () => {
  const f = await fixture(); await stale(f.socketPath);
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => start(f.socketPath)));
  const winners = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof start>>> => r.status === 'fulfilled');
  assert.equal(winners.length, 1);
  try { await reachable(f.socketPath); } finally { await winners[0]!.value.close(); }
});

test('隔离候选的用户目录和连接一一对应，不争用其他候选或正式端点', unix, async () => {
  const formal = await publishingCliPath('production'), ordinary = await publishingCliPath('candidate');
  const one = await publishingCliPath('candidate', '/isolated/one'), two = await publishingCliPath('candidate', '/isolated/two');
  assert.equal(new Set([formal, ordinary, one, two]).size, 4);
  assert.equal(one, await publishingCliPath('candidate', '/isolated/one'));
  await assert.rejects(publishingCliPath('production', '/isolated/one'), /候选/);
});

test('长系统临时路径仍可启动，不超过原cli.sock的路径长度', unix, async () => {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'workbench-notes-test-'));
  const socketPath = path.join(dir, 'cli.sock'); const bridge = await start(socketPath);
  try { await reachable(socketPath); } finally { await bridge.close(); }
});

test('审批选项仅用于confirm且仍需显式--confirm，参数重复拒绝', async () => {
  for (const command of ['context', 'status', 'accounts', 'workspace', 'save-workspace', 'records', 'job', 'register-source', 'upload-start', 'upload-file', 'upload-complete', 'scan', 'validate', 'preview']) {
    await assert.rejects(publish.runPublishingCli([command, '--approve-topics', 'fingerprint']), /不适用/);
  }
  await assert.rejects(publish.runPublishingCli(['confirm', '--preview-id', 'preview', '--approve-topics', 'fingerprint']), /显式添加 --confirm/);
  await assert.rejects(publish.runPublishingCli(['confirm', '--confirm', '--approve-topics', 'one', '--approve-topics', 'two']), /命令选项无效/);
  const f = await fixture(); const inputPath = path.join(f.dir, 'input.json');
  await fs.writeFile(inputPath, JSON.stringify({ approvalFingerprint: 'from-input' }));
  await assert.rejects(publish.runPublishingCli(['confirm', '--confirm', '--input', inputPath, '--approve-topics', 'from-flag']), /不适用或重复/);
});

test('CLI经真实桌面socket和HTTP路由透传预览审批及确认指纹', unix, async () => {
  const f = await fixture(); const calls: unknown[][] = [];
  const fingerprint = 'a'.repeat(64);
  const records = [{ productCard: { skuId: 'fixture-sku' } }];
  const preview = { previewId: 'preview-id', records: [{ productCard: { skuId: 'fixture-sku', name: '模拟商品' } }], approvals: [{ rule: 'topic_spacing_approval', accounts: ['甲', '乙'] }], approvalFingerprint: fingerprint };
  const service = {
    async previewImport(...args: unknown[]) { calls.push(args); return preview; },
    async confirmImport(...args: unknown[]) { calls.push(args); return { jobId: 'unique-job' }; },
  } as unknown as ZhifaIntegrationService;
  let router: ReturnType<typeof createZhifaIntegrationRouter>;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const response = await router.fetch(new Request(`http://127.0.0.1:${port}${req.url!.replace(/^\/api/, '')}`, { method: req.method, headers: req.headers as Record<string, string>, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }));
    res.writeHead(response.status, Object.fromEntries(response.headers)); res.end(await response.text());
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  router = createZhifaIntegrationRouter(service, { port, sessionToken: 'fixture-session' });
  const bridge = await startPublishingCli({ socketPath: f.socketPath, session: () => ({ origin: `http://127.0.0.1:${port}`, token: 'fixture-session' }) });
  try {
    const inputPath = path.join(f.dir, 'preview.json'); await fs.writeFile(inputPath, JSON.stringify({ records }));
    const result = await publish.runPublishingCli(['preview', '--project', 'project-id', '--input', inputPath], { socketPath: f.socketPath });
    assert.deepEqual(result.result, preview);
    const denied = await publish.sendPublishingRequest(f.socketPath, { command: 'confirm', projectId: 'project-id', input: { previewId: preview.previewId, approvalFingerprint: fingerprint } });
    assert.equal(denied.ok, false); assert.match(denied.error, /--confirm/); assert.equal(calls.length, 1);
    const confirmed = await publish.runPublishingCli(['confirm', '--project', 'project-id', '--preview-id', preview.previewId, '--confirm', '--approve-topics', fingerprint], { socketPath: f.socketPath });
    assert.deepEqual(confirmed.result, { jobId: 'unique-job' });
    assert.deepEqual(calls, [['project-id', records], ['project-id', preview.previewId, fingerprint]]);
    const invalid = await publish.sendPublishingRequest(f.socketPath, { command: 'preview', projectId: 'project-id', input: { records: [], approvalFingerprint: fingerprint } });
    assert.equal(invalid.ok, false); assert.match(invalid.error, /未支持的参数/); assert.equal(calls.length, 2);
  } finally { await bridge.close(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('商品卡从已连接的小红书账号读取，经受控桌面入口预览且不发出写请求', unix, async () => {
  const f = await fixture();
  let entitled = true, duplicate = false;
  const calls: string[] = [];
  const product = { yixiaoerId: 'product-1', yixiaoerName: '课件商品', raw: { providerPrivateField: 'fixture-only' } };
  const service = new ZhifaIntegrationService({
    dataRoot: f.dir,
    getProjectRoot: async id => { assert.equal(id, 'publish-project'); return f.dir; },
    getRuntimeConfig: async () => { throw new Error('商品预览不会初始化发布运行时'); },
    yixiaoerProducts: new YixiaoerPublishingAdapter({
      credentials: async () => ({ apiKey: 'fixture-key', teamId: 'team-a', clientId: '' }),
      fetch: async (input, init) => {
        const url = new URL(String(input));
        assert.equal(init?.method, 'GET');
        assert.equal(init?.body, undefined);
        calls.push(url.pathname);
        let data: unknown;
        if (url.pathname === '/api/teams') data = { data: [{ id: 'team-a' }] };
        else if (url.pathname === '/api/v2/platform/accounts') {
          const account = { id: 'yx-account', platformName: '小红书', platformAccountName: '测试老师', status: 1 };
          const accounts = duplicate ? [account, { ...account, id: 'other-yx-account' }] : [account];
          data = { data: accounts, totalSize: accounts.length };
        } else if (url.pathname === '/api/platform-accounts/yx-account/entitlements') data = { shopping_cart: entitled };
        else if (url.pathname === '/api/platform-accounts/yx-account/goods') {
          assert.equal(url.searchParams.get('keyWord'), '课件');
          assert.equal(url.searchParams.get('nextPage'), 'provider-cursor');
          data = { list: [product], nextPage: 'next-cursor' };
        } else throw new Error('意外的上游请求');
        return Response.json({ statusCode: 0, data });
      },
    }),
  });
  let router: ReturnType<typeof createZhifaIntegrationRouter>;
  const localMethods: string[] = [];
  const server = http.createServer(async (req, res) => {
    localMethods.push(req.method!);
    const response = await router.request(`http://127.0.0.1:${port}${req.url!.replace(/^\/api/, '')}`, { method: req.method, headers: req.headers as Record<string, string> });
    res.writeHead(response.status, Object.fromEntries(response.headers)); res.end(await response.text());
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  router = createZhifaIntegrationRouter(service, { port, sessionToken: 'fixture-session' });
  const bridge = await startPublishingCli({ socketPath: f.socketPath, session: () => ({ origin: `http://127.0.0.1:${port}`, token: 'fixture-session' }) });
  const query = { accountName: '测试老师', keyword: '课件', cursor: 'provider-cursor' };
  const send = (input: Record<string, unknown>) => publish.sendPublishingRequest(f.socketPath, { command: 'product-cards', projectId: 'publish-project', input });
  try {
    const unauthorized = await router.request(`http://127.0.0.1:${port}/zhifa/yixiaoer/product-cards`,
      { headers: { host: `127.0.0.1:${port}` } });
    assert.equal(unauthorized.status, 401);
    assert.equal(calls.length, 0);
    const inputPath = path.join(f.dir, 'product-cards.json');
    await fs.writeFile(inputPath, JSON.stringify(query));
    const result = await publish.runPublishingCli(['product-cards', '--project', 'publish-project', '--input', inputPath], { socketPath: f.socketPath });
    assert.deepEqual(result.result, { account: { id: 'yx-account', name: '测试老师' }, canAttach: true, goods: [{ id: 'product-1', name: '课件商品' }], nextPage: 'next-cursor' });
    const preview = await send({ ...query, productId: 'product-1' });
    assert.equal(preview.ok, true);
    assert.deepEqual(preview.value.preview.accountForms, [{
      platformAccountId: 'yx-account', contentPublishForm: { shopping_cart: [{ id: 'product-1', name: '课件商品' }] },
    }]);
    assert.doesNotMatch(JSON.stringify(preview), /providerPrivateField|fixture-key|previewId|jobId/);
    assert.match((await send({ ...query, productId: 'other-store-product' })).error, /不在该账号/);
    entitled = false;
    assert.match((await send({ ...query, productId: 'product-1' })).error, /未开通/);
    duplicate = true;
    const previousGoodsQueries = calls.filter(call => call.endsWith('/goods')).length;
    assert.match((await send(query)).error, /唯一匹配/);
    assert.equal(calls.filter(call => call.endsWith('/goods')).length, previousGoodsQueries);
    assert.ok(localMethods.every(method => method === 'GET'));
  } finally { await bridge.close(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

const publicationDigest = 'b'.repeat(64);
function publicationTask(id = 'original-task', status = 'failed') {
  const scheduledAt = new Date(Date.now() + 86_400_000).toISOString();
  return { id, status, digest: publicationDigest, scheduledAt, task: { title: '原任务标题', content: '原任务正文', images: ['original-image.png'] }, record: { status: 'preparing', digest: publicationDigest } as Record<string, unknown> | undefined, approvedDigest: createHash('sha256').update(JSON.stringify({ digest: publicationDigest, scheduledAt })).digest('hex') };
}
async function publicationFixture(tasks = [publicationTask()]) {
  const f = await fixture();
  const state = { projectId: 'publishing-workspace', revision: 7, tasks, schedulerRunning: false };
  const calls: { method: string; route: string; body: any }[] = [];
  const actions: unknown[][] = [];
  const service = {
    async view(project: string) { assert.equal(project, state.projectId); return state; },
    async retryPreparation(...args: unknown[]) { actions.push(['retry', ...args]); return state; },
    async approve(...args: unknown[]) {
      actions.push(['approve', ...args]);
      const task = state.tasks.find(item => item.id === args[2]);
      assert.ok(task); task.status = 'queued';
      task.approvedDigest = createHash('sha256').update(JSON.stringify({ digest: task.digest, scheduledAt: task.scheduledAt })).digest('hex');
      state.revision++; return state;
    },
  } as unknown as PublishingWorkspaceService;
  let router: ReturnType<typeof createPublishingWorkspaceRouter>;
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers['x-tuyan-session'], 'fixture-session');
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const bytes = Buffer.concat(chunks);
    const body = bytes.length ? JSON.parse(bytes.toString()) : undefined;
    calls.push({ method: req.method!, route: req.url!, body });
    if (req.url === '/api/bootstrap') {
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ businessWorkspaces: { publishing: { id: state.projectId, name: '发布管理' } } })); return;
    }
    if (req.url === `/api/publishing/projects/${state.projectId}/scheduler/start-controlled`) {
      actions.push(['start-controlled', body]); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ...state, schedulerRunning: true })); return;
    }
    const response = await router.fetch(new Request(`http://127.0.0.1:${port}${req.url!.replace(/^\/api/, '')}`, { method: req.method, headers: req.headers as Record<string, string>, ...(bytes.length ? { body: bytes } : {}) }));
    res.writeHead(response.status, Object.fromEntries(response.headers)); res.end(await response.text());
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  router = createPublishingWorkspaceRouter(service, { port, sessionToken: 'fixture-session' });
  const bridge = await startPublishingCli({ socketPath: f.socketPath, session: () => ({ origin: `http://127.0.0.1:${port}`, token: 'fixture-session' }) });
  return { ...f, state, calls, actions,
    send(command: string, input: Record<string, unknown> = {}, confirmed = true, projectId?: string) { return publish.sendPublishingRequest(f.socketPath, { command, input, confirmed, ...(projectId ? { projectId } : {}) }); },
    async close() { await bridge.close(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}

test('原任务写命令在CLI和socket两层要求确认，缺失时零HTTP请求', unix, async () => {
  const f = await publicationFixture();
  try {
    for (const command of ['retry-preparation', 'approve-publication', 'start-publication']) {
      await assert.rejects(publish.runPublishingCli([command, '--input', '/missing-input.json'], { socketPath: f.socketPath }), /显式添加 --confirm/);
      const result = await f.send(command, {}, false);
      assert.equal(result.ok, false); assert.match(result.error, /--confirm/);
    }
    assert.equal(f.calls.length, 0);
    await assert.rejects(publish.runPublishingCli(['publication-status', '--confirm'], { socketPath: f.socketPath }), /只用于/);
    await assert.rejects(publish.runPublishingCli(['start-publication', '--confirm', '--approve-topics', 'fingerprint'], { socketPath: f.socketPath }), /不适用/);
    assert.equal(f.calls.length, 0);
  } finally { await f.close(); }
});

test('原任务查询固定发布管理工作区，并拒绝显式跨工作区和不支持的直接发送命令', unix, async () => {
  const f = await publicationFixture();
  try {
    const result = await publish.runPublishingCli(['publication-status'], { socketPath: f.socketPath });
    assert.equal(result.result.projectId, f.state.projectId);
    assert.equal(JSON.stringify(result).includes('fixture-session'), false);
    const denied = await f.send('publication-status', {}, true, 'other-project');
    assert.equal(denied.ok, false); assert.match(denied.error, /仅限发布管理/);
    assert.equal(f.calls.filter(call => call.route.includes('other-project')).length, 0);
    for (const command of ['run', 'cancel', 'recover']) await assert.rejects(publish.runPublishingCli([command]), /不支持/);
    assert.equal(f.actions.length, 0);
  } finally { await f.close(); }
});

test('原任务重准备和批准沿用原编号、版本与摘要，经真实发布路由且不传入额外业务字段', unix, async () => {
  const f = await publicationFixture();
  try {
    const input = { revision: 7, taskId: 'original-task', digest: publicationDigest };
    const inputPath = path.join(f.dir, 'original.json'); await fs.writeFile(inputPath, JSON.stringify(input));
    await publish.runPublishingCli(['retry-preparation', '--input', inputPath, '--confirm'], { socketPath: f.socketPath });
    f.state.tasks[0]!.status = 'prepared';
    await publish.runPublishingCli(['approve-publication', '--input', inputPath, '--confirm'], { socketPath: f.socketPath });
    assert.deepEqual(f.actions, [ ['retry', f.state.projectId, 7, 'original-task', publicationDigest, undefined], ['approve', f.state.projectId, 7, 'original-task', publicationDigest] ]);
    assert.deepEqual(f.calls.filter(call => call.method === 'POST').map(call => call.body), [ { revision: 7, digest: publicationDigest }, { revision: 7, digest: publicationDigest } ]);
  } finally { await f.close(); }
});

test('原任务的归属、版本和摘要不符时拒绝写入，未知或已提交任务不能重新准备', unix, async () => {
  const f = await publicationFixture();
  const valid = { revision: 7, taskId: 'original-task', digest: publicationDigest };
  try {
    for (const [patch, pattern] of [[{ taskId: 'foreign-task' }, /不属于/], [{ revision: 6 }, /已变化/], [{ digest: 'c'.repeat(64) }, /摘要已变化/], [{ digest: 'invalid' }, /摘要无效/], [{ revision: -1 }, /发布版本/], [{ target: 'a'.repeat(32) }, /未支持的参数/]] as const) {
      const result = await f.send('retry-preparation', { ...valid, ...patch });
      assert.equal(result.ok, false); assert.match(result.error, pattern);
    }
    for (const status of ['unknown', 'submitting', 'published', 'queued']) {
      f.state.tasks[0]!.status = status;
      const result = await f.send('retry-preparation', valid);
      assert.equal(result.ok, false); assert.match(result.error, /仅尚未提交/);
    }
    f.state.tasks[0]!.status = 'failed';
    Object.assign(f.state.tasks[0]!.record!, { submissionReceipt: { postId: 'existing' } });
    const submitted = await f.send('retry-preparation', valid);
    assert.equal(submitted.ok, false); assert.match(submitted.error, /仅尚未提交/);
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 0);
  } finally { await f.close(); }
});

test('启动原排期只调用受控端点并携带版本与明确原任务清单', unix, async () => {
  const f = await publicationFixture([publicationTask('original-one', 'queued'), publicationTask('original-two', 'queued'), publicationTask('unrelated-draft', 'draft')]);
  try {
    const input = { revision: 7, taskIds: ['original-two', 'original-one'] };
    const inputPath = path.join(f.dir, 'start.json'); await fs.writeFile(inputPath, JSON.stringify(input));
    const result = await publish.runPublishingCli(['start-publication', '--input', inputPath, '--confirm'], { socketPath: f.socketPath });
    assert.equal(result.result.schedulerRunning, true);
    assert.deepEqual(f.actions, [['start-controlled', input]]);
    assert.equal(f.calls.some(call => call.route.endsWith('/scheduler/start')), false);
  } finally { await f.close(); }
});

test('启动时其他队列、重复编号、旧版本、变更授权和已过排期均零写入', unix, async () => {
  const one = publicationTask('original-one', 'queued'), other = publicationTask('other-queued', 'queued');
  const f = await publicationFixture([one, other]);
  try {
    for (const input of [{ revision: 7, taskIds: ['original-one'] }, { revision: 7, taskIds: ['original-one', 'original-one'] }, { revision: 6, taskIds: ['original-one', 'other-queued'] }, { revision: 7, taskIds: [] }, { revision: 7, taskIds: ['foreign-task', 'other-queued'] }]) {
      const result = await f.send('start-publication', input);
      assert.equal(result.ok, false);
    }
    const all = { revision: 7, taskIds: ['original-one', 'other-queued'] };
    one.approvedDigest = 'changed';
    let result = await f.send('start-publication', all); assert.equal(result.ok, false); assert.match(result.error, /授权/);
    one.scheduledAt = new Date(Date.now() - 60_000).toISOString();
    one.approvedDigest = createHash('sha256').update(JSON.stringify({ digest: one.digest, scheduledAt: one.scheduledAt })).digest('hex');
    result = await f.send('start-publication', all); assert.equal(result.ok, false); assert.match(result.error, /未来排期/);
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 0);
  } finally { await f.close(); }
});

test('多篇原任务无需浏览器预览即可批准排期，旧队列和素材保持原样且不提前准备上传', unix, async () => {
  const queued = publicationTask('existing-queued', 'queued');
  const draft = publicationTask('new-draft', 'draft'); draft.record = undefined;
  const failed = publicationTask('preparation-failed', 'failed');
  const prepared = publicationTask('old-prepared', 'prepared');
  const tasks = [queued, draft, failed, prepared];
  const original = structuredClone(tasks);
  const f = await publicationFixture(tasks);
  try {
    for (const task of [draft, failed, prepared]) {
      const result = await f.send('approve-publication', { revision: f.state.revision, taskId: task.id, digest: task.digest });
      assert.equal(result.ok, true); assert.equal(task.status, 'queued');
    }
    assert.deepEqual(queued, original[0]);
    for (let index = 0; index < tasks.length; index++) {
      const before = original[index]!, after = tasks[index]!;
      assert.equal(after.id, before.id); assert.equal(after.digest, before.digest);
      assert.equal(after.scheduledAt, before.scheduledAt); assert.deepEqual(after.record, before.record); assert.deepEqual(after.task, before.task);
    }
    const result = await f.send('start-publication', { revision: f.state.revision, taskIds: tasks.map(task => task.id) });
    assert.equal(result.ok, true); assert.equal(result.value.schedulerRunning, true);
    assert.ok(result.value.tasks.every((task: { status: string }) => task.status === 'queued'));
    assert.deepEqual(f.actions.map(action => action[0]), ['approve', 'approve', 'approve', 'start-controlled']);
    assert.deepEqual(f.calls.filter(call => call.method === 'POST').map(call => call.route), [
      `/api/publishing/projects/${f.state.projectId}/tasks/new-draft/approve`,
      `/api/publishing/projects/${f.state.projectId}/tasks/preparation-failed/approve`,
      `/api/publishing/projects/${f.state.projectId}/tasks/old-prepared/approve`,
      `/api/publishing/projects/${f.state.projectId}/scheduler/start-controlled`,
    ]);
  } finally { await f.close(); }
});

test('确认排期拒绝未知状态、提交痕迹、原记录摘要变化和过期时间，均不发写请求', unix, async () => {
  const task = publicationTask();
  const f = await publicationFixture([task]);
  const input = { revision: 7, taskId: task.id, digest: task.digest };
  try {
    for (const status of ['unknown', 'submitting', 'published', 'cancelled', 'queued']) {
      task.status = status;
      const result = await f.send('approve-publication', input);
      assert.equal(result.ok, false); assert.match(result.error, /任务已提交、已批准或结果未明/);
    }
    task.status = 'failed';
    for (const record of [
      { status: 'unknown' }, { status: 'submitting' }, { status: 'published' },
      { submissionReceipt: { postId: 'existing' } }, { manualPublication: { postId: 'manual' } },
      { submissionLog: [{ stage: 'pointer-intent' }] }, { submissionLog: {} },
      { evidence: { status: 'unknown' } }, { submissionFailure: { noPointerInput: true } },
    ]) {
      task.record = { status: 'preparing', digest: task.digest, ...record };
      const result = await f.send('approve-publication', input);
      assert.equal(result.ok, false); assert.match(result.error, /任务已提交、已批准或结果未明/);
    }
    task.record = { status: 'preparing', digest: 'c'.repeat(64) };
    let result = await f.send('approve-publication', input);
    assert.equal(result.ok, false); assert.match(result.error, /记录摘要已变化/);
    task.record = undefined; task.scheduledAt = new Date(Date.now() - 60_000).toISOString();
    result = await f.send('approve-publication', input);
    assert.equal(result.ok, false); assert.match(result.error, /未来时间/);
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 0);
  } finally { await f.close(); }
});

test('启动保留内容与时间的批准冻结，变更任一项或出现提交痕迹均拒绝', unix, async () => {
  const task = publicationTask('original-task', 'queued'), baseline = structuredClone(task);
  const f = await publicationFixture([task]);
  const input = { revision: 7, taskIds: [task.id] };
  try {
    task.digest = 'c'.repeat(64); task.record = undefined;
    let result = await f.send('start-publication', input);
    assert.equal(result.ok, false); assert.match(result.error, /授权/);
    Object.assign(task, structuredClone(baseline));
    task.scheduledAt = new Date(Date.parse(task.scheduledAt) + 60_000).toISOString();
    result = await f.send('start-publication', input);
    assert.equal(result.ok, false); assert.match(result.error, /授权/);
    for (const record of [{ status: 'unknown' }, { submissionReceipt: { postId: 'existing' } }, { submissionLog: [{ stage: 'pointer-intent' }] }, { manualPublication: { postId: 'manual' } }]) {
      Object.assign(task, structuredClone(baseline));
      task.record = { ...baseline.record, ...record };
      result = await f.send('start-publication', input);
      assert.equal(result.ok, false); assert.match(result.error, /已提交或结果未明/);
    }
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 0);
  } finally { await f.close(); }
});

test('CLI帮助区分确认排期、到点执行与最终发布回执', async () => {
  const { help } = await publish.runPublishingCli(['--help']);
  assert.match(help, /批准排期无需提前打开浏览器或上传素材/);
  assert.match(help, /到点才串行打开对应环境/);
  assert.match(help, /发布结果以原任务回执为准/);
});
