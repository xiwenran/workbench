import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { topicPlatforms, YizhuanTopics } from './yizhuan-topics.js';

test('手动合并、北京时间两档、重启去重与单平台失败保留旧榜', async context => {
  const folder = await mkdtemp(path.join(tmpdir(), 'workbench-topics-test-'));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'topics.json');
  let now = Date.parse('2026-11-10T07:59:00+08:00');
  let failXhs = false;
  const calls: { platform: string; trigger: string }[] = [];
  const make = () => new YizhuanTopics(file, async (args, trigger) => {
    const request = JSON.parse(args[2]!);
    assert.equal(request.intent, 'hot_topics');
    assert.equal(request.forceRefresh, trigger === 'user_initiated' ? true : undefined);
    calls.push({ platform: request.platform, trigger });
    if (failXhs && request.platform === 'xiaohongshu') return { status: 'unsupported' };
    return { status: 'ok', data: { items: [{ title: '榜首', rank: 1, hot: 5 }, { title: '第二', rank: 2, hot: 100 }] } };
  }, () => now);
  const source = make();
  assert.equal(source.runDue(), undefined);
  assert.equal((await source.view()).boards.douyin.updatedAt, null);
  const first = source.refresh();
  assert.equal(source.refresh(), first);
  const old = await first;
  assert.deepEqual(calls.map(call => call.platform), topicPlatforms);
  assert.ok(calls.every(call => call.trigger === 'user_initiated'));
  assert.deepEqual(old.boards.weibo.items.map(item => item.title), ['榜首', '第二']);
  failXhs = true;
  now = Date.parse('2026-11-10T08:00:30+08:00');
  const updated = await source.runDue();
  assert.ok(updated);
  assert.equal(updated.boards.xiaohongshu.updatedAt, old.boards.xiaohongshu.updatedAt);
  assert.match(updated.boards.xiaohongshu.problem!, /未开放/);
  assert.deepEqual(updated.boards.xiaohongshu.items, old.boards.xiaohongshu.items);
  assert.equal(updated.boards.douyin.updatedAt, new Date(now).toISOString());
  assert.equal(source.runDue(), undefined);
  await make().runDue();
  assert.equal(calls.length, 8);
  now = Date.parse('2026-11-10T20:00:10+08:00');
  await source.runDue();
  assert.equal(calls.length, 12);
  assert.ok(calls.slice(4).every(call => call.trigger === 'automated'));
  now = Date.parse('2026-11-11T08:10:00+08:00');
  await make().runDue();
  assert.equal(calls.length, 16);
  await source.runDue();
  assert.equal(calls.length, 16);
  source.dispose();
});

test('定时刷新被工作台关闭打断后，同一档可在下次启动继续', async context => {
  const folder = await mkdtemp(path.join(tmpdir(), 'workbench-topics-resume-'));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'topics.json');
  const now = () => Date.parse('2026-11-11T20:30:00+08:00');
  const source = new YizhuanTopics(file, async () => {
    source.dispose();
    return { status: 'empty' };
  }, now);
  await assert.rejects(source.runDue()!, { name: 'AbortError' });
  let completed = 0;
  const reopened = new YizhuanTopics(file, async () => {
    completed++;
    return { status: 'empty' };
  }, now);
  await reopened.runDue();
  assert.equal(completed, 4);
  assert.equal(reopened.runDue(), undefined);
  reopened.dispose();
});

test('抖音和小红书评论绑定作品编号，续页保留原游标并说明上游不支持', async () => {
  const id = '0123456789abcdef01234567';
  const requests: unknown[] = [];
  const source = new YizhuanTopics('/unused', async args => {
    const input = JSON.parse(args[4]!);
    requests.push(input);
    if (input.platform === 'xiaohongshu' && input.cursor) return { status: 'unsupported' };
    return { status: 'ok', data: { items: [{ text: '评论样本', user: { nickname: '甲' } }], hasMore: true, cursor: 'next' } };
  });
  await assert.rejects(source.comments('douyin', 'https://example.com/video/1234567890'), /作品编号/);
  const douyin = await source.comments('douyin', 'https://www.douyin.com/video/1234567890');
  const xhs = await source.comments('xiaohongshu', 'https://www.xiaohongshu.com/explore/' + id);
  assert.equal(douyin.nextCursor, 'next');
  assert.equal(xhs.items[0]!.author, '甲');
  await assert.rejects(source.comments('xiaohongshu', id, xhs.nextCursor!), /未开放/);
  assert.deepEqual(requests, [
    { mode: 'comments', platform: 'douyin', workId: '1234567890', count: 20 },
    { mode: 'comments', platform: 'xiaohongshu', workId: id, count: 20 },
    { mode: 'comments', platform: 'xiaohongshu', workId: id, count: 20, cursor: 'next' },
  ]);
});

test('评论请求断开后向易撰传递取消，并拒绝迟到的结果', async () => {
  const request = new AbortController();
  const source = new YizhuanTopics('/unused', async (_args, _trigger, signal) => {
    request.abort();
    assert.equal(signal.aborted, true);
    return { status: 'empty' };
  });
  await assert.rejects(source.comments('douyin', '1234567890', undefined, request.signal), { name: 'AbortError' });
});
