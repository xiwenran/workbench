import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { OperationsFeedbackService } from '../../../packages/core/src/operations-feedback.js';
import { createOperationsFeedbackRouter } from './operations-feedback.js';
import { withLocalHttp } from '../test-http.js';

async function fixture(yixiaoer?: ConstructorParameters<typeof OperationsFeedbackService>[0]['yixiaoer']) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'feedback-route-'));
  await Promise.all(['owned', 'other'].map(id => mkdir(path.join(root, id))));
  const service = new OperationsFeedbackService({ yixiaoer, projectPath: async id => {
    if (!['owned', 'other'].includes(id)) throw new Error('项目不存在');
    return path.join(root, id);
  } });
  const app = withLocalHttp(new Hono().route('/api', createOperationsFeedbackRouter(service, { port: 1234, sessionToken: 'synthetic-session' })), 1234);
  const base = 'http://127.0.0.1:1234/api/operations-feedback/projects/';
  const headers = { 'x-tuyan-session': 'synthetic-session', 'content-type': 'application/json' };
  const post = (suffix: string, body: unknown, project = 'owned') => app.request(base + project + suffix, { method: 'POST', headers, body: JSON.stringify(body) });
  return { service, app, base, headers, post };
}

test('平台历史路由保持本机授权，按项目账号过滤，拒绝混入别的账号且不写快照',async()=>{
  let foreign=false;const inputs:unknown[]=[];
  const {app,base,post,service}=await fixture({fetchContents:async()=>{throw Error('unused');},fetchIncrements:async input=>{inputs.push(input);return {startDate:input.startDate,endDate:input.endDate,observedAt:'2026-10-26T00:00:00Z',accounts:[{id:foreign?'outside':'owned',name:'甲'}],points:[{date:'2026-10-19',views:4,likes:null,saves:null,comments:null,followers:null,publications:null}]};}});
  const account=await service.addAccount('owned',{platform:'xhs',platformAccountId:'owned',name:'甲'});
  const input={platform:'xhs',accountId:account.id,startDate:'2026-10-19',endDate:'2026-10-25'};
  assert.equal((await app.request(base+'owned/platform-trend',{method:'POST',body:JSON.stringify(input)})).status,401);
  assert.equal((await post('/platform-trend',{...input,url:'https://other.example'})).status,400);
  assert.equal((await post('/platform-trend',input,'other')).status,400);
  assert.equal((await post('/platform-trend',input)).status,200);
  assert.deepEqual(inputs.map(({signal,...query}:any)=>{assert.ok(signal instanceof AbortSignal);return query;}),[{platform:'xhs',startDate:'2026-10-19',endDate:'2026-10-25'}]);
  foreign=true;const bad=await post('/platform-trend',input);assert.equal(bad.status,400);assert.match((await bad.json()).error,/账号/);
  assert.equal((await service.view('owned')).snapshotCount,0);
});

test('项目账号子集用平台ID解析真实名称后查询，别名不传上游，缺失指标不补零',async()=>{
  const calls:string[]=[];
  const names=[{id:'a',name:'平台甲'},{id:'b',name:'平台乙'},{id:'c',name:'项目外账号'}];
  let ambiguous=false;
  const {post,service}=await fixture({fetchContents:async()=>{throw Error('unused');},fetchIncrements:async input=>{
    calls.push(input.accountName??'全部');const selected=names.filter(a=>a.name===input.accountName);
    return {startDate:input.startDate,endDate:input.endDate,observedAt:'2026-10-26T00:00:00Z',accounts:input.accountName?(ambiguous?names:selected):names,points:[{date:'2026-10-19',views:input.accountName==='平台甲'?10:input.accountName==='平台乙'?20:999,likes:input.accountName==='平台甲'?0:null,saves:0,comments:0,followers:0,publications:0}]};
  }});
  const a=await service.addAccount('owned',{platform:'xhs',platformAccountId:'a',name:'本地别名甲'});
  const b=await service.addAccount('owned',{platform:'xhs',platformAccountId:'b',name:'本地别名乙'});
  const douyin=await service.addAccount('owned',{platform:'douyin',platformAccountId:'d',name:'抖音账号'});
  const input={platform:'xhs',startDate:'2026-10-19',endDate:'2026-10-25'};
  const single=await post('/platform-trend',{...input,accountId:a.id});assert.equal(single.status,200);assert.equal((await single.json()).points[0].views,10);
  assert.deepEqual(calls,['全部','平台甲']);calls.length=0;
  for (const accountIds of [[a.id, 'foreign'], [a.id, douyin.id], [a.id, a.id], [4]]) {
    assert.equal((await post('/platform-trend',{...input, accountIds})).status,400);
  }
  assert.equal((await post('/platform-trend',{...input, accountId:a.id, accountIds:[a.id]})).status,400);
  assert.deepEqual(calls,[]);
  const all=await post('/platform-trend',{...input,accountIds:[b.id,a.id]});assert.equal(all.status,200);const result=await all.json();
  assert.deepEqual(result.accounts.map((a:any)=>a.id),['a','b']);assert.equal(result.points[0].views,30);assert.equal(result.points[0].likes,null);assert.equal(result.points[0].saves,0);
  assert.deepEqual(calls,['全部','平台甲','平台乙']);ambiguous=true;
  const rejected=await post('/platform-trend',input);assert.equal(rejected.status,400);assert.match((await rejected.json()).error,/归属|范围|同名/);
  assert.equal((await service.view('owned')).snapshotCount,0);
});

test('平台趋势共享相同账号集合的请求，取消一个读取者后仍可完成另一读取', async () => {
  const names = [{id:'a',name:'平台甲'},{id:'b',name:'平台乙'}];
  let calls = 0;
  let resolveStart!: (signal: AbortSignal) => void;
  let finish!: () => void;
  let observed!: AbortSignal;
  let started = new Promise<AbortSignal>(resolve => { resolveStart = resolve; });
  const { app, base, headers, service } = await fixture({ fetchContents: async () => { throw Error('unused'); }, fetchIncrements: async input => {
    calls++;
    observed = input.signal!;
    await new Promise<void>(resolve => {
      finish = resolve;
      observed.addEventListener('abort', resolve as () => void, { once: true });
      resolveStart(observed);
    });
    return { startDate: input.startDate, endDate: input.endDate, observedAt: '2026-10-26T00:00:00Z', accounts: names, points: [] };
  } });
  const a = await service.addAccount('owned', { platform: 'xhs', platformAccountId: 'a', name: '甲' });
  const b = await service.addAccount('owned', { platform: 'xhs', platformAccountId: 'b', name: '乙' });
  const query = { platform: 'xhs', startDate: '2026-10-19', endDate: '2026-10-25' };
  const request = (accountIds: string[], signal?: AbortSignal) => app.request(base + 'owned/platform-trend', { method: 'POST', headers, body: JSON.stringify({ ...query, accountIds }), signal });
  const controller = new AbortController();
  const cancelled = request([a.id, b.id], controller.signal);
  await started;
  const completed = request([b.id, a.id]);
  await new Promise(resolve => setTimeout(resolve, 80));
  controller.abort();
  assert.match((await (await cancelled).json()).error, /取消/);
  assert.equal(observed.aborted, false);
  finish();
  assert.equal((await completed).status, 200);
  assert.equal(calls, 1);

  const options = { port: 0, sessionToken: headers['x-tuyan-session'] };
  const router = createOperationsFeedbackRouter(service, options);
  const listener = serve({ fetch: router.fetch, port: 0, hostname:'127.0.0.1' }) as Server;
  try {
    if (!listener.listening) await new Promise<void>((resolve, reject) => {
      listener.once('listening', resolve);
      listener.once('error', reject);
    });
    const address = listener.address();
    assert.ok(address && typeof address !== 'string');
    options.port = address.port;
    const only = new AbortController();
    started = new Promise(resolve => { resolveStart = resolve; });
    const stopped = fetch(`http://127.0.0.1:${address.port}/operations-feedback/projects/owned/platform-trend`, { method:'POST', headers, signal:only.signal, body:JSON.stringify({ ...query, accountIds:[] }) });
    const rejected = assert.rejects(stopped, { name:'AbortError' });
    const remote = await started;
    const aborted = new Promise<void>(resolve => remote.addEventListener('abort', () => resolve(), { once:true }));
    only.abort();
    await rejected;
    await aborted;
    assert.equal(remote.aborted, true);
    assert.equal(calls, 2);
  } finally {
    service.dispose();
    await new Promise<void>((resolve, reject) => {
      listener.close(error => error ? reject(error) : resolve());
      listener.closeAllConnections();
    });
  }
});

test('平台趋势总时限覆盖概览及后续账号查询，到期中止上游', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const names = [{id:'a',name:'平台甲'},{id:'outside',name:'项目外账号'}];
  let resolveStart!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>(resolve => { resolveStart = resolve; });
  const { post, service } = await fixture({ fetchContents: async () => { throw Error('unused'); }, fetchIncrements: async input => {
    if (!input.accountName) {
      context.mock.timers.tick(20_000);
      return { startDate: input.startDate, endDate: input.endDate, observedAt: '2026-10-26T00:00:00Z', accounts: names, points: [] };
    }
    resolveStart(input.signal!);
    return new Promise((_resolve, reject) => input.signal!.addEventListener('abort', () => reject(input.signal!.reason), { once: true }));
  } });
  await service.addAccount('owned', { platform: 'xhs', platformAccountId: 'a', name: '甲' });
  const request = post('/platform-trend', { platform: 'xhs', startDate: '2026-10-19', endDate: '2026-10-25' });
  const signal = await started;
  context.mock.timers.tick(4_999);
  assert.equal(signal.aborted, false);
  context.mock.timers.tick(1);
  const result = await request;
  assert.match((await result.json()).error, /趋势读取超时/);
  assert.equal(signal.aborted, true);
});

test('选题归类路由使用同一授权并拒绝非布尔重试参数', async () => {
  const { app, base, post, service } = await fixture();
  const suffix = '/topics/classify';
  assert.equal((await app.request(base + 'owned' + suffix, { method:'POST', body:'{}' })).status,401);
  for (const body of [{ retry:'true' }, { retry:null }, { projectId:'other' }, []]) {
    assert.equal((await post(suffix, body)).status,400);
  }
  const response = await post(suffix, {});
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(), (await service.view('owned')).topicClassification);
});

test('运营反馈读写要求本机会话和同源，拒绝未知参数且不写入账号', async () => {
  const { app, base, headers, post, service } = await fixture();
  const account = { platform: 'xhs', name: '本人账号', platformAccountId: 'owned-account' };
  assert.equal((await app.request(base + 'owned')).status, 401);
  assert.equal((await app.request(base + 'owned', { headers: { ...headers, origin: 'https://other.example' } })).status, 403);
  assert.equal((await app.request(base + 'owned/accounts', { method: 'POST', headers: { ...headers, 'sec-fetch-site': 'cross-site' }, body: JSON.stringify(account) })).status, 403);
  for (const [suffix, body] of [
    ['/accounts', { ...account, projectId: 'other' }],
    ['/publications', { accountId: 'a', platformPostId: 'p', title: '作品', output: '/outside' }],
    ['/inspect', { text: 'id,likes\n1,0', format: 'csv', command: 'arbitrary' }],
    ['/preview', { accountId: 'a', mapping: {}, extra: true }],
    ['/confirm', { token: 't', confirmed: true, projectId: 'other' }],
    ['/source-check', { source: 'yixiaoer', install: true }],
    ['/yixiaoer/fetch', { accountId: 'a', url: 'https://other.example' }],
    ['/yixiaoer/preview', { token: 't', mapping: {}, confirmedCumulative: true, basis: 'lifetime', projectId: 'other' }],
    ['/bitbrowser/fetch', { accountId: 'a', url: 'http://127.0.0.1:1234' }],
    ['/bitbrowser/preview', { token: 't', mapping: {}, confirmedCumulative: true, basis: 'lifetime', source: 'yixiaoer' }],
    ['/schedule', { accountId: 'a', enabled: true, intervalHours: 24, command: 'unexpected' }],
    ['/collect', { accountId: 'a', output: '/outside' }],
  ] as const) assert.equal((await post(suffix, body)).status, 400, suffix);
  assert.deepEqual((await service.view('owned')).accounts, []);
  const response = await post('/accounts', account);
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal((await response.json()).name, '本人账号');
});

test('比特取数与预览路由复用本机会话边界，仅向核心传当前账号及累计确认', async () => {
  const calls: unknown[][] = [];
  const service = {
    fetchBitbrowser: async (...args: unknown[]) => { calls.push(['fetch', ...args]); return { token: 'bit-token', source: 'bitbrowser' }; },
    previewBitbrowser: async (...args: unknown[]) => { calls.push(['preview', ...args]); return { token: 'preview-token', source: 'bitbrowser' }; },
  } as unknown as OperationsFeedbackService;
  const app = withLocalHttp(new Hono().route('/api', createOperationsFeedbackRouter(service, { port: 1234, sessionToken: 'bit-session' })), 1234);
  const base = 'http://127.0.0.1:1234/api/operations-feedback/projects/project-one/bitbrowser';
  const headers = { 'x-tuyan-session': 'bit-session', 'content-type': 'application/json' };
  const post = (path: string, body: object, extra: Record<string,string> = {}) => app.request(base + path, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  assert.equal((await app.request(base + '/fetch', { method: 'POST', body: JSON.stringify({ accountId: 'owned' }) })).status, 401);
  assert.equal((await post('/fetch', { accountId: 'owned' }, { origin: 'https://outside.example' })).status, 403);
  assert.equal((await post('/fetch', { accountId: 'owned', connectionId: 'untrusted' })).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await post('/fetch', { accountId: 'owned' })).status, 200);
  const body = { token: 'bit-token', mapping: { postId: 'note' }, basis: 'lifetime', confirmedCumulative: true };
  assert.equal((await post('/preview', body)).status, 200);
  assert.deepEqual(calls, [['fetch','project-one','owned'],['preview','project-one',body]]);
});

test('CSV 与 JSON 经预览和明确确认才写入，token 绑定项目且只使用一次', async () => {
  const { post, service } = await fixture();
  const account = await (await post('/accounts', { platform: 'xhs', name: '本人账号', platformAccountId: 'owned-account' })).json();
  for (const format of ['csv', 'json'] as const) {
    const text = format === 'csv' ? 'id,title,likes\n100,第一篇,0' : JSON.stringify([{ id: '101', title: '第二篇', likes: null }]);
    const inspect = await post('/inspect', { text, format });
    assert.equal(inspect.status, 200);
    assert.equal((await inspect.json()).rowCount, 1);
    const before = (await service.view('owned')).snapshotCount;
    const response = await post('/preview', { accountId: account.id, fileName: `数据.${format}`, text, format, mapping: { postId: 'id', title: 'title', likes: 'likes' }, observedAt: '2026-10-23T12:00:00+08:00', basis: 'lifetime' });
    assert.equal(response.status, 200);
    const preview = await response.json();
    assert.equal((await service.view('owned')).snapshotCount, before);
    for (const confirmed of [undefined, false, 'true']) assert.equal((await post('/confirm', { token: preview.token, confirmed })).status, 400);
    assert.equal((await post('/confirm', { token: preview.token, confirmed: true }, 'other')).status, 400);
    assert.equal((await service.view('other')).snapshotCount, 0);
    assert.equal((await service.view('owned')).snapshotCount, before);
    assert.equal((await post('/confirm', { token: preview.token, confirmed: true })).status, 200);
    assert.equal((await service.view('owned')).snapshotCount, before + 1);
    assert.equal((await post('/confirm', { token: preview.token, confirmed: true })).status, 400);
  }
  const view = await service.view('owned');
  assert.equal(view.publications[0]!.latest!.metrics.likes.value, 0);
  assert.equal(view.publications[1]!.latest!.metrics.likes.value, null);
});

test('来源检查仅报告环境可用，不取得作品数据或改写反馈', async context => {
  const { post, service } = await fixture();
  const requests: string[] = [];
  context.mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
    requests.push(String(input));
    assert.equal(init?.method, 'POST');
    return new Response('{"success":true}', { status: 200 });
  });
  const response = await post('/source-check', { source: 'bitbrowser', url: 'http://127.0.0.1:54345' });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.state, 'reachable');
  assert.equal(result.dataVerified, false);
  assert.match(result.message, /尚未验证/);
  assert.deepEqual(requests, ['http://127.0.0.1:54345/health']);
  assert.equal((await service.view('owned')).snapshotCount, 0);
  assert.equal((await post('/source-check', { source: 'bitbrowser', url: 'https://external.example' })).status, 400);
  assert.equal(requests.length, 1);
});
