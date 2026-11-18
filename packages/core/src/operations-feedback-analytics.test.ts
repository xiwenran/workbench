import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFeedbackAnalytics, FEEDBACK_ANALYTICS_METRICS, FEEDBACK_UNTAGGED_TOPIC } from './operations-feedback-analytics.js';
import type { FeedbackView, FeedbackSnapshot, FeedbackAccount } from './operations-feedback.js';
import type { Metrics, MetricValue } from './operations-feedback-import.js';

const metric = (value: number | null, exact = true): MetricValue => ({ value, exact, raw: value === null ? null : String(value), status: value === null ? 'not_provided' : 'available' });
const snapshot = (id: string, values: Partial<Record<typeof FEEDBACK_ANALYTICS_METRICS[number], number | null>>, observedAt = '2026-10-23T00:00:00Z', options: { exact?: boolean; basis?: 'period' | 'lifetime'; importedAt?: string } = {}): FeedbackSnapshot => ({
  id, publicationId: 'unused', observedAt, importedAt: options.importedAt ?? observedAt, basis: options.basis ?? 'lifetime', periodStart: null, periodEnd: null,
  metrics: Object.fromEntries(['views','likes','saves','comments','shares','impressions','followersGained','profileClicks','linkClicks','avgWatchSeconds'].map(key => [key, metric(values[key as keyof typeof values] ?? null, options.exact ?? true)])) as Metrics,
  source: { kind: 'file', fileName: '样本.json', digest: id, metricColumns: { views: 'views' } }
});
const account = (id: string, platform: FeedbackAccount['platform'] = 'xhs'): FeedbackAccount => ({ id, platform, name: `${id}账号`, platformAccountId: id, createdAt: '2026-10-01T00:00:00Z' });
const publication = (id: string, accountId: string, history: FeedbackSnapshot[], publishedAt: string | null = null, topic = ''): FeedbackView['publications'][number] => ({
  id, accountId, platformPostId: id, title: `${id}作品`, url: null, publishedAt, topic, createdAt: '2026-10-01T00:00:00Z', history,
  latest: history.filter(item => item.basis === 'lifetime').at(-1) ?? null
});
const view = (accounts: FeedbackAccount[], publications: FeedbackView['publications']): FeedbackView => ({ accounts, publications, summaries: [], snapshotCount: publications.reduce((sum,item)=>sum+item.history.length,0), collectionPlans: [] });

test('浏览为主的排序缺失始终最后，真实零保留且同值排序确定', () => {
  const data = view([account('a')], [publication('missing','a',[]), publication('b','a',[snapshot('b',{views:0})]), publication('a','a',[snapshot('a',{views:0})]), publication('top','a',[snapshot('top',{views:9})])]);
  const original = JSON.stringify(data), result = buildFeedbackAnalytics(data);
  assert.equal(result.filtersNormalized.metric, 'views');
  assert.deepEqual(result.rows.map(row=>row.publication.id), ['top','a','b','missing']);
  assert.deepEqual(buildFeedbackAnalytics(data,{sort:'asc'}).rows.map(row=>row.publication.id), ['a','b','top','missing']);
  assert.equal(result.rows[1]!.selectedMetric!.value, 0); assert.equal(result.rows[3]!.selectedMetric, null);
  assert.equal(JSON.stringify(data), original, '统计不能改动来源视图');
});

test('账号选题日期小时与总览均按平台拆分，覆盖率均值中位数只取已知值', () => {
  const data = view([account('a'),account('b'),account('d','douyin'),account('x','x')], [
    publication('a1','a',[snapshot('a1',{views:0,likes:1,saves:2,comments:3,shares:4})],'2026-10-22T16:30:00Z','实操'),
    publication('a2','a',[snapshot('a2',{views:10})],'2026-10-23T15:59:59Z','实操'),
    publication('b1','b',[snapshot('b1',{views:null})],null,''),
    publication('d1','d',[snapshot('d1',{views:100})],'2026-10-22T16:30:00Z','实操'),
    publication('x1','x',[snapshot('x1',{views:20})],null,'')
  ]);
  const result = buildFeedbackAnalytics(data), xhs = result.overview.find(group=>group.platform==='xhs')!;
  assert.equal(result.overview.length,3); assert.equal(xhs.publicationCount,3);
  assert.deepEqual(xhs.metrics.views,{value:10,known:2,total:3,average:5,median:5,exact:true});
  assert.deepEqual(result.groups.accounts.find(group=>group.filterValue==='a')!.metrics.likes,{value:1,known:1,total:2,average:1,median:1,exact:true});
  assert.equal(result.groups.topics.filter(group=>group.label==='实操').length,2);
  assert.equal(result.groups.topics.filter(group=>group.filterValue===FEEDBACK_UNTAGGED_TOPIC).length,2);
  assert.equal(result.groups.publishDates.filter(group=>group.label==='未知发布时间').length,2);
  assert.equal(result.groups.publishDates.filter(group=>group.filterValue==='2026-10-23').length,2);
  assert.equal(result.groups.publishHours.find(group=>group.platform==='xhs'&&group.filterValue==='00')!.publicationCount,1);
  assert.equal(result.groups.publishHours.find(group=>group.filterValue==='23')!.publicationCount,1);
  for(const key of FEEDBACK_ANALYTICS_METRICS) assert.equal(xhs.metrics[key].total,3);
});

test('累计历史只取最新且同采集时刻取最后导入，不混期间也不虚构每日增量', () => {
  const earlier = snapshot('earlier',{views:5},'2026-10-21T00:00:00Z');
  const stale = snapshot('stale',{views:8},'2026-10-23T00:00:00Z',{importedAt:'2026-10-23T01:00:00Z'});
  const latest = snapshot('latest',{views:10},'2026-10-23T08:00:00+08:00',{importedAt:'2026-10-23T02:00:00Z'});
  const period = snapshot('period',{views:999},'2026-10-24T00:00:00Z',{basis:'period'});
  const result=buildFeedbackAnalytics(view([account('a')],[publication('p','a',[latest,period,earlier,stale])]));
  const row=result.rows[0]!;
  assert.deepEqual(row.historySeries.map(item=>item.id),['earlier','latest']);
  assert.equal(row.current!.id,'latest');assert.equal(row.previous!.id,'earlier');
  assert.equal(row.growth,5);assert.equal(row.growthReason,null);
  assert.equal(result.overview[0]!.metrics.views.value,10);
  assert.equal(row.sourceObservedAt,latest.observedAt);assert.equal(row.sourceUpdatedAt,null);
  assert.equal(Object.hasOwn(row,'dailyGrowth'),false);
});

test('下降缺失近似及同刻历史均不可比，真实零增长可比较', () => {
  const old = snapshot('old',{views:5},'2026-10-21T00:00:00Z');
  const items=[
    publication('down','a',[old,snapshot('down',{views:3})]),
    publication('missing','a',[old,snapshot('missing',{views:null})]),
    publication('approx','a',[old,snapshot('approx',{views:10},undefined,{exact:false})]),
    publication('same','a',[snapshot('same1',{views:4}),snapshot('same2',{views:5},undefined,{importedAt:'2026-10-23T01:00:00Z'})]),
    publication('zero','a',[old,snapshot('zero',{views:5})]),
    publication('oldMissing','a',[snapshot('oldMissing',{views:null},'2026-10-21T00:00:00Z'),snapshot('new',{views:8})]),
    publication('periodOnly','a',[snapshot('period',{views:90},undefined,{basis:'period'})])
  ];
  const result=buildFeedbackAnalytics(view([account('a')],items)), byId=new Map(result.rows.map(row=>[row.publication.id,row]));
  for(const [id,reason] of [['down',/下降/],['missing',/本次指标未取得/],['approx',/近似/],['same',/同一采集时刻/],['oldMissing',/上次指标未取得/],['periodOnly',/尚无累计/]] as const){assert.equal(byId.get(id)!.growth,null);assert.match(byId.get(id)!.growthReason!,reason);}
  assert.equal(byId.get('zero')!.growth,0);
  assert.equal(result.overview[0]!.metrics.views.exact,false);
});

test('账号选题关键词平台和北京时间日期筛选有效，未知时间排除计数且非法范围报错', () => {
  const data=view([account('a'),account('d','douyin')],[
    publication('before','a',[snapshot('b',{views:1})],'2026-10-22T15:59:59Z','主题'),
    publication('start','a',[snapshot('s',{views:2})],'2026-10-22T16:00:00Z','主题'),
    publication('end','a',[snapshot('e',{views:3})],'2026-10-23T15:59:59Z','主题'),
    publication('after','a',[snapshot('a',{views:4})],'2026-10-23T16:00:00Z','主题'),
    publication('unknown','a',[],null,''),publication('douyin','d',[],null,'主题')
  ]);
  const result=buildFeedbackAnalytics(data,{platform:'xhs',publishedFrom:'2026-10-23',publishedTo:'2026-10-23'});
  assert.deepEqual(result.rows.map(row=>row.publication.id),['end','start']);assert.equal(result.excludedUnknownPublishedAt,1);
  assert.equal(result.timezone,'Asia/Shanghai');
  assert.deepEqual(buildFeedbackAnalytics(data,{topic:'主题',keyword:'START',accountId:'a'}).rows.map(row=>row.publication.id),['start']);
  assert.deepEqual(buildFeedbackAnalytics(data,{topic:FEEDBACK_UNTAGGED_TOPIC}).rows.map(row=>row.publication.id),['unknown']);
  assert.equal(buildFeedbackAnalytics(data,{topic:'未知选题'}).rows.length,0);assert.equal(buildFeedbackAnalytics(data,{accountId:'未知账号'}).rows.length,0);
  assert.equal(buildFeedbackAnalytics(data,{topic:'  '}).rows.length,6);
  for(const filter of [{publishedFrom:'2026-02-30'},{publishedTo:'2026-2-01'},{publishedFrom:'2026-10-24',publishedTo:'2026-10-23'},{publishedFrom:'today'}])assert.throws(()=>buildFeedbackAnalytics(data,filter),/日期/);
  assert.throws(()=>buildFeedbackAnalytics(data,{metric:'invalid' as never}),/指标/);
});

test('辅指标可排序筛选，全缺失与空结果不变成零，原始来源更新时间仅在存在时展示', () => {
  const source=snapshot('one',{likes:0,saves:3,comments:2,shares:1});
  Object.assign(source.source,{updatedAt:'2026-10-22T12:00:00Z'});
  const data=view([account('a')],[publication('one','a',[source]),publication('two','a',[snapshot('two',{likes:4,saves:1,comments:5,shares:8})])]);
  for(const [metric,first] of [['likes','two'],['saves','one'],['comments','two'],['shares','two']] as const)assert.equal(buildFeedbackAnalytics(data,{metric}).rows[0]!.publication.id,first);
  const result=buildFeedbackAnalytics(data);assert.deepEqual(result.overview[0]!.metrics.views,{value:null,known:0,total:2,average:null,median:null,exact:true});
  assert.equal(result.rows.find(row=>row.publication.id==='one')!.sourceUpdatedAt,'2026-10-22T12:00:00Z');
  const noRows=buildFeedbackAnalytics(view([],[]));assert.deepEqual(noRows.rows,[]);assert.deepEqual(noRows.overview,[]);assert.deepEqual(noRows.groups.accounts,[]);
  assert.equal(buildFeedbackAnalytics(data,{metric:'likes'}).overview[0]!.metrics.likes.median,2);
});

test('账号集合允许跨平台和空集合，拒绝重复、未知及冲突参数', () => {
  const data = view([account('a'), account('b'), account('d', 'douyin')], [
    publication('a1', 'a', []), publication('b1', 'b', []), publication('d1', 'd', [])
  ]);
  assert.deepEqual(buildFeedbackAnalytics(data, { accountIds: ['d', 'a'] }).rows.map(row => row.account.id), ['a', 'd']);
  assert.equal(buildFeedbackAnalytics(data, { accountIds: [] }).rows.length, 3);
  assert.equal(buildFeedbackAnalytics(data, { accountId: 'b' }).rows[0]!.account.id, 'b');
  for (const filters of [{ accountIds: ['a', 'a'] }, { accountIds: ['missing'] }, { accountIds: [' a'] }, { accountIds: [3] }, { accountId: 'a', accountIds: ['a'] }]) {
    assert.throws(() => buildFeedbackAnalytics(data, filters as never), /账号/);
  }
});

test('增长仅比较相同来源及映射，旧来源时间与旧快照保留原因', () => {
  const previous = snapshot('previous', { views: 5 }, '2026-10-21T00:00:00Z');
  previous.source.kind = 'yixiaoer';
  previous.source.updatedAt = '2026-10-20T00:00:00Z';
  const current = snapshot('current', { views: 8 });
  const evaluate = (source: FeedbackSnapshot['source']) => buildFeedbackAnalytics(view([account('a')], [publication('p', 'a', [previous, { ...current, source }])])).rows[0]!;
  assert.match(evaluate(current.source).growthReason!, /来源不同/);
  const sameSource = { ...current.source, kind: 'yixiaoer' as const, updatedAt: '2026-10-22T00:00:00Z' };
  assert.equal(evaluate(sameSource).growth, 3);
  assert.match(evaluate({ ...sameSource, metricColumns: { views: 'read' } }).growthReason!, /来源字段不同/);
  assert.match(evaluate({ ...sameSource, metricColumns: undefined }).growthReason!, /缺少来源字段/);
  for (const updatedAt of [previous.source.updatedAt, '2026-10-19T00:00:00Z', null]) {
    const row = evaluate({ ...sameSource, updatedAt });
    assert.equal(row.growth, null);
    assert.match(row.growthReason!, /未确认来源数据已更新/);
    assert.equal(row.selectedMetric!.value, 8);
    assert.equal(row.historySeries.length, 2);
  }
});
