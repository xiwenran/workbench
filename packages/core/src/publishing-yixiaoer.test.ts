import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { YixiaoerPublishingAdapter, publishingImageDimensions } from './publishing-yixiaoer.js';
import { BrowserPublishingService, type PublishingTask } from './browser-publishing.js';
import { PublishingLedger } from './publishing-ledger.js';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'publishing-yixiaoer-')), image = path.join(root, 'image.png');
  await writeFile(image, createCanvas(20, 20).toBuffer('image/png'));
  let postCount = 0, uploads = 0, status = 'pending', author = 'authorA', failPost = false, unsafeUpload = false;
  const requests: { url: string; method: string; headers: Headers; body?: string }[] = [];
  const adapter = new YixiaoerPublishingAdapter({ credentials: async () => ({ apiKey: 'offline-test-key', teamId: 'teamA', clientId: '' }), fetch: async (input, init) => {
    const url = new URL(String(input)), method = init?.method || 'GET';
    requests.push({ url: url.origin + url.pathname, method, headers: new Headers(init?.headers), body: typeof init?.body === 'string' ? init.body : undefined });
    if (method === 'PUT') { uploads++; assert.equal(new Headers(init?.headers).has('Authorization'), false); return new Response('', { status: 200 }); }
    let data: unknown;
    if (url.pathname.endsWith('/teams')) data = [{ id: 'teamA' }];
    else if (url.pathname.endsWith('/v2/platform/accounts')) data = { data: [{ id: 'providerA', platformAuthorId: author, platformAccountName: '账号A', platformName: '小红书', status: 1, isOperate: true }], totalSize: 1 };
    else if (url.pathname.endsWith('/upload-url')) data = { serviceUrl: unsafeUpload ? 'http://127.0.0.1:22/file' : 'https://example.oss-cn-hangzhou.aliyuncs.com/signed?key=private-upload-signature', key: 'image-key' };
    else if (method === 'POST' && url.pathname.endsWith('/taskSets/v2')) { postCount++; if (failPost) throw new Error('private remote token'); data = 'taskA'; }
    else if (url.pathname.endsWith('/v2/taskSets')) data = { data: [{ id: 'taskA', taskSetStatus: status }], totalSize: 1 };
    else throw new Error(`unexpected ${url.pathname}`);
    return Response.json({ statusCode: 0, data });
  } });
  const task: PublishingTask = { schemaVersion: 1, taskId: 'test-task', platform: 'xiaohongshu', channel: 'yixiaoer', accountId: 'authorA', profileId: 'providerA', title: '标题', content: '正文', images: [image], review: { rightsConfirmed: true, factsConfirmed: true, platformRulesConfirmed: true, aiGenerated: false, commercial: false } };
  const service = new BrowserPublishingService(path.join(root, 'records'), adapter, new PublishingLedger(path.join(root, 'ledger')));
  return { root, adapter, service, task, requests, posts: () => postCount, uploads: () => uploads, setStatus: (value: string) => { status = value; }, mismatch: () => { author = 'wrong'; }, fail: () => { failPost = true; }, unsafe: () => { unsafeUpload = true; } };
}
test('蚁小二受理不冒充发布成功，核验原任务可确认最终成功且不再次提交', async () => {
  const f = await fixture(), prepared = await f.service.prepare(f.task);
  assert.equal(f.uploads(), 1); assert.equal(f.posts(), 0);
  const submitted = await f.service.submit(f.task.taskId, prepared.digest);
  assert.equal(submitted.status, 'submitting'); assert.equal(f.posts(), 1);
  assert.deepEqual(submitted.submissionReceipt, { source: 'yixiaoer-create-response', taskId: 'taskA' });
  f.setStatus('allsuccessful'); const published = await f.service.verify(f.task.taskId);
  assert.equal(published.status, 'published'); assert.equal(f.posts(), 1);
  assert.equal(published.evidence?.status === 'published' && published.evidence.source, 'yixiaoer-task');
  const payload = JSON.parse(f.requests.find(item => item.method === 'POST')!.body!);
  assert.equal(payload.publishArgs.accountForms[0].platformAccountId, 'providerA');
  assert.equal(payload.publishArgs.accountForms[0].contentPublishForm.declaration, 2);
  assert.equal(payload.publishArgs.accountForms[0].images[0].key, 'image-key');
  assert.equal(JSON.stringify(published).includes('private-upload-signature'), false);
});
test('官方账号 UID 不符时上传前停止，上传地址越界时不请求', async () => {
  const a = await fixture(); a.mismatch();
  await assert.rejects(a.service.prepare(a.task), /身份不一致/); assert.equal(a.uploads(), 0);
  const b = await fixture(); b.unsafe();
  await assert.rejects(b.service.prepare(b.task), /上传来源/); assert.equal(b.uploads(), 0);
});
test('提交断线只发送一次，原始错误与密钥不进入记录或错误', async () => {
  const f = await fixture(), prepared = await f.service.prepare(f.task); f.fail();
  const result = await f.service.submit(f.task.taskId, prepared.digest);
  assert.equal(result.status, 'unknown');
  assert.equal(JSON.stringify(result).includes('private remote token'), false);
  await assert.rejects(f.service.submit(f.task.taskId, prepared.digest), /不可再次提交/);
  await f.service.verify(f.task.taskId); assert.equal(f.posts(), 1);
});
test('发布图片尺寸读取兼容真实PNG、JPEG与WebP，不依赖运行时Canvas', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'publishing-dimensions-')), canvas = createCanvas(70, 90);
  for (const [ext, mime] of [['png', 'image/png'], ['jpg', 'image/jpeg'], ['webp', 'image/webp']] as const) {
    const file = path.join(root, `image.${ext}`); await writeFile(file, mime === 'image/png' ? canvas.toBuffer('image/png') : canvas.toBuffer(mime));
    assert.deepEqual(await publishingImageDimensions(file), { width: 70, height: 90 });
  }
  const bad = path.join(root, 'bad.png'); await writeFile(bad, Buffer.alloc(40));
  await assert.rejects(publishingImageDimensions(bad), /格式或尺寸/);
});
