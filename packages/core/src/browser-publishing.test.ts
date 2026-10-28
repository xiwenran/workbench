import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {runInNewContext} from 'node:vm';
import { BrowserPublishingService, inspectPublishingTask, type PublishingAdapter, type PublishingTask } from './browser-publishing.js';
import { BitBrowserClient } from './publishing-bitbrowser.js';
import { PublishingCdp, PublishingPage } from './publishing-cdp.js';
import { XiaohongshuPublishingAdapter, matchesPublishingCreateRequest, publishingCreateReceipt,creatorAccount } from './publishing-xiaohongshu.js';
import { PublishingLedger } from './publishing-ledger.js';
import { PublishingSafetyStop } from './publishing-safety.js';
const imageHash = createHash('sha256').update(Buffer.from('89504e470d0a1a0a', 'hex')).digest('hex');

test('创作者站点读取当前 Vue 账号 UID，来源冲突或缺少身份时停止',()=>{
 const uid='a'.repeat(24),other='b'.repeat(24);
 const read=(old:unknown,current:unknown)=>runInNewContext(creatorAccount,{
   location:{origin:'https://creator.xiaohongshu.com'},window:{__INITIAL_STATE__:{user:{userInfo:old}}},
   document:{querySelectorAll:(s:string)=>s.includes('[data-v-app]')?[{__vue_app__:{config:{globalProperties:{$store:{state:{Auth:{userInfo:current}}}}}}}]:[]},URL
 });
 assert.equal(read(undefined,{userId:uid}),uid);
 assert.equal(read({userId:uid},{userId:uid}),uid);
 assert.equal(read({userId:other},{userId:uid}),'');
 assert.equal(read(undefined,{userId:'nickname-only'}),'');
 assert.equal(read(undefined,undefined),'');
});

test('页面先切到前台再绑定会话，避免休眠标签页读取挂起',async()=>{
 const calls:string[]=[];
 const fake={send:async(method:string)=>{calls.push(method);return method==='Target.attachToTarget'?{sessionId:'s'}:{};}};
 const page=await PublishingCdp.prototype.page.call(fake as unknown as PublishingCdp,'t');
 assert.equal(page.targetId,'t');
 assert.deepEqual(calls,['Target.activateTarget','Target.attachToTarget']);
});

test('已打开的比特窗口通过官方端口接口复用，连接异常不另开窗口',async()=>{
 const calls:{url:string,options?:RequestInit}[]=[];
 let endpoint='ws://127.0.0.1:12345/devtools/browser/test';
 const client=new BitBrowserClient({apiKey:'fixture-only',fetch:async(input,options)=>{
   const url=String(input);calls.push({url,options});
   if(url.endsWith('/browser/ports'))return Response.json({success:true,data:{profile:12345}});
   if(url==='http://127.0.0.1:12345/json/version')return Response.json({webSocketDebuggerUrl:endpoint});
   throw Error('不应调用启动或其他接口');
 }});
 assert.equal(await client.open('profile'),endpoint);
 assert.equal(calls.some(c=>c.url.endsWith('/browser/open')),false);
 assert.equal(calls[1]?.options?.headers,undefined);
 endpoint='ws://127.0.0.1:54321/devtools/browser/other';
 await assert.rejects(client.open('profile'),/端口不一致/);
 endpoint='ws://external.example:12345/devtools/browser/other';
 await assert.rejects(client.open('profile'),/本机/);
 assert.equal(calls.some(c=>c.url.endsWith('/browser/open')),false);
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'browser-publishing-'));
  const image = path.join(root, 'cover.png');
  await writeFile(image, Buffer.from('89504e470d0a1a0a', 'hex'));
  const task: PublishingTask = { schemaVersion: 1, taskId: 'sample', platform: 'xiaohongshu', channel: 'bitbrowser',
    profileId: 'profile-test', accountId: 'author-test', title: '测试标题', content: '测试正文', images: [image],
    review: { rightsConfirmed: true, factsConfirmed: true, platformRulesConfirmed: true, aiGenerated: false, commercial: false } };
  let clicks = 0;
  let failClick = false;
  let title = task.title;
  const preview = () => ({ accountId: task.accountId, title, content: task.content, imageCount: 1, targetId: 'tab-test', imageKeys: [imageHash] });
  const adapter: PublishingAdapter = {
    prepare: async () => preview(), inspect: async () => preview(),
    submit: async () => { clicks++; if (failClick) throw new Error('lost connection'); return {postId:'a'.repeat(24),requestId:'request-test',source:'observed-create-response'}; },
    verify: async () => ({ status: 'unknown', reason: '尚未取得作品编号' }),
  };
  const ledger = new PublishingLedger(path.join(root, 'ledger'));
  return { root, task, adapter, ledger, service: new BrowserPublishingService(root, adapter, ledger), clicks: () => clicks,
    fail: () => { failClick = true; }, edit: () => { title = '手动更改'; } };
}

test('填写后持久保存待确认记录，重开不重复填写，确认摘要固定内容与图片字节', async () => {
  const f = await fixture();
  const record = await f.service.prepare(f.task);
  assert.equal(record.status, 'prepared');
  assert.match(record.digest, /^[a-f0-9]{64}$/);
  assert.equal(f.clicks(), 0);
  await assert.rejects(f.service.prepare(f.task), /已存在/);
  const reopened = new BrowserPublishingService(f.root, f.adapter, f.ledger);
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
  const reopened = new BrowserPublishingService(f.root, f.adapter, f.ledger);
  await assert.rejects(reopened.submit('sample', record.digest), /不可再次提交/);
  assert.equal((await reopened.verify('sample')).status, 'unknown');
  assert.equal(f.clicks(), 1);
});

test('两个执行者提交同一任务只点击一次', async () => {
  const f = await fixture();
  const record = await f.service.prepare(f.task);
  const other = new BrowserPublishingService(f.root, f.adapter, f.ledger);
  await Promise.allSettled([f.service.submit('sample', record.digest), other.submit('sample', record.digest)]);
  assert.equal(f.clicks(), 1);
});

test('账号不一致、未知渠道、额外参数及非法任务编号在浏览器操作前被拒绝', async () => {
  const f = await fixture();
  let prepared = 0;
  const service = new BrowserPublishingService(f.root, { ...f.adapter, prepare: async () => {
    prepared++; return { accountId: 'other-author', title: f.task.title, content: f.task.content, imageCount: 1, targetId: 'tab', imageKeys: ['0'.repeat(64)] };
  } }, f.ledger);
  await assert.rejects(service.prepare({ ...f.task, channel: 'unknown' }), /尚未接入/);
  await assert.rejects(service.prepare({ ...f.task, taskId: '../escape' }), /任务编号/);
  await assert.rejects(service.prepare({ ...f.task, scheduleAt: 'tomorrow' } as PublishingTask), /未知字段/);
  assert.equal(prepared, 0);
  await assert.rejects(service.prepare(f.task), /预览.*不一致/);
});

test('核验只有取得匹配账号的作品证据才标为已发布', async () => {
  const f = await fixture();
  const evidence = { status: 'published' as const, postId: 'a'.repeat(24), url: 'https://www.xiaohongshu.com/explore/' + 'a'.repeat(24), title: f.task.title, content: f.task.content, imageCount: 1, imageHashes: [imageHash], source: 'public-note' as const };
  f.adapter.verify = async () => ({ ...evidence, accountId: 'wrong' });
  const r = await f.service.prepare(f.task);
  assert.equal((await f.service.submit('sample', r.digest)).status, 'unknown');
  assert.equal(f.clicks(), 1);
  f.adapter.verify = async () => ({ ...evidence, accountId: f.task.accountId });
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
  const cdp = { send: async (method: string, params: { expression?: string }) => {
    commands.push(method);
    if (params?.expression?.includes('const visible')) return { result: { value: null } };
    return method === 'Runtime.evaluate' ? { result: { value: visible ? { x: 10, y: 20 } : null } } : {};
  } } as unknown as PublishingCdp;
  const page = new PublishingPage(cdp, 'tab', 'session');
  await page.click('document.querySelector("button")');
  assert.deepEqual(commands, ['Runtime.evaluate', 'Runtime.evaluate', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent']);
  visible = false; commands.length = 0;
  await assert.rejects(page.click('document.querySelector("button")'), /遮挡/);
  assert.deepEqual(commands, ['Runtime.evaluate', 'Runtime.evaluate']);
});

test('图片通过浏览器文件入口上传，释放页面对象且保留原始顺序', async () => {
  const commands: { method: string; params: unknown }[] = [];
  const cdp = { send: async (method: string, params: { expression?: string }) => {
    commands.push({ method, params });
    if (params?.expression?.includes('const visible')) return { result: { value: null } };
    return method === 'Runtime.evaluate' ? { result: { objectId: 'input-object' } } : {};
  } } as unknown as PublishingCdp;
  const page = new PublishingPage(cdp, 'tab', 'session');
  await page.files('document.querySelector("input")', ['/mock/a.png', '/mock/b.png']);
  assert.deepEqual(commands[2], { method: 'DOM.setFileInputFiles', params: { files: ['/mock/a.png', '/mock/b.png'], objectId: 'input-object' } });
  assert.equal(commands[3]!.method, 'Runtime.releaseObject');
});

test('小红书适配器完整填写路径使用新页面，填写阶段零次发布，账号错配在上传前停止', async t => {
  const f = await fixture();
  const events: string[] = [];
  let accountId = f.task.accountId;
  const page = {
    targetId: 'new-owned-tab',
    assertSafe: async () => {},
    navigate: async (url: string) => { events.push(new URL(url).pathname); },
    closeOwnTab: async () => { events.push('close-account-probe'); },
    wait: async (expression: string) => expression.includes('const ids=new Set') ? accountId : expression.includes('__INITIAL_STATE__') ? { id: accountId, name: '测试账号' } : true,
    click: async (expression: string) => { events.push(expression.includes('上传图文') ? 'image-tab' : 'publish'); },
    files: async () => { events.push('upload'); },
    type: async () => { events.push('input'); },
    evaluate: async (expression: string) => expression.includes('creator:') ? { accountId, title: f.task.title, content: f.task.content, imageCount: 1, imageKeys: ['0'.repeat(64)], creator: true } : 0,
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

test('本地预检检查真实文件并生成摘要，不写发布记录或调用浏览器', async () => {
  const f = await fixture();
  const result = await inspectPublishingTask(f.task);
  assert.equal(result.images[0]!.bytes, 8);
  assert.equal(result.task.images[0], f.task.images[0]);
  assert.match(result.digest, /^[a-f0-9]{64}$/);
  assert.equal(result.images[0]!.sha256.length, 64);
  await assert.rejects(f.service.read('sample'), /ENOENT/);
  await assert.rejects(inspectPublishingTask({ ...f.task, images: [path.join(f.root, 'absent.png')] }), /图片文件无法读取/);
  await writeFile(f.task.images[0]!, '');
  await assert.rejects(inspectPublishingTask(f.task), /非空文件/);
});

test('等待上传时调用方修改原图片数组，不改变已经确认的任务快照', async () => {
  const f = await fixture();
  const original = f.task.images[0];
  const pending = f.service.prepare(f.task);
  f.task.images[0] = path.join(f.root, 'other.png');
  const record = await pending;
  assert.equal(record.task.images[0], original);
});

test('同域导航等待本次文档加载，不读取旧页就绪状态', async () => {
  let frameReads = 0;
  let documentReads = 0;
  const cdp = { send: async (method: string, params: { expression?: string }) => {
    if (method === 'Page.navigate') return { frameId: 'main', loaderId: 'new-document' };
    if (method === 'Page.getFrameTree') {
      frameReads++;
      return { frameTree: { frame: { id: 'main', loaderId: frameReads === 1 ? 'old-document' : 'new-document', url: 'https://creator.xiaohongshu.com/publish/publish' } } };
    }
    if (method === 'Runtime.evaluate') {
      if (params?.expression?.includes('const visible')) return { result: { value: null } };
      documentReads++;
      assert.equal(frameReads >= 2, true, '新文档加载前不得读取旧页并判为完成');
      return { result: { value: true } };
    }
    throw new Error(`unexpected ${method}`);
  } } as unknown as PublishingCdp;
  await new PublishingPage(cdp, 'tab', 'session').navigate('https://creator.xiaohongshu.com/publish/publish');
  assert.equal(frameReads, 2);
  assert.equal(documentReads, 1);
});

test('Codex 命令入口完成本地预检，并以非零退出码报告素材缺失', async () => {
  const f = await fixture();
  const taskFile = path.join(f.root, 'task.json');
  await writeFile(taskFile, JSON.stringify(f.task));
  const cwd = fileURLToPath(new URL('../../../', import.meta.url));
  const args = ['--import', 'tsx', 'scripts/browser-publish.ts', 'validate', '--task', taskFile];
  const valid = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 10_000 });
  assert.equal(valid.status, 0, valid.stderr);
  const result = JSON.parse(valid.stdout);
  assert.equal(result.status, 'valid-local-input');
  assert.equal(result.browserConnected, false);
  assert.equal(result.filesUploaded, false);
  assert.equal(result.images[0].bytes, 8);
  f.task.images[0] = path.join(f.root, 'absent.png');
  await writeFile(taskFile, JSON.stringify(f.task));
  const missing = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 10_000 });
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stderr).message, '图片文件无法读取，请核对本地路径和访问权限');
  await assert.rejects(f.service.read('sample'), /ENOENT/);
});

test('浏览器连接按编号分发乱序响应，错误与断线不泄漏远端正文', async t => {
  let socket: FakeSocket;
  const sent: { id: number; sessionId?: string }[] = [];
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    constructor() {
      super(); socket = this;
      queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); });
    }
    send(text: string) { sent.push(JSON.parse(text)); }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    respond(value: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })); }
  }
  const originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  t.after(() => { globalThis.WebSocket = originalWebSocket; });
  const cdp = await PublishingCdp.connect('ws://127.0.0.1:12345/devtools/browser/offline');
  const first = cdp.send('Runtime.evaluate', {}, 'session-one');
  const second = cdp.send('Page.getFrameTree', {}, 'session-two');
  assert.deepEqual(sent.map(item => item.sessionId), ['session-one', 'session-two']);
  socket!.respond({ id: sent[1]!.id, result: { value: 'second' } });
  socket!.respond({ id: sent[0]!.id, result: { value: 'first' } });
  assert.deepEqual(await Promise.all([first, second]), [{ value: 'first' }, { value: 'second' }]);
  const rejected = cdp.send('Runtime.evaluate');
  socket!.respond({ id: sent[2]!.id, error: { message: 'private-response' } });
  await assert.rejects(rejected, error => error instanceof Error && !error.message.includes('private-response'));
  const disconnected = cdp.send('Runtime.evaluate');
  socket!.close();
  await assert.rejects(disconnected, /连接中断/);
  cdp.close();
});

test('换任务编号和记录目录不能绕过统一内容登记，修改图片顺序会阻止提交', async () => {
  const f = await fixture();
  const record = await f.service.prepare(f.task);
  const another = new BrowserPublishingService(path.join(f.root, 'other-state'), f.adapter, f.ledger);
  await assert.rejects(another.prepare({ ...f.task, taskId: 'another', profileId: 'other-profile' }), /相同内容/);
  f.adapter.inspect = async () => ({ ...record.preview!, imageKeys: ['1'.repeat(64)] });
  await assert.rejects(f.service.submit('sample', record.digest), /图片顺序不一致/);
  assert.equal(f.clicks(), 0);
  assert.ok((await f.ledger.status(f.task.platform, f.task.accountId)).stop);
});
test('缺少明确的发布前确认时，准备不会调用浏览器', async () => {
  const f = await fixture(); let calls = 0;
  f.adapter.prepare = async () => { calls++; throw new Error('unexpected'); };
  await assert.rejects(f.service.prepare({ ...f.task, review: undefined }), /发布前检查/);
  assert.equal(calls, 0);
});
test('账号出现安全验证后，不换内容或环境继续尝试', async () => {
  const f = await fixture(); let calls = 0;
  f.adapter.prepare = async () => { calls++; throw new PublishingSafetyStop('challenge'); };
  await assert.rejects(f.service.prepare(f.task), /安全验证/);
  await assert.rejects(f.service.prepare({ ...f.task, taskId: 'next', content: '不同内容', profileId: 'different' }), /暂停/);
  assert.equal(calls, 1);
});
test('复制已准备记录到另一目录也不能提交，旧记录缺少账本归属时拒绝', async () => {
  const f = await fixture();
  const record = await f.service.prepare(f.task), other = path.join(f.root, 'copy');
  await mkdir(other);
  await writeFile(path.join(other, 'sample.json'), await readFile(path.join(f.root, 'sample.json')));
  await assert.rejects(new BrowserPublishingService(other, f.adapter, f.ledger).submit('sample', record.digest), /归属不符/);
  const legacy = { ...record, attemptId: undefined, contentKey: undefined };
  await writeFile(path.join(f.root, 'sample.json'), JSON.stringify(legacy));
  await assert.rejects(f.service.submit('sample', record.digest), /未登记/);
  assert.equal(f.clicks(), 0);
});
test('提交账本已登记而本地落盘失败时，重开不能再次点击', async t => {
  const f = await fixture();
  const record = await f.service.prepare(f.task);
  const internal = f.service as unknown as { save(value: {status:string}): Promise<void> };
  const save = internal.save.bind(f.service);
  t.mock.method(internal, 'save', async (value: {status:string}) => { if (value.status === 'submitting') throw new Error('disk unavailable'); return save(value); });
  await assert.rejects(f.service.submit('sample', record.digest), /disk unavailable/);
  const reopened = new BrowserPublishingService(f.root, f.adapter, f.ledger);
  await assert.rejects(reopened.submit('sample', record.digest), /统一账本/);
  assert.equal((await reopened.verify('sample')).status, 'unknown');
  assert.equal(f.clicks(), 0);
});
test('同账号旧作品的标题或正文不符，也不能当作本次发布成功', async () => {
  const f = await fixture();
  const record = await f.service.prepare(f.task);
  f.adapter.verify = async () => ({ status: 'published', source: 'public-note', postId: 'b'.repeat(24), url: 'https://www.xiaohongshu.com/explore/' + 'b'.repeat(24), accountId: f.task.accountId, title: '旧作品', content: f.task.content, imageCount: 1, imageHashes: [imageHash] });
  assert.equal((await f.service.submit('sample', record.digest)).status, 'unknown');
});

test('预览即使有正确数量和合法摘要，字节不符也不能完成准备', async () => {
  const f=await fixture(), original=f.adapter.prepare;
  f.adapter.prepare=async task=>({...await original(task),imageKeys:['f'.repeat(64)]});
  await assert.rejects(f.service.prepare(f.task),/图片顺序不一致/);
  assert.equal(f.clicks(),0);
});
test('文字和数量一致的旧作品、错误图片及缺失创建回执均不能报成功', async () => {
  for(const scenario of ['old-id','wrong-bytes','no-receipt'] as const) {
    const f=await fixture();
    if(scenario==='no-receipt')f.adapter.submit=async()=>{};
    const id=(scenario==='old-id'?'b':'a').repeat(24);
    f.adapter.verify=async()=>({status:'published',source:'public-note',postId:id,url:`https://www.xiaohongshu.com/explore/${id}`,accountId:f.task.accountId,title:f.task.title,content:f.task.content,imageCount:1,imageHashes:[scenario==='wrong-bytes'?'f'.repeat(64):imageHash]});
    const record=await f.service.prepare(f.task);
    assert.equal((await f.service.submit('sample',record.digest)).status,'unknown',scenario);
    await assert.rejects(f.service.submit('sample',record.digest),/不可再次提交/);
  }
});
test('创建响应观察只识别当前正文的新建请求，编辑和未知协议不取回执', async () => {
  const f=await fixture();
  const request={url:'https://edith.xiaohongshu.com/web_api/sns/v2/note',method:'POST',postData:JSON.stringify({common:{note_id:'',title:f.task.title,desc:f.task.content}})};
  assert.equal(matchesPublishingCreateRequest(request,f.task),true);
  assert.equal(matchesPublishingCreateRequest({...request,postData:JSON.stringify({common:{note_id:'old',title:f.task.title,desc:f.task.content}})},f.task),false);
  assert.equal(matchesPublishingCreateRequest({...request,url:'https://unknown.example/web_api/sns/v2/note'},f.task),false);
  assert.equal(matchesPublishingCreateRequest(request,{...f.task,content:'不同内容'}),false);
  assert.equal(publishingCreateReceipt(JSON.stringify({success:false,code:0,data:{note_id:'a'.repeat(24)}}),'request'),undefined);
  assert.deepEqual(publishingCreateReceipt(JSON.stringify({success:true,code:0,data:{note_id:'a'.repeat(24)}}),'request'),{source:'observed-create-response',postId:'a'.repeat(24),requestId:'request'});
});
test('实际适配器只在点击后读取匹配请求的完成响应，不构造平台发布请求', async () => {
  const f=await fixture();let listener:(method:string,params:any)=>void=()=>{}, removed=false;
  const methods:string[]=[];
  const page={
    targetId:'tab-test',assertSafe:async()=>{},
    evaluate:async()=>({accountId:f.task.accountId,title:f.task.title,content:f.task.content,imageCount:1,imageKeys:[imageHash],creator:true}),
    send:async(method:string)=>{methods.push(method);return method==='Network.getResponseBody'?{body:JSON.stringify({success:true,code:0,data:{note_id:'a'.repeat(24)}}),base64Encoded:false}:{};},
    observe:(value:typeof listener)=>{listener=value;return()=>{removed=true;};},
    click:async()=>{
      listener('Network.requestWillBeSent',{requestId:'create-1',request:{url:'https://edith.xiaohongshu.com/web_api/sns/v2/note',method:'POST',postData:JSON.stringify({common:{note_id:'',title:f.task.title,desc:f.task.content}})}});
      listener('Network.responseReceived',{requestId:'unrelated',response:{status:200}});
      listener('Network.loadingFinished',{requestId:'unrelated'});
      listener('Network.responseReceived',{requestId:'create-1',response:{status:200}});
      listener('Network.loadingFinished',{requestId:'create-1'});
    }
  };
  const adapter=new XiaohongshuPublishingAdapter({} as BitBrowserClient);
  (adapter as any).connect=async()=>({page:async()=>page});
  const receipt=await adapter.submit(f.task,await f.adapter.prepare(f.task));
  assert.equal(receipt?.source === 'observed-create-response' && receipt.requestId,'create-1');
  assert.deepEqual(methods,['Network.enable','Network.getResponseBody']);
  assert.equal(removed,true);
});

test('准备失败可经人工解除暂停后重填原任务；提交后的任务不能借此重发', async () => {
  const f = await fixture(), original = f.adapter.prepare;
  f.adapter.prepare = async () => { throw new Error('准备阶段断线'); };
  await assert.rejects(f.service.prepare(f.task), /准备阶段/);
  const record = await f.service.read(f.task.taskId);
  await assert.rejects(f.service.retryPreparation(f.task.taskId, record.digest), /暂停/);
  const state = await f.ledger.status(f.task.platform, f.task.accountId);
  await f.ledger.acknowledge(f.task.platform, f.task.accountId, state.digest, '已确认原任务从未点击发布');
  f.adapter.prepare = original;
  assert.equal((await f.service.retryPreparation(f.task.taskId, record.digest)).status, 'prepared');
  await f.service.submit(f.task.taskId, record.digest);
  await assert.rejects(f.service.retryPreparation(f.task.taskId, record.digest), /已进入提交/);
  assert.equal(f.clicks(), 1);
});
