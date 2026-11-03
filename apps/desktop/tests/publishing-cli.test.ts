import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { renameSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { publishingCliPath, startPublishingCli } from '../src/publishing-cli.js';
import { createZhifaIntegrationRouter } from '../../../server/src/routes/zhifa-integration.js';
import type { ZhifaIntegrationService } from '../../../packages/core/src/zhifa-integration.js';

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
  const preview = { previewId: 'preview-id', approvals: [{ rule: 'topic_spacing_approval', accounts: ['甲', '乙'] }], approvalFingerprint: fingerprint };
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
    const inputPath = path.join(f.dir, 'preview.json'); await fs.writeFile(inputPath, JSON.stringify({ records: [] }));
    const result = await publish.runPublishingCli(['preview', '--project', 'project-id', '--input', inputPath], { socketPath: f.socketPath });
    assert.deepEqual(result.result, preview);
    const denied = await publish.sendPublishingRequest(f.socketPath, { command: 'confirm', projectId: 'project-id', input: { previewId: preview.previewId, approvalFingerprint: fingerprint } });
    assert.equal(denied.ok, false); assert.match(denied.error, /--confirm/); assert.equal(calls.length, 1);
    const confirmed = await publish.runPublishingCli(['confirm', '--project', 'project-id', '--preview-id', preview.previewId, '--confirm', '--approve-topics', fingerprint], { socketPath: f.socketPath });
    assert.deepEqual(confirmed.result, { jobId: 'unique-job' });
    assert.deepEqual(calls, [['project-id', []], ['project-id', preview.previewId, fingerprint]]);
    const invalid = await publish.sendPublishingRequest(f.socketPath, { command: 'preview', projectId: 'project-id', input: { records: [], approvalFingerprint: fingerprint } });
    assert.equal(invalid.ok, false); assert.match(invalid.error, /未支持的参数/); assert.equal(calls.length, 2);
  } finally { await bridge.close(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
