import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { BrowserPublishingService, type PublishingAdapter, type PublishingTask, type PublishingRecord } from './browser-publishing.js';
import { PublishingLedger } from './publishing-ledger.js';
import { normalizeManualPublicationReference, type ManualPublicationObservation } from './publishing-manual.js';

const postId = 'a'.repeat(24), otherId = 'b'.repeat(24);
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'manual-publication-'));
  const bytes = Buffer.from('89504e470d0a1a0a', 'hex'), image = path.join(root, 'fixture.png'); await writeFile(image, bytes);
  const task: PublishingTask = { schemaVersion: 1, taskId: 'fixture', platform: 'xiaohongshu', channel: 'bitbrowser', profileId: 'test-profile', accountId: 'test-account', title: '人工登记测试', content: '完整正文\n\n第二段', images: [image], review: { rightsConfirmed: true, factsConfirmed: true, platformRulesConfirmed: true, aiGenerated: false, commercial: false } };
  const preview = { accountId: task.accountId, title: task.title, content: task.content, imageCount: 1, targetId: 'test-tab', imageKeys: [createHash('sha256').update(bytes).digest('hex')] };
  const calls = { prepare: 0, submit: 0, observe: 0 };
  let observation: ManualPublicationObservation = { status: 'pending', postId };
  const adapter: PublishingAdapter = {
    prepare: async () => { calls.prepare++; return preview; }, inspect: async () => preview,
    submit: async () => { calls.submit++; throw new Error('synthetic submission interruption'); },
    verify: async () => ({ status: 'unknown', reason: '测试未确认' }),
    observeManualPublication: async (_task, id) => { calls.observe++; assert.equal(id, postId); return observation; }
  };
  const ledger = new PublishingLedger(path.join(root, 'ledger')), service = new BrowserPublishingService(root, adapter, ledger), record = await service.prepare(task);
  return { root, task, adapter, calls, ledger, service, record, available: (patch: Record<string, unknown> = {}) => { observation = { status: 'available', postId, accountId: task.accountId, title: task.title, content: task.content, imageCount: 1, url: `https://www.xiaohongshu.com/explore/${postId}`, ...patch } as ManualPublicationObservation; } };
}
test('人工reference仅规范化官方作品编号，剥离query/hash且拒绝危险链接', () => {
  assert.equal(normalizeManualPublicationReference(postId.toUpperCase()), postId);
  assert.equal(normalizeManualPublicationReference(`https://www.xiaohongshu.com/explore/${postId}?xsec_token=synthetic#fragment`), postId);
  assert.equal(normalizeManualPublicationReference(`https://www.xiaohongshu.com/discovery/item/${postId}`), postId);
  const credentialed = new URL(`https://www.xiaohongshu.com/explore/${postId}`);
  credentialed.username = 'fixture-user'; credentialed.password = 'fixture-password';
  for (const bad of [`http://www.xiaohongshu.com/explore/${postId}`, `https://other.test/explore/${postId}`, `https://www.xiaohongshu.com.evil.test/explore/${postId}`, credentialed.href, `https://@www.xiaohongshu.com/explore/${postId}`, `https://www.xiaohongshu.com:444/explore/${postId}`, `https://www.xiaohongshu.com/user/profile/${postId}`, 'not-a-note', postId + '\n']) assert.throws(() => normalizeManualPublicationReference(bad));
});
test('人工登记及后续核验均调用虚拟手机，界面样本不能替代作品身份核验',async()=>{
 const f=await fixture();let mobileReads=0;
 f.adapter.observeMobilePublication=async(_task,id)=>{mobileReads++;return {source:'native-xhs',requestedPostId:id,status:'visible',observedAt:new Date().toISOString(),activity:'NoteDetailActivity',visibleTexts:['可见样本'],screens:[],directory:f.root};};
 const registered=await f.service.registerManualPublication('fixture',f.record.digest,{reference:postId,confirmed:true});
 assert.equal(mobileReads,1);assert.equal(registered.mobileVerification?.requestedPostId,postId);assert.equal(registered.status,'submitting');
 assert.equal(registered.evidence?.status,'pending');assert.equal(registered.submissionReceipt,undefined);
 const verified=await f.service.verify('fixture');assert.equal(mobileReads,2);assert.equal(verified.status,'submitting');assert.equal(f.calls.submit,0);
 await assert.rejects(f.service.submit('fixture',f.record.digest),/不可再次提交/);
});
test('未确认、错摘要、额外字段与自动不同作品编号均拒绝且零只读观察', async () => {
  const f = await fixture();
  for (const input of [{ reference: postId }, { reference: postId, confirmed: false }, { reference: postId, confirmed: true, enabled: true }]) await assert.rejects(f.service.registerManualPublication('fixture', f.record.digest, input as never));
  await assert.rejects(f.service.registerManualPublication('fixture', '0'.repeat(64), { reference: postId, confirmed: true }), /摘要/);
  f.adapter.submit = async () => { f.calls.submit++; return { source: 'observed-create-response', postId: otherId, requestId: 'synthetic-create' }; };
  const automatic = await f.service.submit('fixture', f.record.digest);
  assert.equal(automatic.status, 'unknown');
  await assert.rejects(f.service.registerManualPublication('fixture', f.record.digest, { reference: postId, confirmed: true }), /自动受理回执不一致/);
  assert.equal(f.calls.observe, 0);
});
test('pending登记保留unknown自动快照和暂停；同ID幂等、换ID拒绝', async () => {
  const f = await fixture();
  const original = await f.service.submit('fixture', f.record.digest);
  assert.equal(original.status, 'unknown');
  const pause = (await f.ledger.status('xiaohongshu', f.task.accountId)).stop;
  assert.ok(pause);
  const result = await f.service.registerManualPublication('fixture', original.digest, { reference: `https://www.xiaohongshu.com/explore/${postId}?xsec_token=synthetic-sensitive`, confirmed: true });
  assert.equal(result.status, 'submitting');
  assert.deepEqual(result.evidence, { status: 'pending', taskId: postId, source: 'manual-user-confirmation' });
  assert.equal(result.manualPublication?.originalAutomatic.status, 'unknown');
  assert.deepEqual(result.manualPublication?.originalAutomatic.evidence, original.evidence);
  assert.deepEqual(result.manualPublication?.originalAutomatic.submissionFailure, original.submissionFailure);
  assert.deepEqual((await f.ledger.status('xiaohongshu', f.task.accountId)).stop, pause);
  const again = await f.service.registerManualPublication('fixture', result.digest, { reference: postId, confirmed: true });
  assert.deepEqual(again, result); assert.equal(f.calls.observe, 1);
  await assert.rejects(f.service.registerManualPublication('fixture', result.digest, { reference: otherId, confirmed: true }), /不能更换/);
  await assert.rejects(f.service.submit('fixture', result.digest), /不可再次提交/);
  assert.doesNotMatch(await readFile(path.join(f.root, 'fixture.json'), 'utf8'), /xsec_token|synthetic-sensitive/);
});
test('人工发布成功只走独立观察，保留原自动receipt/log，成功后不再改事实', async () => {
  const f = await fixture();
  f.adapter.submit = async (_task, _preview, progress) => { f.calls.submit++; await progress!({ stage: 'validated', code: 'validation-passed' }); await progress!({ stage: 'pointer-intent', code: 'pointer-dispatch-intent' }); return { source: 'observed-create-response', postId, requestId: 'synthetic-create' }; };
  const automatic = await f.service.submit('fixture', f.record.digest), before = { ...f.calls };
  f.available({ url: `https://www.xiaohongshu.com/discovery/item/${postId}?xsec_token=synthetic` });
  const manual = await f.service.registerManualPublication('fixture', automatic.digest, { reference: postId, confirmed: true });
  assert.equal(manual.status, 'published'); assert.equal(manual.evidence?.status, 'published');
  assert.equal(manual.evidence?.status === 'published' && manual.evidence.source, 'manual-user-confirmation');
  assert.equal(manual.evidence?.status === 'published' && manual.evidence.source === 'manual-user-confirmation' && manual.evidence.imagesConfirmedByUser, true);
  assert.deepEqual(manual.submissionReceipt, automatic.submissionReceipt);
  assert.deepEqual(manual.submissionLog, automatic.submissionLog);
  assert.deepEqual(manual.manualPublication?.originalAutomatic.submissionReceipt, automatic.submissionReceipt);
  assert.deepEqual(manual.manualPublication?.originalAutomatic.submissionLog, automatic.submissionLog);
  assert.equal(f.calls.prepare, before.prepare); assert.equal(f.calls.submit, before.submit);
  assert.ok((await f.ledger.status('xiaohongshu', f.task.accountId)).stop);
  f.adapter.observeManualPublication = async () => { throw new Error('must not observe published again'); };
  assert.deepEqual(await f.service.verify('fixture'), manual);
  assert.deepEqual(await f.service.registerManualPublication('fixture', manual.digest, { reference: postId, confirmed: true }), manual);
  assert.equal(f.calls.observe, before.observe + 1);
  await assert.rejects(new BrowserPublishingService(path.join(f.root, 'other-state'), f.adapter, f.ledger).prepare({ ...f.task, taskId: 'duplicate' }), /重复|登记|暂停/);
});
test('从prepared直接人工核验成功也零submit；pending后verify仍走manual', async () => {
  const f = await fixture();
  const pending = await f.service.registerManualPublication('fixture', f.record.digest, { reference: postId, confirmed: true });
  assert.equal(pending.manualPublication?.originalAutomatic.status, 'prepared');
  f.available(); const verified = await f.service.verify('fixture');
  assert.equal(verified.status, 'published'); assert.equal(f.calls.submit, 0); assert.equal(f.calls.prepare, 1);
  assert.equal(verified.submissionReceipt, undefined);
});
test('公开作品任一关键字段不符或观察异常均unknown并暂停，原记录保留', async () => {
  for (const patch of [{ postId: otherId }, { accountId: 'different-account' }, { title: '不同标题' }, { content: '完整正文' }, { content: '完整正文\n第二段' }, { imageCount: 2 }, { url: `https://other.test/explore/${postId}` }]) {
    const f = await fixture(); f.available(patch);
    const result = await f.service.registerManualPublication('fixture', f.record.digest, { reference: postId, confirmed: true });
    assert.equal(result.status, 'unknown', JSON.stringify(patch)); assert.equal(f.calls.submit, 0);
    assert.ok((await f.ledger.status('xiaohongshu', f.task.accountId)).stop);
    assert.equal(result.manualPublication?.originalAutomatic.status, 'prepared');
  }
  const f = await fixture(); f.adapter.observeManualPublication = async () => { throw new Error('fixture private detail'); };
  const result = await f.service.registerManualPublication('fixture', f.record.digest, { reference: postId, confirmed: true });
  assert.equal(result.status, 'unknown'); assert.doesNotMatch(JSON.stringify(result), /fixture private detail/);
});
test('自动像素核验拒绝任务图片数量与摘要数量不符，以及非64hex摘要', async () => {
  for (const mode of ['missing-image', 'invalid-hash'] as const) {
    const f = await fixture(), record = structuredClone(f.record);
    const sourceHash = mode === 'invalid-hash' ? 'invalid' : record.imageHashes[0]!;
    const remoteHash = mode === 'invalid-hash' ? 'invalid' : 'b'.repeat(64);
    if (mode === 'missing-image') {
      const second = path.join(f.root, 'second-fixture.png'); await writeFile(second, Buffer.from('89504e470d0a1a0a', 'hex'));
      record.task.images.push(second);
    }
    record.imageHashes = [sourceHash];
    record.preview!.imageIdentities = [{ sha256: sourceHash, width: 1, height: 1, pixelSha256: 'c'.repeat(64) }];
    record.submissionReceipt = { source: 'observed-create-response', postId, requestId: 'fixture-request' };
    f.adapter.verify = async () => ({ status: 'published', source: 'public-note', postId, url: `https://www.xiaohongshu.com/explore/${postId}`, accountId: record.task.accountId, title: record.task.title, content: record.task.content, imageCount: record.task.images.length, imageHashes: [remoteHash], imageIdentities: [{ sha256: remoteHash, width: 1, height: 1, pixelSha256: 'c'.repeat(64) }] });
    // Exercise the final evidence boundary with malformed historical metadata, independent of task preflight.
    const internal = f.service as unknown as { verifyAndSave(record: PublishingRecord): Promise<PublishingRecord> };
    assert.equal((await internal.verifyAndSave(record)).status, 'unknown', mode);
    assert.ok((await f.ledger.status('xiaohongshu', f.task.accountId)).stop);
  }
});
