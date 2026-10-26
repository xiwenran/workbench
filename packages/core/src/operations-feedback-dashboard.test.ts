import test from 'node:test';
import assert from 'node:assert/strict';
import { feedbackDateRange, feedbackPublicationTrend } from './operations-feedback-dashboard.js';
import { buildFeedbackAnalytics } from './operations-feedback-analytics.js';
import type { FeedbackView } from './operations-feedback.js';

test('快捷日期按北京时间含今天计算，跨月和闰年保持有效', () => {
  const now = new Date('2026-10-25T16:30:00Z');
  assert.deepEqual(feedbackDateRange('7d', now), { publishedFrom: '2026-10-20', publishedTo: '2026-10-26' });
  assert.deepEqual(feedbackDateRange('30d', now), { publishedFrom: '2026-09-27', publishedTo: '2026-10-26' });
  assert.deepEqual(feedbackDateRange('month', now), { publishedFrom: '2026-10-01', publishedTo: '2026-10-26' });
  assert.deepEqual(feedbackDateRange('7d', new Date('2024-03-01T00:00:00Z')), { publishedFrom: '2024-02-24', publishedTo: '2024-03-01' });
});

test('发布趋势只数已登记作品，补零日期与未知时间分开，平台不混合', () => {
  const accounts = ['xhs', 'douyin'].map(platform => ({ id: platform, platform: platform as 'xhs'|'douyin', name: platform, platformAccountId: platform, createdAt: '' }));
  const publications = ['2026-10-19T16:00:00Z', '2026-10-21T00:00:00Z', null].map((publishedAt, i) => ({ id: String(i), accountId: 'xhs', platformPostId: String(i), title: '作品', url: null, publishedAt, topic: '', createdAt: '', latest: null, history: [] }));
  const view: FeedbackView = { accounts, publications, summaries: [], snapshotCount: 0, collectionPlans: [] };
  const result = feedbackPublicationTrend(buildFeedbackAnalytics(view, { publishedFrom: '2026-10-20', publishedTo: '2026-10-22' }), 'xhs');
  assert.equal(result.unit, 'day');
  assert.deepEqual(result.points.map(p => [p.date, p.count]), [['2026-10-20', 1], ['2026-10-21', 1], ['2026-10-22', 0]]);
  assert.equal(feedbackPublicationTrend(buildFeedbackAnalytics(view), 'xhs').unknown, 1);
  assert.equal(feedbackPublicationTrend(buildFeedbackAnalytics(view), 'douyin').points.length, 0);
});

test('长日期范围自动聚合，避免产生无界数量的图形节点', () => {
  const view: FeedbackView = { accounts: [{ id: 'a', platform: 'xhs', name: '测试', platformAccountId: 'a', createdAt: '' }], publications: [{ id: 'p', accountId: 'a', platformPostId: 'p', title: '长范围样本', url: null, publishedAt: '2026-10-25T00:00:00Z', topic: '', createdAt: '', latest: null, history: [] }], summaries: [], snapshotCount: 0, collectionPlans: [] };
  const result = feedbackPublicationTrend(buildFeedbackAnalytics(view, { publishedFrom: '2000-01-01', publishedTo: '2026-10-26' }), 'xhs');
  assert.ok(result.points.length <= 60);
  assert.ok(result.stepDays > 1);
  assert.equal(result.points.reduce((sum, point) => sum + point.count, 0), 1);
});
