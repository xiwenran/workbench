import test from 'node:test';
import assert from 'node:assert/strict';
import { YixiaoerFeedbackClient } from './operations-feedback-yixiaoer.js';
import { parseFeedbackImport } from './operations-feedback-import.js';
import {parsePlatformTrend} from './operations-feedback-platform-trend.js';

test('账号增量沿用CLI官方接口和北京时间日期，缺失保留为空，异常不泄露连接信息',async()=>{
  const input={platform:'xhs' as const,startDate:'2026-10-19',endDate:'2026-10-25'};
  const data={accounts:[{platformAccountId:'a',platformAccountName:'甲'}],trends:[{date:'2026-10-19',playTotal:0,likesTotal:2,fansTotal:-1}]};
  const client=new YixiaoerFeedbackClient({credentials,fetch:fetcher(async(url,init)=>{
    assert.equal(url.origin+url.pathname,'https://www.yixiaoer.cn/api/overview/incremental');
    assert.equal(url.searchParams.get('startTime'),String(Date.parse('2026-10-19T00:00:00+08:00')));
    assert.equal(url.searchParams.get('endTime'),String(Date.parse('2026-10-25T23:59:59.999+08:00')));
    assert.equal(new Headers(init.headers).get('x-client'),'web');assert.equal(init.redirect,'error');
    return response({data});
  })});
  const result=await client.fetchIncrements(input);assert.equal(result.points[0]!.views,0);assert.equal(result.points[0]!.saves,null);assert.equal(result.points[0]!.followers,-1);
  assert.throws(()=>parsePlatformTrend({...data,trends:[...data.trends,...data.trends]},input),/重复/);
  assert.throws(()=>parsePlatformTrend(data,{...input,startDate:'2026-02-30'}),/日期/);
  const failing=new YixiaoerFeedbackClient({credentials,fetch:fetcher(async()=>{throw new Error('synthetic-private-key');})});
  await assert.rejects(failing.fetchIncrements(input),error=>!String(error).includes('synthetic-private-key'));
});

test('平台趋势区分授权、权限、频率、网络及格式错误，取消传给请求且不回显原因', async () => {
  const input = { platform:'xhs' as const, startDate:'2026-10-19', endDate:'2026-10-25' };
  for (const [status, message] of [[401, /授权.*401/], [403, /拒绝访问.*403/], [429, /频繁.*429/]] as const) {
    const client = new YixiaoerFeedbackClient({ credentials, fetch:fetcher(async () => new Response('synthetic-private-key', { status })) });
    await assert.rejects(client.fetchIncrements(input), error => {
      assert.match(String(error), message);
      assert.doesNotMatch(String(error), /synthetic-private-key/);
      return true;
    });
  }
  for (const [retrieve, message] of [
    [async () => { throw new Error('synthetic-private-key'); }, /网络请求失败/],
    [async () => new Response('synthetic-private-key'), /数据格式/],
    [async () => response({data:{private:'synthetic-private-key'}}), /字段.*识别/]
  ] as const) {
    const client = new YixiaoerFeedbackClient({ credentials, fetch:fetcher(retrieve) });
    await assert.rejects(client.fetchIncrements(input), error => {
      assert.match(String(error), message);
      assert.doesNotMatch(String(error), /synthetic-private-key/);
      return true;
    });
  }
  let resolveStart!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>(resolve => { resolveStart = resolve; });
  const controller = new AbortController();
  const client = new YixiaoerFeedbackClient({ credentials, fetch:fetcher(async (_url, init) => {
    resolveStart(init.signal!);
    return new Promise(() => undefined);
  }) });
  const pending = client.fetchIncrements({ ...input, signal:controller.signal });
  const remoteSignal = await started;
  controller.abort(new Error('synthetic-private-key'));
  await assert.rejects(pending, /查询已取消/);
  assert.equal(remoteSignal.aborted, true);
});

const credentials = async () => ({ teamId: 'team', clientId: '', apiKey: 'synthetic-private-key' });
const input = { platform: 'xhs' as const, platformAccountId: 'account' };
const row = (id: number) => ({ platformAccountId: 'account', id: String(id), contentData: { great: 0, read: null }, updatedAt: 123 });
const response = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
const fetcher = (fn: (url: URL, init: RequestInit) => Promise<Response>) => ((url: URL, init: RequestInit) => fn(new URL(String(url)), init)) as typeof fetch;

test('缺失配置或凭据读取失败时不发请求且错误去敏', async () => {
  let calls = 0;
  for (const load of [async () => ({ teamId: 'team', clientId: '', apiKey: null }), async () => ({ teamId: '', clientId: '', apiKey: 'key' }), async () => { throw new Error('synthetic-private-key'); }]) {
    const client = new YixiaoerFeedbackClient({ credentials: load, fetch: fetcher(async () => { calls++; return response({ data: [] }); }) });
    await assert.rejects(client.fetchContents(input), error => {
      assert.match(String(error), /现有设置.*知发/); assert.doesNotMatch(String(error), /synthetic-private-key/); return true;
    });
  }
  assert.equal(calls, 0);
});

test('固定官方主机GET、不跟跳转，分页扁平化保留零缺失与更新时间原值', async () => {
  const requests: URL[] = [];
  const started = Date.now();
  const client = new YixiaoerFeedbackClient({ credentials, fetch: fetcher(async (url, init) => {
    requests.push(url);
    assert.equal(url.origin + url.pathname, 'https://www.yixiaoer.cn/api/contents/overviews');
    assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'error'); assert.ok(init.signal instanceof AbortSignal);
    assert.equal(new Headers(init.headers).get('authorization'), 'synthetic-private-key');
    assert.equal(url.searchParams.get('platform'), '小红书'); assert.equal(url.searchParams.get('platformAccountId'), 'account');
    assert.equal(url.searchParams.get('size'), '100'); assert.equal(url.searchParams.has('teamId'), false); assert.equal(url.searchParams.has('clientId'), false);
    const page = Number(url.searchParams.get('page'));
    return page === 1 ? response({ statusCode: 0, data: { data: Array.from({ length: 100 }, (_, n) => row(n)) } }) : response({ data: [row(100)] });
  }) });
  const result = await client.fetchContents(input), rows = JSON.parse(result.text);
  assert.equal(requests.length, 2); assert.equal(rows.length, 101);
  assert.deepEqual(rows[0], { platformAccountId: 'account', id: '0', 'contentData.great': 0, 'contentData.read': null, updatedAt: 123 });
  assert.equal(Object.hasOwn(rows[0], 'contentData.collect'), false);
  assert.ok(Date.parse(result.observedAt) >= started); assert.ok(Date.parse(result.observedAt) <= Date.now());
  assert.match(result.coverage, /当前.*范围|未验证全部历史/); assert.doesNotMatch(JSON.stringify(result), /synthetic-private-key/);
});

test('空页是有效空数据，未知结构与账号缺失或不一致均拒绝', async () => {
  const empty = new YixiaoerFeedbackClient({ credentials, fetch: fetcher(async url => {
    assert.equal(url.searchParams.get('platform'), '抖音'); return response({ data: { data: [] } });
  }) });
  assert.equal((await empty.fetchContents({ ...input, platform: 'douyin' })).text, '[]');
  for (const raw of [{}, { data: { list: [] } }, { data: null }, { data: [null] }, { data: [{ id: 'missing' }] }, { data: [{ ...row(1), platformAccountId: 'other' }] }, { statusCode: 401, message: 'synthetic-private-key', data: [] }]) {
    const client = new YixiaoerFeedbackClient({ credentials, fetch: fetcher(async () => response(raw)) });
    await assert.rejects(client.fetchContents(input), error => { assert.doesNotMatch(String(error), /synthetic-private-key/); return true; });
  }
});

test('重复分页及十个满页拒绝返回部分结果', async () => {
  let calls = 0;
  const repeated = new YixiaoerFeedbackClient({ credentials, fetch: fetcher(async () => {
    calls++; const rows = Array.from({ length: 100 }, (_, n) => row(n)); return response({ data: calls === 1 ? rows : rows.reverse() });
  }) });
  await assert.rejects(repeated.fetchContents(input), /重复分页/); assert.equal(calls, 2);
  calls = 0;
  const capped = new YixiaoerFeedbackClient({ credentials, fetch: fetcher(async () => response({ data: Array.from({ length: 100 }, (_, n) => row(calls * 100 + n)), marker: calls++ })) });
  await assert.rejects(capped.fetchContents(input), /10 个满页.*未保存部分结果/); assert.equal(calls, 10);
});

test('字段和响应容量有界，路径冲突不被静默转换', async () => {
  for (const [raw, pattern] of [
    [{ data: [{ ...row(1), ...Object.fromEntries(Array.from({ length: 100 }, (_, n) => [`field${n}`, n])) }] }, /100 列/],
    [{ data: [{ ...row(1), 'contentData.great': 4 }] }, /路径冲突/],
    [{ data: Array.from({ length: 101 }, (_, n) => row(n)) }, /单页作品数量/],
  ] as const) {
    const client = new YixiaoerFeedbackClient({ credentials, fetch: fetcher(async () => response(raw)) });
    await assert.rejects(client.fetchContents(input), pattern);
  }
  const large = new YixiaoerFeedbackClient({ credentials, fetch: fetcher(async () => new Response('a'.repeat(2_000_001))) });
  await assert.rejects(large.fetchContents(input), /超过 2 MB/);
});

test('网络HTTP及无效JSON错误均不回显原始错误或凭据', async () => {
  for (const reply of [async () => { throw new Error('synthetic-private-key remote failure'); }, async () => new Response('synthetic-private-key', { status: 403 }), async () => new Response('synthetic-private-key')]) {
    const client = new YixiaoerFeedbackClient({ credentials, fetch: fetcher(reply) });
    await assert.rejects(client.fetchContents(input), error => { assert.match(String(error), /蚁小二/); assert.doesNotMatch(String(error), /synthetic-private-key|remote failure/); return true; });
  }
});

test('官方业务成功码为数值零，非数值按官方客户端透传，数值200仍是业务失败', async () => {
  for (const statusCode of [0, null, '0', '200']) {
    const client = new YixiaoerFeedbackClient({ credentials, fetch: fetcher(async () => response({ statusCode, data: [row(1)] })) });
    assert.equal(JSON.parse((await client.fetchContents(input)).text).length, 1);
  }
  for (const [statusCode, message] of [[1, /未能完成作品指标查询/], [200, /未能完成作品指标查询/], [401, /授权.*401/], [403, /拒绝访问.*403/], [429, /频繁.*429/]] as const) {
    const client = new YixiaoerFeedbackClient({ credentials, fetch: fetcher(async () => response({ statusCode, message: 'synthetic-private-key', data: [row(1)] })) });
    await assert.rejects(client.fetchContents(input), error => { assert.match(String(error), message); assert.doesNotMatch(String(error), /synthetic-private-key/); return true; });
  }
});

test('封面标签和嵌套数组保留为JSON文本，映射为指标时拒绝误算', async () => {
  const original = { ...row(1), covers: [{ url: 'https://example.com/cover.png' }], tags: ['标签', '第二项'], empty: [], contentData: { great: 0, samples: [1, 2] } };
  const client = new YixiaoerFeedbackClient({ credentials, fetch: fetcher(async () => response({ data: [original] })) });
  const result = await client.fetchContents(input), flat = JSON.parse(result.text)[0];
  assert.deepEqual(JSON.parse(flat.covers), original.covers);
  assert.deepEqual(JSON.parse(flat.tags), original.tags);
  assert.equal(flat.empty, '[]');
  assert.equal(flat['contentData.samples'], '[1,2]');
  assert.equal(flat['contentData.great'], 0);
  assert.throws(() => parseFeedbackImport({ text: result.text, fileName: result.fileName, format: 'json', observedAt: result.observedAt, basis: 'lifetime', mapping: { postId: 'id', likes: 'contentData.samples' } }), /非负数字/);
});

test('外部取消信号与超时组合并中止在途读取，取消原因不回显', async () => {
  const controller = new AbortController();
  let received!: AbortSignal;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const client = new YixiaoerFeedbackClient({ credentials, fetch: fetcher(async (_url, init) => {
    received = init.signal!;
    assert.notEqual(received, controller.signal);
    entered();
    return new Promise((_resolve, reject) => received.addEventListener('abort', () => reject(received.reason), { once: true }));
  }) });
  const pending = client.fetchContents({ ...input, signal: controller.signal });
  const rejected = assert.rejects(pending, error => { assert.match(String(error), /查询已取消/); assert.doesNotMatch(String(error), /synthetic-private-key/); return true; });
  await started;
  controller.abort(new Error('synthetic-private-key'));
  await rejected;
  assert.equal(received.aborted, true);
  let calls = 0;
  const canceled = new YixiaoerFeedbackClient({ credentials, fetch: fetcher(async () => { calls++; return response({ data: [] }); }) });
  await assert.rejects(canceled.fetchContents({ ...input, signal: controller.signal }), /查询已取消/);
  assert.equal(calls, 0);
});

test('来源发布时间按显式北京时间转UTC跨日且保留原文，非法日历日期保持未知', async () => {
  const original = [
    { platformAccountId:'account', contentData:{id:'100',date:'2026-10-23 00:15:00',great:0} },
    { platformAccountId:'account', contentData:{id:'101',date:'2026-10-23 23:59:59',great:1} },
    { platformAccountId:'account', contentData:{id:'102',date:'2026-02-29 12:00:00',great:2} },
    { platformAccountId:'account', contentData:{id:'103',date:'2026-02-30 12:00:00',great:3} },
    { platformAccountId:'account', contentData:{id:'104',date:'2024-02-29 00:00:00',great:4} },
    { platformAccountId:'account', contentData:{id:'105',date:'2026-10-23 24:00:00',great:5} },
    { platformAccountId:'account', contentData:{id:'106',date:null,great:6} },
  ];
  const client = new YixiaoerFeedbackClient({ credentials, fetch: fetcher(async () => response({data:{data:original}})) });
  const result = await client.fetchContents(input), rows = JSON.parse(result.text);
  assert.equal(rows[0].published_at,'2026-10-22T16:15:00.000Z');
  assert.equal(rows[1].published_at,'2026-10-23T15:59:59.000Z');
  assert.equal(rows[4].published_at,'2024-02-28T16:00:00.000Z');
  for(const index of [2,3,5,6]) assert.equal(rows[index].published_at,undefined);
  assert.deepEqual(rows.map((row:Record<string,unknown>)=>row['contentData.date']),original.map(row=>row.contentData.date));
  const parsed = parseFeedbackImport({ text: result.text, fileName: result.fileName, format:'json', observedAt:result.observedAt, basis:'lifetime', mapping:{postId:'contentData.id',likes:'contentData.great',publishedAt:'published_at'} });
  assert.equal(parsed.rows[0]!.publishedAt,'2026-10-22T16:15:00.000Z');
  for(const index of [2,3,5,6]) assert.equal(parsed.rows[index]!.publishedAt,null);
  assert.match(result.coverage,/北京时间/);
});

test('provider十三位毫秒更新时间独立转换，未知时间保持null不回退采集时间', async () => {
  const milliseconds = Date.parse('2026-10-20T12:34:56.789Z');
  const originals: unknown[] = [milliseconds,String(milliseconds),null,undefined,0,123,Math.floor(milliseconds/1000),'not-a-time'];
  const client = new YixiaoerFeedbackClient({ credentials, fetch: fetcher(async () => response({data:originals.map((updatedAt,index)=>({platformAccountId:'account',contentData:{id:String(index),great:1},...(updatedAt===undefined?{}:{updatedAt})}))})) });
  const result=await client.fetchContents(input),rows=JSON.parse(result.text);
  assert.equal(result.updatesByPostId['0'],'2026-10-20T12:34:56.789Z');
  assert.equal(result.updatesByPostId['1'],'2026-10-20T12:34:56.789Z');
  assert.equal(rows[0].updatedAt,milliseconds);assert.equal(rows[1].updatedAt,String(milliseconds));
  for(let index=2;index<originals.length;index++){
    assert.equal(result.updatesByPostId[String(index)],null);
    assert.notEqual(result.updatesByPostId[String(index)],result.observedAt);
  }
  assert.equal(Object.hasOwn(rows[3],'updatedAt'),false);
});
