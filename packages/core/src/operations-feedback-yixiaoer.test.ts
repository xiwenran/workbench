import test from 'node:test';
import assert from 'node:assert/strict';
import { YixiaoerFeedbackClient } from './operations-feedback-yixiaoer.js';
import { parseFeedbackImport } from './operations-feedback-import.js';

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
  assert.match(result.coverage, /未验证全部历史/); assert.doesNotMatch(JSON.stringify(result), /synthetic-private-key/);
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
  for (const statusCode of [1, 200, 401]) {
    const client = new YixiaoerFeedbackClient({ credentials, fetch: fetcher(async () => response({ statusCode, message: 'synthetic-private-key', data: [row(1)] })) });
    await assert.rejects(client.fetchContents(input), error => { assert.match(String(error), /结构尚未支持/); assert.doesNotMatch(String(error), /synthetic-private-key/); return true; });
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
  assert.match(result.coverage, /数组字段以 JSON 文本保留/);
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
