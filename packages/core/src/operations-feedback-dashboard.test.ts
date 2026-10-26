import test from 'node:test';
import assert from 'node:assert/strict';
import { feedbackDateRange, feedbackPublicationTrend, feedbackPerformanceTrend, feedbackScatter,feedbackTopicGroups,feedbackTopicBatches } from './operations-feedback-dashboard.js';
import type { FeedbackAnalyticsRow } from './operations-feedback-analytics.js';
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

test('表现趋势固定样本，跨日缺失断开，不沿用旧值也不把累计伪装成新增', () => {
  const m=(value:number|null,exact=true)=>({value,exact,status:value===null?'not_provided':'available',raw:null});
  const snap=(observedAt:string,value:number|null,exact=true)=>({observedAt,metrics:{views:m(value,exact)}});
  const rows=[{publication:{id:'a'},historySeries:[snap('2026-10-20T01:00:00Z',10),snap('2026-10-20T03:00:00Z',12),snap('2026-10-21T01:00:00Z',20),snap('2026-10-23T01:00:00Z',30,false)]},{publication:{id:'b'},historySeries:[snap('2026-10-20T02:00:00Z',5),snap('2026-10-23T02:00:00Z',8)]}] as unknown as FeedbackAnalyticsRow[];
  const series=feedbackPerformanceTrend(rows,'views','day');
  assert.deepEqual(series.map(p=>p.value),[17,null,38]);
  assert.equal(series[1]!.known,1);
  assert.equal(series[2]!.gapBefore,true);
  assert.equal(series[2]!.exact,false);
  assert.equal(feedbackPerformanceTrend(rows,'views','week')[0]!.value,38);
  assert.equal(feedbackPerformanceTrend(rows,'views','week')[0]!.date,'2026-10-19');
  const scatterRows=[{publication:{id:'a',title:'零值'},account:{name:'甲'},current:{metrics:{views:m(0),saves:m(0)}}},{publication:{id:'b',title:'缺失'},account:{name:'甲'},current:{metrics:{views:m(9),saves:m(null)}}}] as unknown as FeedbackAnalyticsRow[];
  assert.deepEqual(feedbackScatter(scatterRows,'saves').map(p=>[p.id,p.x,p.y]),[['a',0,0]]);
});

test('课题临时分组不改源标签，缺失不计中位数，发布批次按北京时间日期分周',()=>{
  const rows=[{publication:{id:'1',topic:'',title:'《秋天的雨》课件'},publishDate:'2026-10-19',current:{metrics:{views:{value:10,exact:true,status:'available'}}}},{publication:{id:'2',topic:'',title:'《秋天的雨》学习单'},publishDate:'2026-10-25',current:{metrics:{views:{value:20,exact:true,status:'available'}}}},{publication:{id:'3',topic:'',title:'未命名'},publishDate:null,current:null}] as unknown as FeedbackAnalyticsRow[];
  const before=JSON.stringify(rows);const grouped=feedbackTopicGroups(rows,'views','title');
  assert.equal(grouped[0]!.name,'秋天的雨');assert.equal(grouped[0]!.median,15);assert.equal(grouped[1]!.name,'未分类');
  assert.equal(feedbackTopicGroups(rows,'views','tag').length,1);
  assert.deepEqual(feedbackTopicBatches(rows,'views'),[{date:'2026-10-19',count:2,known:2,exact:true,median:15}]);
  assert.equal(JSON.stringify(rows),before);
});
