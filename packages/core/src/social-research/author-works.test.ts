import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeAuthorTopics, readAuthorWorks } from './author-works.js';
import type { ResearchAccount } from './workspace.js';

const author = '1'.repeat(24), stranger = '2'.repeat(24);
const account: ResearchAccount = { id: 'selected', projectId: 'p', name: '测试账号', platform: 'xhs',
  url: 'https://www.xiaohongshu.com/user/profile/' + author, createdAt: '2026-11-01T00:00:00Z' };
const now = Date.parse('2026-11-16T02:00:00Z');
function row(id: string, publishedAt: string, owner = author, metrics: object = { view: 120, like: 8, favorite: 2, comment: 0 }) {
  return { id, publishedAt, metrics, title: '《精卫填海》课件', url: account.url.replace(author, owner) + '/' + id.repeat(24) };
}

test('只保留同作者、范围内的去重作品，并按北京时间分周', async () => {
  const result = await readAuthorWorks(account, now, async query => {
    assert.equal((query as { authorName: string }).authorName, account.name);
    return { fetchedAt: '', data: { hasMore: false }, items: [
      row('a', '2026-11-09T16:00:00Z'), row('a', '2026-11-09T16:00:00Z'), row('b', '2026-11-09T15:59:59Z'),
      row('c', '2026-11-15T06:00:00Z', stranger), row('d', '2026-10-31T09:00:00+08:00'),
      row('e', '2026-11-15T09:00:00+08:00', author, { like: 8, comment: 0 }),
      row('f', '2026-11-04T09:00:00+08:00', author, { view: 0 }),
    ] };
  });
  assert.equal(result.partial, true);
  assert.equal(result.days[7], '2026-11-10');
  assert.deepEqual(result.items.map(item => [item.id[0], item.views]), [['e', null], ['a', 120], ['b', 120], ['f', 0]]);
  const [topic] = await analyzeAuthorTopics(result, async ({ items }) => items.map(({ id }) => ({ id, topic: '精卫填海' })), new AbortController().signal);
  assert.equal(topic?.recent, 2);
  assert.equal(topic?.previous, 2);
  assert.equal(topic?.recentMeasured, 1);
  assert.equal(topic?.recentMedian, 10);
  assert.equal(topic?.representative?.id[0], 'a');
});

test('易撰返回其他作者时显示归属异常，避免当成账号没有更新', async () => {
  await assert.rejects(readAuthorWorks(account, now, async () => ({
    items: [row('a', '2026-11-16T08:00:00+08:00', stranger)], data: { hasMore: false }, fetchedAt: '',
  })), /未返回可核对归属/);
});

test('重复分页只计算已确认的样本，并标明部分覆盖', async () => {
  const result = await readAuthorWorks(account, now, async query => ({
    items: [row('a', '2026-11-15T09:00:00+08:00')], data: { hasMore: true, nextPage: (query as { page: number }).page + 1 }, fetchedAt: '',
  }));
  assert.equal(result.partial, true);
  assert.equal(result.items.length, 1);
});

test('账号监控只纳入所选作者，续页沿用相同快照与北京时间范围', async () => {
  const time = '2026-11-16T02:03:00.000Z';
  const query = { mode: 'timeline', platform: 'xiaohongshu', startDate: '2026-11-03', endDate: '2026-11-16', pageSize: 20 };
  const requests: object[] = [];
  const result = await readAuthorWorks(account, now, async next => {
    requests.push(next);
    const page = (next as { page: number }).page;
    return { fetchedAt: time, data: { snapshotId: 'monitor-sample', page, hasMore: page === 1 },
      items: page === 1 ? [row('a', '2026-11-10 00:03:00', stranger)] : [row('b', '2026-11-09 23:59:00')] };
  }, 'monitor');
  assert.deepEqual(requests, [{ ...query, page: 1 }, { ...query, page: 2, snapshotId: 'monitor-sample' }]);
  assert.equal(result.source, 'monitor');
  assert.equal(result.partial, false);
  assert.equal(result.fetchedAt, time);
  assert.deepEqual(result.items.map(x => [x.id[0], x.publishedOn, x.views, x.likes, x.saves, x.comments]), [['b', '2026-11-09', 120, 8, 2, 0]]);
  await assert.rejects(readAuthorWorks(account, now, async next => {
    const page = (next as { page: number }).page;
    return { fetchedAt: time, data: { page, hasMore: page === 1, snapshotId: 'snapshot-' + page },
      items: [row('a', '2026-11-10 00:03:00')] };
  }, 'monitor'), /快照已变化/);
});
