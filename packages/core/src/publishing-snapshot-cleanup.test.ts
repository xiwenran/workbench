import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, symlink, link, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { BrowserPublishingService, type PublishingAdapter, type PublishingTask, type PublishingRecord } from './browser-publishing.js';
import { PublishingLedger } from './publishing-ledger.js';
import { executePublishingSnapshotCleanup, previewPublishingSnapshotCleanup } from './publishing-snapshot-cleanup.js';

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'snapshot-cleanup-test-')));
  const snapshot = await mkdtemp(path.join(root, 'publishing-upload-')), snapshotFile = path.join(snapshot, '1.png');
  const source = path.join(root, 'original.png'), bytes = Buffer.from('89504e470d0a1a0a', 'hex');
  await writeFile(source, bytes); await writeFile(snapshotFile, bytes, { mode: 0o400 });
  await writeFile(path.join(snapshot, 'manifest.json'), JSON.stringify({ taskId: 'fixture', files: ['1.png'], purpose: 'validated-upload-source' }), { mode: 0o400 });
  await chmod(snapshot, 0o500);
  const task: PublishingTask = { schemaVersion: 1, taskId: 'fixture', platform: 'xiaohongshu', channel: 'bitbrowser', profileId: 'test-profile', accountId: 'test-account', title: '副本清理测试', content: '副本清理正文', images: [source], review: { rightsConfirmed: true, factsConfirmed: true, platformRulesConfirmed: true, aiGenerated: false, commercial: false } };
  const adapter: PublishingAdapter = {
    prepare: async () => ({ accountId: task.accountId, title: task.title, content: task.content, imageCount: 1, targetId: 'test-tab', imageKeys: [createHash('sha256').update(bytes).digest('hex')], uploadSnapshot: { directory: snapshot, files: [snapshotFile] } }),
    inspect: async (_t, preview) => preview, submit: async () => { throw Error('must not submit'); }, verify: async () => ({ status: 'unknown', reason: 'test' }),
    observeManualPublication: async (_t, postId) => ({ status: 'available', postId, accountId: task.accountId, title: task.title, content: task.content, imageCount: 1, url: `https://www.xiaohongshu.com/explore/${postId}` })
  };
  const ledger = new PublishingLedger(path.join(root, 'ledger')); let trashCalls = 0;
  const options = { temporaryRoot: root, trash: async (directory: string) => {
    trashCalls++; assert.equal((await lstat(directory)).mode & 0o777, 0o500);
    assert.equal((await ledger.status('xiaohongshu', task.accountId)).locked, true);
    await rename(directory, path.join(root, 'fake-recycle-bin-' + trashCalls));
  } };
  const service = new BrowserPublishingService(path.join(root, 'state'), adapter, ledger, options);
  const prepared = await service.prepare(task);
  await ledger.withAccount('xiaohongshu', task.accountId, () => ledger.pause('xiaohongshu', task.accountId, 'fixture existing pause'));
  await service.registerManualPublication('fixture', prepared.digest, { reference: 'a'.repeat(24), confirmed: true });
  return { root, snapshot, snapshotFile, source, bytes, task, adapter, ledger, options, service, trashCalls: () => trashCalls };
}
test('已终结副本预览绑定文件；受控移动整父目录，原素材与发布记录及暂停不变', async () => {
  const f = await fixture(), plan = await f.service.previewSnapshotCleanup('fixture');
  assert.equal(plan.destination, 'trash'); assert.equal(plan.files.length, 2);
  assert.equal(plan.totalBytes, plan.files.reduce((n, file) => n + file.bytes, 0));
  const pause = (await f.ledger.status('xiaohongshu', f.task.accountId)).stop;
  const receipt = await f.service.cleanupSnapshot('fixture', plan.digest);
  assert.equal(receipt.status, 'trashed'); assert.equal(f.trashCalls(), 1);
  assert.equal(receipt.bytes, plan.totalBytes); assert.equal(receipt.originalDirectory, f.snapshot);
  assert.deepEqual(await readFile(f.source), f.bytes);
  assert.equal((await f.service.read('fixture')).status, 'published');
  assert.deepEqual((await f.ledger.status('xiaohongshu', f.task.accountId)).stop, pause);
  await assert.rejects(f.service.cleanupSnapshot('fixture', plan.digest), /从未执行/);
  await assert.rejects(f.service.previewSnapshotCleanup('fixture'), /从未执行/);
  assert.equal(f.trashCalls(), 1);
});
test('预览后内容、inode或manifest变化均不进入回收站', async () => {
  for (const mode of ['content', 'inode', 'manifest'] as const) {
    const f = await fixture(), record = await f.service.read('fixture'), plan = await f.service.previewSnapshotCleanup('fixture');
    if (mode === 'content') { await chmod(f.snapshotFile, 0o600); await writeFile(f.snapshotFile, 'changed'); }
    else if (mode === 'manifest') { const manifest = path.join(f.snapshot, 'manifest.json'); await chmod(manifest, 0o600); await writeFile(manifest, JSON.stringify({ taskId: 'another-task', files: ['1.png'], purpose: 'validated-upload-source' })); }
    else {
      const prior = path.join(f.root, 'prior-snapshot'); await rename(f.snapshot, prior); await mkdir(f.snapshot);
      await copyFile(path.join(prior, '1.png'), f.snapshotFile); await copyFile(path.join(prior, 'manifest.json'), path.join(f.snapshot, 'manifest.json'));
    }
    const result = await executePublishingSnapshotCleanup(record, plan.digest, f.options);
    assert.equal(result.status, 'unknown'); assert.equal(result.code, 'plan-changed'); assert.equal(f.trashCalls(), 0);
    assert.deepEqual(await readFile(f.source), f.bytes);
  }
});
test('额外文件、软链、硬链与原素材身份混入均拒绝预览', async () => {
  for (const mode of ['extra', 'symlink-file', 'symlink-directory', 'hardlink', 'source-in-snapshot'] as const) {
    const f = await fixture(), record = await f.service.read('fixture');
    await chmod(f.snapshot, 0o700);
    if (mode === 'extra') await writeFile(path.join(f.snapshot, 'unowned.txt'), 'keep');
    else if (mode === 'symlink-directory') {
      const alias = path.join(f.root, 'publishing-upload-linked'); await symlink(f.snapshot, alias);
      record.preview!.uploadSnapshot = { directory: alias, files: [path.join(alias, '1.png')] };
    } else if (mode === 'source-in-snapshot') record.task.images = [f.snapshotFile];
    else {
      await rename(f.snapshotFile, path.join(f.root, 'retained-original-snapshot.png'));
      if (mode === 'symlink-file') await symlink(f.source, f.snapshotFile);
      else await link(f.source, f.snapshotFile);
    }
    await assert.rejects(previewPublishingSnapshotCleanup(record, f.options)); assert.equal(f.trashCalls(), 0);
    assert.deepEqual(await readFile(f.source), f.bytes);
  }
});
test('仅published且有精确manifest的canonical临时根直系副本可预览', async () => {
  const f = await fixture(), record = await f.service.read('fixture');
  for (const status of ['prepared', 'submitting', 'unknown', 'failed'] as const) await assert.rejects(previewPublishingSnapshotCleanup({ ...record, status }, f.options));
  await assert.rejects(previewPublishingSnapshotCleanup({ ...record, preview: undefined }, f.options));
  await assert.rejects(previewPublishingSnapshotCleanup(record, { ...f.options, temporaryRoot: path.dirname(f.root) }));
  const manifest = path.join(f.snapshot, 'manifest.json'); await chmod(manifest, 0o600);
  await writeFile(manifest, JSON.stringify({ taskId: 'fixture', files: ['1.png'], purpose: 'validated-upload-source', extra: true }));
  await assert.rejects(previewPublishingSnapshotCleanup(record, f.options));
  assert.equal(f.trashCalls(), 0);
});
test('回收站失败保留私有隔离目录并记录unknown，二次执行拒绝且异常正文不留痕', async () => {
  const f = await fixture(); let calls = 0;
  const service = new BrowserPublishingService(path.join(f.root, 'state'), f.adapter, f.ledger, { temporaryRoot: f.root, trash: async () => { calls++; throw Error('fixture private detail'); } });
  const plan = await service.previewSnapshotCleanup('fixture'), result = await service.cleanupSnapshot('fixture', plan.digest);
  assert.equal(result.status, 'unknown'); assert.equal(result.code, 'trash-failed'); assert.ok(result.quarantineDirectory);
  assert.equal((await lstat(result.quarantineDirectory)).mode & 0o777, 0o500);
  assert.deepEqual(await readFile(f.source), f.bytes);
  assert.doesNotMatch(JSON.stringify(result), /fixture private detail/);
  assert.deepEqual((await service.read('fixture')).snapshotCleanup, result);
  await assert.rejects(service.cleanupSnapshot('fixture', plan.digest), /从未执行/); assert.equal(calls, 1);
});
test('未确认移动的回调与不支持平台均不伪报回收成功', async () => {
  const f = await fixture(), record = await f.service.read('fixture'), plan = await f.service.previewSnapshotCleanup('fixture');
  const noMove = await executePublishingSnapshotCleanup(record, plan.digest, { temporaryRoot: f.root, trash: async () => {} });
  assert.equal(noMove.status, 'unknown'); assert.equal(noMove.code, 'trash-not-confirmed');
  const second = await fixture(), service = new BrowserPublishingService(path.join(second.root, 'state'), second.adapter, second.ledger, { temporaryRoot: second.root, platform: 'linux' });
  const preview = await service.previewSnapshotCleanup('fixture');
  await assert.rejects(service.cleanupSnapshot('fixture', preview.digest), /当前系统/);
  assert.equal((await service.read('fixture')).snapshotCleanup, undefined);
  assert.deepEqual(await readFile(second.source), second.bytes);
});
test('执行前确认摘要与持久化意图失败均不移动副本', async () => {
  const f = await fixture(), plan = await f.service.previewSnapshotCleanup('fixture');
  await assert.rejects(f.service.cleanupSnapshot('fixture', '0'.repeat(64)), /计划已变化/);
  const internal = f.service as unknown as { save(record: unknown): Promise<void> };
  internal.save = async () => { throw new Error('fixture persistence failure'); };
  await assert.rejects(f.service.cleanupSnapshot('fixture', plan.digest), /persistence failure/);
  assert.equal(f.trashCalls(), 0); assert.ok((await lstat(f.snapshot)).isDirectory());
  assert.deepEqual(await readFile(f.source), f.bytes);
  assert.equal((await f.service.read('fixture')).snapshotCleanup, undefined);
});
test('隔离路径必须先持久化；检查点保存失败不移动，unknown保留现场路径且不重试', async () => {
  const f = await fixture(), plan = await f.service.previewSnapshotCleanup('fixture');
  const internal = f.service as unknown as { save(record: PublishingRecord): Promise<void> }, original = internal.save.bind(f.service);
  let failed = false;
  internal.save = async record => {
    if (!failed && record.snapshotCleanup?.quarantineDirectory) { failed = true; throw Error('fixture checkpoint failure'); }
    await original(record);
  };
  const result = await f.service.cleanupSnapshot('fixture', plan.digest);
  assert.equal(result.status, 'unknown'); assert.equal(result.code, 'quarantine-failed');
  assert.ok(result.quarantineDirectory); assert.ok((await lstat(result.quarantineDirectory)).isDirectory());
  assert.ok((await lstat(f.snapshot)).isDirectory()); assert.equal(f.trashCalls(), 0);
  assert.deepEqual((await f.service.read('fixture')).snapshotCleanup, result);
  await assert.rejects(f.service.cleanupSnapshot('fixture', plan.digest), /从未执行/);
  assert.deepEqual(await readFile(f.source), f.bytes);
});
