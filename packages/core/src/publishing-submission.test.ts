import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { BrowserPublishingService, type PublishingAdapter, type PublishingTask, type PublishingRecord } from './browser-publishing.js';
import { PublishingLedger } from './publishing-ledger.js';
import { MAX_SUBMISSION_LOG_ENTRIES, PublishingBeforeClickError, normalizeSubmissionProgress, publishingSubmissionCodes, type PublishingSubmissionStage } from './publishing-submission.js';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'submission-journal-'));
  const bytes = Buffer.from('89504e470d0a1a0a', 'hex'), image = path.join(root, 'fixture.png'); await writeFile(image, bytes);
  const task: PublishingTask = { schemaVersion: 1, taskId: 'fixture', platform: 'xiaohongshu', channel: 'bitbrowser', profileId: 'fixture-profile', accountId: 'fixture-account', title: '隔离测试', content: '隔离测试正文', images: [image], review: { rightsConfirmed: true, factsConfirmed: true, platformRulesConfirmed: true, aiGenerated: false, commercial: false } };
  const preview = { accountId: task.accountId, title: task.title, content: task.content, imageCount: 1, targetId: 'fixture-tab', imageKeys: [createHash('sha256').update(bytes).digest('hex')] };
  const adapter: PublishingAdapter = { prepare: async () => preview, inspect: async () => preview, submit: async () => {}, verify: async () => ({ status: 'unknown', reason: '隔离核验未确认' }) };
  const ledger = new PublishingLedger(path.join(root, 'ledger')), service = new BrowserPublishingService(root, adapter, ledger);
  const record = await service.prepare(task);
  return { root, adapter, ledger, service, record, task, file: path.join(root, 'fixture.json') };
}
test('阶段日志在持锁中耐久保存，鼠标意图先于任何模拟输入；request与release竞速兼容', async () => {
  for (const order of [['create-request-observed', 'pointer-released'], ['pointer-released', 'create-request-observed']] as const) {
    const f = await fixture(); let clicks = 0;
    f.adapter.submit = async (_task, _preview, progress) => {
      assert.ok(progress);
      await progress({ stage: 'validated', code: 'validation-passed' });
      await progress({ stage: 'pointer-intent', code: 'pointer-dispatch-intent' });
      const persisted = JSON.parse(await readFile(f.file, 'utf8')) as PublishingRecord;
      assert.equal(persisted.submissionLog?.at(-1)?.stage, 'pointer-intent');
      assert.equal((await f.ledger.status('xiaohongshu', f.task.accountId)).locked, true);
      clicks++;
      for (const stage of order) await progress({ stage, code: publishingSubmissionCodes[stage] } as Parameters<typeof progress>[0]);
      await progress({ stage: 'create-receipt-observed', code: 'create-receipt-seen' });
    };
    const result = await f.service.submit('fixture', f.record.digest);
    assert.equal(clicks, 1); assert.equal(result.status, 'unknown');
    assert.deepEqual(result.submissionLog?.map(entry => entry.stage), ['validated', 'pointer-intent', ...order, 'create-receipt-observed']);
    assert.ok(result.submissionLog?.every(entry => Object.keys(entry).sort().join(',') === 'at,code,stage'));
  }
});
test('pointer-intent落盘失败时零模拟输入，日志失败与原异常均不泄露正文', async () => {
  const f = await fixture(); let clicks = 0;
  const internal = f.service as unknown as { save(record: PublishingRecord): Promise<void> }, original = internal.save.bind(f.service);
  let failed = false;
  internal.save = async record => { if (!failed && record.submissionLog?.at(-1)?.stage === 'pointer-intent') { failed = true; throw new Error('private-marker synthetic-private-body'); } await original(record); };
  f.adapter.submit = async (_task, _preview, progress) => {
    await progress!({ stage: 'validated', code: 'validation-passed' });
    await progress!({ stage: 'pointer-intent', code: 'pointer-dispatch-intent' });
    clicks++;
  };
  const result = await f.service.submit('fixture', f.record.digest);
  assert.equal(clicks, 0); assert.equal(result.status, 'unknown');
  assert.equal(result.submissionFailure?.code, 'progress-save-failed');
  assert.equal(result.submissionFailure?.stage, 'pointer-intent');
  const persisted = await readFile(f.file, 'utf8'); assert.doesNotMatch(persisted, /synthetic-private|private-marker/);
  assert.ok((await f.ledger.status('xiaohongshu', f.task.accountId)).stop);
});
test('明确前置错误只隔离原篇，不自动重试且不连带拦截不同内容；异常message不进入留痕', async () => {
  const f = await fixture(); let submits = 0;
  f.adapter.submit = async (_task, _preview, progress) => {
    submits++;
    await progress!({ stage: 'validated', code: 'validation-passed' });
    const error = new PublishingBeforeClickError('target-unavailable'); error.message = 'arbitrary synthetic token body'; throw error;
  };
  const result = await f.service.submit('fixture', f.record.digest);
  assert.equal(result.status, 'prepared'); assert.equal(result.submissionFailure?.noPointerInput, true);
  assert.equal(result.submissionFailure?.stage, 'validated');
  const status = await f.ledger.status('xiaohongshu', f.task.accountId);
  assert.equal(status.attempts[0]?.stage, 'prepared'); assert.equal(status.stop?.scope, 'attempt');
  assert.doesNotMatch(JSON.stringify(result) + JSON.stringify(status), /arbitrary|synthetic token/);
  await f.ledger.assertAvailable('xiaohongshu', f.task.accountId);
  f.adapter.prepare = async task => ({ ...f.record.preview!, title: task.title, content: task.content });
  assert.equal((await f.service.prepare({ ...f.task, taskId: 'next', content: '另一篇内容' })).status, 'prepared');
  await assert.rejects(f.service.prepare({ ...f.task, taskId: 'copy' }), /相同内容/);
  assert.equal(submits, 1); assert.equal((await f.service.read('fixture')).status, 'prepared');
});
test('最终只读核对异常也只向上层抛固定安全文案，防止外层账本记录原始正文', async () => {
  const f = await fixture(); let clicks = 0;
  f.adapter.inspect = async () => { throw new Error('raw synthetic private response'); };
  f.adapter.submit = async () => { clicks++; };
  await assert.rejects(f.service.submit('fixture', f.record.digest), error => {
    assert.doesNotMatch(String(error), /raw synthetic|private response/); return true;
  });
  assert.equal(clicks, 0);
  const persisted = await f.service.read('fixture');
  assert.equal(persisted.submissionFailure?.noPointerInput, true);
  assert.doesNotMatch(JSON.stringify(persisted), /raw synthetic|private response/);
});
test('已发鼠标阶段后错误维持unknown，generic错误也不能据缺日志恢复', async () => {
  for (const beforeClickClass of [false, true]) {
    const f = await fixture();
    f.adapter.submit = async (_task, _preview, progress) => {
      if (beforeClickClass) {
        await progress!({ stage: 'validated', code: 'validation-passed' });
        await progress!({ stage: 'pointer-intent', code: 'pointer-dispatch-intent' });
        await progress!({ stage: 'pointer-released', code: 'pointer-release-completed' });
        throw new PublishingBeforeClickError('preflight-failed');
      }
      throw new Error('sensitive arbitrary response body');
    };
    const result = await f.service.submit('fixture', f.record.digest);
    assert.equal(result.status, 'unknown'); assert.equal(result.submissionFailure?.noPointerInput, false);
    assert.doesNotMatch(JSON.stringify(result), /sensitive arbitrary/);
    await assert.rejects(f.service.submit('fixture', f.record.digest), /不可再次提交/);
    assert.ok((await f.ledger.status('xiaohongshu', f.task.accountId)).stop);
  }
});
test('固定字段与阶段依赖拒绝危险事件；日志达到上限时停止而非抹除历史', async () => {
  for (const raw of [{ stage: 'validated', code: 'validation-passed', requestHeaders: { authorization: 'synthetic' } }, { stage: 'pointer-released', code: 'pointer-release-completed' }, { stage: 'create-receipt-observed', code: 'create-receipt-seen' }, { stage: 'validated', code: 'arbitrary' }]) assert.throws(() => normalizeSubmissionProgress(raw, new Set(), 'bitbrowser'));
  const f = await fixture(); let clicks = 0;
  const stored = JSON.parse(await readFile(f.file, 'utf8')) as PublishingRecord;
  stored.submissionLog = Array.from({ length: MAX_SUBMISSION_LOG_ENTRIES }, () => ({ stage: 'validated' as PublishingSubmissionStage, code: 'validation-passed' as const, at: new Date().toISOString() }));
  await writeFile(f.file, JSON.stringify(stored));
  f.adapter.submit = async (_task, _preview, progress) => { await progress!({ stage: 'validated', code: 'validation-passed' }); clicks++; };
  const result = await f.service.submit('fixture', f.record.digest);
  assert.equal(clicks, 0); assert.equal(result.submissionLog?.length, MAX_SUBMISSION_LOG_ENTRIES);
  assert.equal(result.submissionFailure?.code, 'progress-invalid');
});
