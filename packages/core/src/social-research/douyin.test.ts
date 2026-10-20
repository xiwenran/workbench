import test from 'node:test';
import assert from 'node:assert/strict';
import { douyinObservation, collectDouyinComments } from './douyin.js';

test('公开评论支持来源状态结构，按作品核验，评论时间不冒充作品时间', async () => {
  const post = '1234567890123456789';
  const payload = { status_code: { StatusCode: 0 }, comments: [
    { cid: 'comment1', aweme_id: post, text: '合成评论', createTime: 1700000000, digg_count: 0, reply_comment_total: 0 }
  ] };
  const read = async (url: string) => ({ url, body: JSON.stringify(payload), contentType: 'application/json' });
  const result = await collectDouyinComments(`https://www.douyin.com/video/${post}`, read);
  assert.equal(result.kind, 'comments'); assert.equal(result.data.hasMore, null);
  assert.equal(result.data.comments[0].publishedAt, '2023-11-14T22:13:20.000Z');
  assert.equal(result.data.comments[0].replies, null);
  payload.comments[0]!.aweme_id = 'different';
  await assert.rejects(collectDouyinComments(post, read), /归属/);
  await assert.rejects(collectDouyinComments('https://other.example/video/' + post, read), /抖音/);
});

const uid = 'MS4wLjABAAAAfixture';
const page = (cursor: number, ids: string[]) => ({
  userId: uid, requestCursor: cursor,
  data: { status_code: 0, has_more: true, max_cursor: cursor + 10,
    aweme_list: ids.map(id => ({ aweme_id: id, desc: '合成作品', statistics: { digg_count: 8 }, comment_list: null })) }
});
const capture = (pages: any[]) => ({ version: 1, userId: uid, observedAt: '2026-10-20T08:00:00Z', pages });

test('匿名抖音首屏缺发布时间与评论时保留未知', () => {
  const result = douyinObservation(capture([page(0, ['123'])]));
  assert.equal(result.data.posts[0].publishedAt, null);
  assert.equal(result.data.posts[0].comments, null);
  assert.equal(result.data.posts[0].commentsCount, null);
  assert.equal(result.data.posts[0].likes, 8);
  assert.equal(result.data.hasMore, true);
  assert.equal(result.status, 'partial');
});

test('翻页按请求游标核对、去重，不能串号或跳页', () => {
  const p1 = page(0, ['123']), p2 = page(10, ['123', '456']);
  assert.equal(douyinObservation(capture([p1, p2])).data.posts.length, 2);
  assert.equal(douyinObservation(capture([p1, p2])).data.paginationProgress, 'advanced');
  assert.equal(douyinObservation(capture([p1, { ...page(10, ['123']), data: p1.data }])).data.paginationProgress, 'no_progress');
  assert.throws(() => douyinObservation(capture([p1, { ...p2, userId: 'other' }])), /归属/);
  assert.throws(() => douyinObservation(capture([p1, { ...p2, requestCursor: 99 }])), /游标/);
  assert.throws(() => douyinObservation(capture([p2])), /首屏/);
  assert.throws(() => douyinObservation(capture([{ ...p1, data: { ...p1.data, status_code: 1 } }])), /失败/);
});

test('有真实时间字段才转换；有评论样本不声称评论完整', () => {
  const p = page(0, ['123']);
  Object.assign(p.data.aweme_list[0]!, { create_time: 1700000000, comment_list: [{ text: '合成评论' }] });
  const result = douyinObservation(capture([p]));
  assert.equal(result.data.posts[0].publishedAt, '2023-11-14T22:13:20.000Z');
  assert.equal(result.data.posts[0].commentsCoverage, 'response_sample_unverified');
});
