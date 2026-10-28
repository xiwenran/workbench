import test from 'node:test';
import assert from 'node:assert/strict';
import { OperationsFeedbackCache } from './operations-feedback-cache.js';

test('同项目并发合并，短TTL内复用成功结果，过期才重读', async () => {
  let reads = 0, now = 0;
  const cache = new OperationsFeedbackCache(async project => ({ project, revision: ++reads }), { ttlMs: 20, now: () => now });
  const first = cache.read('one'), second = cache.read('one');
  assert.equal(first, second); assert.deepEqual(await first, { project: 'one', revision: 1 });
  now = 10; assert.equal((await cache.read('one')).revision, 1); assert.equal(reads, 1);
  now = 25; assert.equal((await cache.read('one')).revision, 2); assert.equal(reads, 2);
});

test('有限LRU按最近使用保留项目，读取失败保留旧数据', async () => {
  let fail = false;
  const cache = new OperationsFeedbackCache(async project => { if (fail) throw new Error('本地读取失败'); return project; }, { capacity: 2 });
  await cache.read('one'); await cache.read('two'); cache.peek('one'); await cache.read('three');
  assert.equal(cache.size, 2); assert.equal(cache.peek('two'), undefined); assert.equal(cache.peek('one'), 'one');
  fail = true; await assert.rejects(cache.read('one', true), /本地读取失败/); assert.equal(cache.peek('one'), 'one');
});

test('无缓存读取有界超时，清除inflight后能重试，迟到回包不覆盖成功结果', async () => {
  let resolve!: (value: string) => void, reads = 0;
  const cache = new OperationsFeedbackCache(() => ++reads === 1 ? new Promise(done => { resolve = done; }) : Promise.resolve('new'), { timeoutMs: 10 });
  await assert.rejects(cache.read('one'), /超时/);
  assert.equal(await cache.read('one'), 'new'); resolve('old'); await Promise.resolve(); assert.equal(cache.peek('one'), 'new');
});

test('主动刷新使旧读失效，新结果不会被旧请求覆盖，活跃项目数有上限', async () => {
  let resolve!: (value: string) => void, calls = 0;
  const cache = new OperationsFeedbackCache(() => ++calls === 1 ? new Promise(done => { resolve = done; }) : Promise.resolve('new'), { capacity: 1 });
  const old = cache.read('one'); await Promise.resolve();
  await assert.rejects(cache.read('two'), /项目较多/); assert.equal(cache.size, 1);
  cache.invalidate('one'); assert.equal(await cache.read('one'), 'new'); resolve('old'); await old;
  assert.equal(cache.peek('one'), 'new'); cache.clear(); assert.equal(cache.size, 0);
});
