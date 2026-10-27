import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BrowserPublishingService, type PublishingAdapter, type PublishingTask } from './browser-publishing.js';
import { BitBrowserClient } from './publishing-bitbrowser.js';
import { PublishingCdp, PublishingPage } from './publishing-cdp.js';
import { XiaohongshuPublishingAdapter } from './publishing-xiaohongshu.js';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'browser-publishing-'));
  const image = path.join(root, 'cover.png');
  await writeFile(image, Buffer.from('89504e470d0a1a0a', 'hex'));
  const task: PublishingTask = { schemaVersion: 1, taskId: 'sample', platform: 'xiaohongshu', channel: 'bitbrowser',
    profileId: 'profile-test', accountId: 'author-test', title: '测试标题', content: '测试正文', images: [image] };
  let clicks = 0;
  let failClick = false;
  let title = task.title;
  const preview = () => ({ accountId: task.accountId, title, content: task.content, imageCount: 1, targetId: 'tab-test' });
  const adapter: PublishingAdapter = {
    prepare: async () => preview(), inspect: async () => preview(),
    submit: async () => { clicks++; if (failClick) throw new Error('lost connection'); },
    verify: async () => ({ status: 'unknown', reason: '尚未取得作品编号' }),
  };
  return { root, task, adapter, service: new BrowserPublishingService(root, adapter), clicks: () => clicks,
    fail: () => { failClick = true; }, edit: () => { title = '手动更改'; } };
}

test('填写后持久保存待确认记录，重开不重复填写，确认摘要固定内容与图片字节', async () => {
  const f = await fixture();
  const record = await f.service.prepare(f.task);
  assert.equal(record.status, 'prepared');
  assert.match(record.digest, /^[a-f0-9]{64}$/);
  assert.equal(f.clicks(), 0);
  await assert.rejects(f.service.prepare(f.task), /已存在/);
  const reopened = new BrowserPublishingService(f.root, f.adapter);
  assert.equal((await reopened.read(f.task.taskId)).digest, record.digest);
  await writeFile(f.task.images[0]!, 'changed');
  await assert.rejects(reopened.submit(f.task.taskId, record.digest), /素材.*变化/);
  assert.equal(f.clicks(), 0);
});

test('确认不匹配或浏览器中手动修改内容时，不点击发布', async () => {
  const f = await fixture();
  const record = await f.service.prepare(f.task);
  await assert.rejects(f.service.submit('sample', 'wrong'), /确认摘要/);
  f.edit();
  await assert.rejects(f.service.submit('sample', record.digest), /预览.*不一致/);
  assert.equal(f.clicks(), 0);
});

test('提交超时按结果未知保存，重启后不再点击；核验独立执行', async () => {
  const f = await fixture(); f.fail();
  const record = await f.service.prepare(f.task);
  const result = await f.service.submit('sample', record.digest);
  assert.equal(result.status, 'unknown');
  const reopened = new BrowserPublishingService(f.root, f.adapter);
  await assert.rejects(reopened.submit('sample', record.digest), /不可再次提交/);
  assert.equal((await reopened.verify('sample')).status, 'unknown');
  assert.equal(f.clicks(), 1);
});

test('两个执行者提交同一任务只点击一次', async () => {
  const f = await fixture();
  const record = await f.service.prepare(f.task);
  const other = new BrowserPublishingService(f.root, f.adapter);
  await Promise.allSettled([f.service.submit('sample', record.digest), other.submit('sample', record.digest)]);
  assert.equal(f.clicks(), 1);
});

test('账号不一致、未知渠道、额外参数及非法任务编号在浏览器操作前被拒绝', async () => {
  const f = await fixture();
  let prepared = 0;
  const service = new BrowserPublishingService(f.root, { ...f.adapter, prepare: async () => {
    prepared++; return { accountId: 'other-author', title: f.task.title, content: f.task.content, imageCount: 1, targetId: 'tab' };
  } });
  await assert.rejects(service.prepare({ ...f.task, channel: 'yixiaoer' }), /尚未接入/);
  await assert.rejects(service.prepare({ ...f.task, taskId: '../escape' }), /任务编号/);
  await assert.rejects(service.prepare({ ...f.task, scheduleAt: 'tomorrow' } as PublishingTask), /未知字段/);
  assert.equal(prepared, 0);
  await assert.rejects(service.prepare(f.task), /预览.*不一致/);
});

test('核验只有取得匹配账号的作品证据才标为已发布', async () => {
  const f = await fixture();
  f.adapter.verify = async () => ({ status: 'published', postId: 'note-test', url: 'https://www.xiaohongshu.com/explore/note-test', accountId: 'wrong' });
  const r = await f.service.prepare(f.task);
  assert.equal((await f.service.submit('sample', r.digest)).status, 'unknown');
  assert.equal(f.clicks(), 1);
  f.adapter.verify = async () => ({ status: 'published', postId: 'note-test', url: 'https://www.xiaohongshu.com/explore/note-test', accountId: f.task.accountId });
  assert.equal((await f.service.verify('sample')).status, 'published');
});

test('比特接口只接受本机地址，凭据及上游错误正文不进入异常', async () => {
  assert.throws(() => new BitBrowserClient({ address: 'https://external.example' }), /本机/);
  const client = new BitBrowserClient({ fetch: async () => new Response(JSON.stringify({ success: false, msg: 'private-key' })) });
  await assert.rejects(client.health(), error => error instanceof Error && !error.message.includes('private-key'));
  const bad = new BitBrowserClient({ fetch: async () => Response.json({ success: true, data: { ws: 'ws://external.example/devtools/browser/test' } }) });
  await assert.rejects(bad.open('test'), /本机/);
});

test('窗口列表仅返回必要字段，分页不会把密码和登录态带出接口', async () => {
  const client = new BitBrowserClient({ fetch: async () => Response.json({ success: true, data: {
    totalNum: 1, list: [{ id: 'test', name: '测试环境', seq: 1, password: 'private-value', cookie: 'private-value' }],
  } }) });
  const profiles = await client.profiles();
  assert.deepEqual(profiles, [{ id: 'test', name: '测试环境', seq: 1 }]);
  assert.equal(JSON.stringify(profiles).includes('private-value'), false);
});

test('普通点击走 CDP 鼠标事件，不向网页派发内部发布事件；遮挡时不点击', async () => {
  const commands: string[] = [];
  let visible = true;
  const cdp = { send: async (method: string) => {
    commands.push(method);
    return method === 'Runtime.evaluate' ? { result: { value: visible ? { x: 10, y: 20 } : null } } : {};
  } } as unknown as PublishingCdp;
  const page = new PublishingPage(cdp, 'tab', 'session');
  await page.click('document.querySelector("button")');
  assert.deepEqual(commands, ['Runtime.evaluate', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent']);
  visible = false; commands.length = 0;
  await assert.rejects(page.click('document.querySelector("button")'), /遮挡/);
  assert.deepEqual(commands, ['Runtime.evaluate']);
});

test('图片通过浏览器文件入口上传，释放页面对象且保留原始顺序', async () => {
  const commands: { method: string; params: unknown }[] = [];
  const cdp = { send: async (method: string, params: unknown) => {
    commands.push({ method, params }); return method === 'Runtime.evaluate' ? { result: { objectId: 'input-object' } } : {};
  } } as unknown as PublishingCdp;
  const page = new PublishingPage(cdp, 'tab', 'session');
  await page.files('document.querySelector("input")', ['/mock/a.png', '/mock/b.png']);
  assert.deepEqual(commands[1], { method: 'DOM.setFileInputFiles', params: { files: ['/mock/a.png', '/mock/b.png'], objectId: 'input-object' } });
  assert.equal(commands[2]!.method, 'Runtime.releaseObject');
});

test('小红书适配器完整填写路径使用新页面，填写阶段零次发布，账号错配在上传前停止', async t => {
  const f = await fixture();
  const events: string[] = [];
  let accountId = f.task.accountId;
  const page = {
    targetId: 'new-owned-tab',
    navigate: async (url: string) => { events.push(new URL(url).pathname); },
    closeOwnTab: async () => { events.push('close-account-probe'); },
    wait: async (expression: string) => expression.includes('__INITIAL_STATE__') ? { id: accountId, name: '测试账号' } : true,
    click: async (expression: string) => { events.push(expression.includes('上传图文') ? 'image-tab' : 'publish'); },
    files: async () => { events.push('upload'); },
    type: async () => { events.push('input'); },
    evaluate: async (expression: string) => expression.includes('creator:') ? { title: f.task.title, content: f.task.content, imageCount: 1, creator: true } : 0,
  };
  t.mock.method(PublishingCdp, 'connect', async () => ({ page: async () => page, close: () => {} }));
  const browser = new BitBrowserClient();
  t.mock.method(browser, 'open', async () => 'ws://127.0.0.1:12345/devtools/browser/fixture');
  const adapter = new XiaohongshuPublishingAdapter(browser);
  assert.equal((await adapter.prepare(f.task)).targetId, 'new-owned-tab');
  assert.equal(events.includes('upload'), true);
  assert.equal(events.includes('publish'), false);
  assert.equal(events.filter(e => e === 'input').length, 2);
  accountId = 'other'; events.length = 0;
  await assert.rejects(adapter.prepare(f.task), /账号.*不一致/);
  assert.equal(events.includes('upload'), false);
  adapter.close();
});

test('填写失败保留 preparing，重启后同一任务不重新上传', async () => {
  const f = await fixture();
  f.adapter.prepare = async () => { throw new Error('editor changed'); };
  await assert.rejects(f.service.prepare(f.task), /editor changed/);
  assert.equal((await f.service.read('sample')).status, 'preparing');
  await assert.rejects(f.service.prepare(f.task), /已存在/);
});
