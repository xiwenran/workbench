import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { OperationsFeedbackService, type SourceBatch } from './operations-feedback.js';
import { topicInputHash, validateFeedbackTopics, type FeedbackTopicClassifier } from './operations-feedback-topics.js';

async function fixture(classifyTopics: FeedbackTopicClassifier, fetchContents?: () => Promise<SourceBatch>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'feedback-topics-'));
  const options = { projectPath: async () => root, classifyTopics, yixiaoer: fetchContents && { fetchContents } };
  const service = new OperationsFeedbackService(options);
  const account = await service.addAccount('fixture', { platform: 'xhs', name: '测试账号', platformAccountId: 'a' });
  const add = (id: string, title: string, topic?: string) => service.addPublication('fixture', { accountId: account.id, platformPostId: id, title, topic });
  const view = () => service.view('fixture');
  const settle = async () => {
    for (let n = 0; n < 200; n++) {
      const value = await view();
      if (value.topicClassification.state !== 'running') return value;
      await delay(20);
    }
    throw new Error('选题归类未完成');
  };
  return { service, add, view, settle, account, reopen: () => new OperationsFeedbackService(options) };
}

test('AI 选题输出拒绝重复或未知 ID、缺项与非法标签', () => {
  const items = [{id:'a'}, {id:'b'}];
  const a = { id:'a', topic:' 有效选题 ' }, b = { id:'b', topic:'' };
  assert.deepEqual([...validateFeedbackTopics(items, [b,a])], [['b',''],['a','有效选题']]);
  for (const output of [{items:[a,b]}, [a], [a,a], [a,{...b,id:'outside'}], [a,{...b,topic:12}], [a,{...b,topic:'A\nB'}], [a,{...b,topic:'__untagged__'}]]) {
    assert.throws(() => validateFeedbackTopics(items, output), /AI 选题结果/);
  }
});

test('AI 逐批归类并记录无把握的标题，人工修改和清空在并发保存时优先', async () => {
  let allow!: () => void;
  let ready!: () => void;
  const blocked = new Promise<void>(resolve => { allow = resolve; });
  const started = new Promise<void>(resolve => { ready = resolve; });
  const inputs: Parameters<FeedbackTopicClassifier>[0][] = [];
  const { service, view, add, settle, account, reopen } = await fixture(async input => {
    inputs.push(input);
    if (inputs.length === 1) { ready(); await blocked; }
    return input.items.map(item => ({ id: item.id, topic: item.title === '难以判断' ? '' : '已有选题' }));
  });
  const authored = await add('manual','明确设置','已有选题');
  const handEdit = await add('edit','编辑竞争');
  const clear = await add('clear','清空竞争');
  const unknown = await add('unknown','难以判断');
  const rows = Array.from({ length: 38 }, (_, index) => ({id: `post-${index}`, title: `作品标题 ${index}`, likes: 0}));
  const ingest = async (rows: Array<{id:string;title:string;likes:number}>, observedAt: string) => {
    const preview = await service.previewImport('fixture', { text: JSON.stringify(rows), accountId: account.id, observedAt, format: 'json', fileName: '数据.json', basis: 'lifetime', mapping: {postId:'id',title:'title',likes:'likes'} });
    await service.confirmImport('fixture', preview.token);
  };
  await ingest(rows, '2026-10-23T00:00:00Z');
  assert.deepEqual((await view()).storage, { snapshotCount:38, snapshotLimit:20_000, nearLimit:false });
  assert.equal((await view()).topicClassification.pendingCount, 41);
  assert.equal(inputs.length, 0, '打开视图不自动写入');
  assert.equal((await service.classifyTopics('fixture')).state,'running');
  await started;
  assert.equal((await service.classifyTopics('fixture')).state,'running');
  assert.equal(inputs.length,1);
  await service.updatePublication('fixture', handEdit.id, { topic:'人工改选题' });
  await service.updatePublication('fixture', clear.id, { topic:'' });
  allow();
  const after = await settle();
  const byId = new Map(after.publications.map(item => [item.id, item]));
  assert.deepEqual(inputs.map(input => input.items.length), [40,1]);
  assert.deepEqual(inputs[0]!.existingTopics, ['已有选题']);
  assert.deepEqual(inputs[1]!.existingTopics, ['已有选题','人工改选题']);
  assert.equal(byId.get(authored.id)?.topicSource,'manual');
  assert.equal(byId.get(handEdit.id)?.topic,'人工改选题');
  assert.equal(byId.get(clear.id)?.topicSource,'manual');
  assert.equal(byId.get(clear.id)?.topic,'');
  assert.equal(byId.get(unknown.id)?.topic,'');
  assert.equal(byId.get(unknown.id)?.topicInputHash,topicInputHash('难以判断'));
  assert.equal(byId.get(unknown.id)?.topicSource,'ai');
  assert.equal(after.topicClassification.state,'success');
  assert.equal(after.topicClassification.pendingCount,0);
  assert.equal((await reopen().classifyTopics('fixture')).pendingCount,0);

  await ingest([{id:'unknown',title:'标题已更新',likes:2},{id:'clear',title:'人工清空的标题也更新',likes:2}], '2026-10-24T00:00:00Z');
  assert.equal((await view()).topicClassification.state,'idle');
  assert.equal((await view()).topicClassification.pendingCount,1);
  await service.classifyTopics('fixture');
  const updated = await settle();
  assert.deepEqual(inputs[2]?.items, [{id:unknown.id,title:'标题已更新'}]);
  assert.equal(updated.publications.find(item => item.id === clear.id)?.topic,'');
});

test('自动采集成功后触发归类，坏输出保留已采集数据，手动重试才再请求', async () => {
  let classificationCalls = 0, collectionCalls = 0;
  const { service, view, settle, account } = await fixture(async ({ items }) => {
    classificationCalls++;
    return classificationCalls === 1 ? [{ id:'unowned',topic:'错误标签' }] : items.map(item => ({ id:item.id,topic:'归类完成' }));
  }, async () => {
    collectionCalls++;
    return { text: JSON.stringify([{id:'post',title:'采集的作品',likes:collectionCalls}]), observedAt: `2026-10-${23 + collectionCalls}T00:00:00Z`, fileName:'数据.json',coverage:'测试覆盖范围' };
  });
  const initial = await service.fetchYixiaoer('fixture', account.id);
  const preview = await service.previewYixiaoer('fixture', { token:initial.token, mapping: {postId:'id',title:'title',likes:'likes'},basis:'lifetime',confirmedCumulative:true });
  await service.confirmImport('fixture', preview.token);
  assert.deepEqual(await service.collectNow('fixture',account.id), {duplicate:false,imported:1});
  for (let i = 0; i < 200 && (await view()).topicClassification.state === 'idle'; i++) await delay(20);
  const failed = await settle();
  assert.equal(failed.topicClassification.state,'failed');
  assert.match(failed.topicClassification.message,/未知或重复/);
  assert.equal(failed.snapshotCount,2);
  assert.equal(failed.publications[0]?.latest?.metrics.likes.value,2);
  assert.equal(failed.publications[0]?.topicInputHash,undefined);
  assert.equal(failed.collectionPlans[0]?.state,'success');
  assert.equal((await service.classifyTopics('fixture')).state,'failed');
  assert.equal(classificationCalls,1);
  assert.equal((await service.classifyTopics('fixture',{retry:true})).state,'running');
  const retried = await settle();
  assert.equal(retried.topicClassification.state,'success');
  assert.equal(retried.publications[0]?.topic,'归类完成');
  assert.equal(retried.snapshotCount,2);
});

test('关闭时中止归类，返回迟到结果也不写入', async () => {
  let resolveStart!: (signal: AbortSignal) => void;
  let resolveOutput!: (output: Awaited<ReturnType<FeedbackTopicClassifier>>) => void;
  const started = new Promise<AbortSignal>(resolve => { resolveStart = resolve; });
  const { service, add, settle } = await fixture(({signal}) => {
    resolveStart(signal);
    return new Promise(resolve => { resolveOutput = resolve; });
  });
  const post = await add('post','待归类标题');
  await service.classifyTopics('fixture');
  const signal = await started;
  service.dispose();
  assert.equal(signal.aborted,true);
  resolveOutput([{id:post.id,topic:'迟到的标签'}]);
  const after = await settle();
  assert.match(after.topicClassification.message,/已停止/);
  assert.equal(after.publications[0]?.topic,'');
  assert.equal(after.publications[0]?.topicInputHash,undefined);
});

test('超时后等待实际停止，清理期间拒绝重启，停止未确认时继续禁止重试', async context => {
  context.mock.timers.enable({ apis:['setTimeout'] });
  let calls = 0;
  let start!: (signal: AbortSignal) => void;
  let complete!: (error: Error) => void;
  let started = new Promise<AbortSignal>(resolve => { start = resolve; });
  const { service, add, view, settle } = await fixture(({ signal }) => {
    calls++;
    start(signal);
    return new Promise((_resolve, reject) => { complete = reject; });
  });
  await add('post','待归类标题');
  assert.equal((await service.classifyTopics('fixture')).state,'running');
  const first = await started;
  context.mock.timers.tick(120_000);
  assert.equal(first.aborted,true);
  const stopping = (await view()).topicClassification;
  assert.equal(stopping.state,'running');
  assert.match(stopping.message,/超时.*正在停止/);
  assert.equal((await service.classifyTopics('fixture',{retry:true})).state,'running');
  assert.equal(calls,1);

  complete(new Error('已清理'));
  const failed = (await settle()).topicClassification;
  assert.equal(failed.state,'failed');
  assert.match(failed.message,/超时.*重试/);
  assert.equal(failed.retryBlocked,undefined);

  started = new Promise<AbortSignal>(resolve => { start = resolve; });
  assert.equal((await service.classifyTopics('fixture',{retry:true})).state,'running');
  const second = await started;
  context.mock.timers.tick(120_000);
  assert.equal(second.aborted,true);
  complete(Object.assign(new Error('sensitive detail'), { code:'BACKGROUND_STOP_UNCONFIRMED' }));
  const unconfirmed = (await settle()).topicClassification;
  assert.equal(unconfirmed.state,'failed');
  assert.equal(unconfirmed.retryBlocked,true);
  assert.match(unconfirmed.message,/停止状态未确认/);
  assert.doesNotMatch(unconfirmed.message,/sensitive detail/);
  assert.deepEqual(await service.classifyTopics('fixture',{retry:true}),unconfirmed);
  assert.equal(calls,2);
  assert.equal((await view()).publications[0]?.topicInputHash,undefined);
});
