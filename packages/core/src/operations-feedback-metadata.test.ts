import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OperationsFeedbackService } from './operations-feedback.js';

type Source = NonNullable<ConstructorParameters<typeof OperationsFeedbackService>[0]['yixiaoer']>;
async function fixture(source?: Source) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'feedback-metadata-'));
  await Promise.all(['owned', 'other'].map(id => mkdir(path.join(root, id))));
  const projectPath = async (id: string) => {
    if (!['owned', 'other'].includes(id)) throw new Error('项目不存在');
    return path.join(root, id);
  };
  const service = new OperationsFeedbackService({ projectPath, ...(source ? { yixiaoer: source } : {}) });
  return { service, projectPath };
}
async function localPublication(service: OperationsFeedbackService, project = 'owned') {
  const account = await service.addAccount(project, { platform: 'xhs', name: `${project}账号`, platformAccountId: `${project}-remote` });
  const publication = await service.addPublication(project, { accountId: account.id, platformPostId: '100', title: '原作品标题', topic: '原选题', publishedAt: '2026-10-23T00:00:00+08:00' });
  const preview = await service.previewImport(project, { accountId: account.id, fileName: '反馈.json', format: 'json', text: '[{"id":"100","likes":0}]', mapping: { postId: 'id', likes: 'likes' }, observedAt: '2026-10-24T00:00:00Z', basis: 'lifetime' });
  await service.confirmImport(project, preview.token);
  return publication;
}

test('选题与发布时间编辑绑定当前项目，可分别改与清空且不改变反馈历史', { skip: process.platform === 'win32' }, async () => {
  const { service, projectPath } = await fixture();
  try {
    const owned = await localPublication(service), other = await localPublication(service, 'other');
    const before = await service.view('owned'), otherBefore = await service.view('other');
    await assert.rejects(service.updatePublication('other', owned.id, { topic: '越界' }), /不属于当前项目/);
    await assert.rejects(service.updatePublication('owned', other.id, { publishedAt: null }), /不属于当前项目/);
    assert.deepEqual(await service.view('other'), otherBefore);
    assert.deepEqual(await service.view('owned'), before);
    const edited = await service.updatePublication('owned', owned.id, { topic: '  新选题  ', publishedAt: '2026-10-24T00:15:00+08:00' });
    assert.equal(edited.topic, '新选题'); assert.equal(edited.publishedAt, '2026-10-23T16:15:00.000Z');
    await service.updatePublication('owned', owned.id, { topic: '第二选题' });
    const topicOnly = (await service.view('owned')).publications[0]!;
    assert.equal(topicOnly.publishedAt, edited.publishedAt);
    await service.updatePublication('owned', owned.id, { publishedAt: null });
    const clearedTime = (await service.view('owned')).publications[0]!;
    assert.equal(clearedTime.topic, '第二选题'); assert.equal(clearedTime.publishedAt, null);
    await service.updatePublication('owned', owned.id, { topic: '  ' });
    const reopened = new OperationsFeedbackService({ projectPath });
    try {
      const after = await reopened.view('owned'), item = after.publications[0]!;
      assert.equal(item.topic, ''); assert.equal(item.publishedAt, null);
      assert.equal(item.id, owned.id); assert.equal(item.title, owned.title); assert.equal(item.platformPostId, owned.platformPostId);
      assert.equal(after.snapshotCount, before.snapshotCount);
      assert.deepEqual(item.history, before.publications[0]!.history);
      assert.deepEqual(item.latest, before.publications[0]!.latest);
      assert.deepEqual(after.summaries[0]!.metrics, before.summaries[0]!.metrics);
    } finally { reopened.dispose(); }
  } finally { service.dispose(); }
});

test('元信息空更新非法值与非法日历时间拒绝，失败不改原字段和历史', { skip: process.platform === 'win32' }, async () => {
  const { service } = await fixture();
  try {
    const publication = await localPublication(service), before = await service.view('owned');
    for (const input of [
      {}, { topic: '长'.repeat(101) }, { topic: 7 }, { publishedAt: '' }, { publishedAt: 'not-a-time' },
      { publishedAt: '2026-10-23T12:00:00' }, { publishedAt: '2026-02-30T12:00:00+08:00' },
      { publishedAt: '2026-02-29T12:00:00Z' },
    ]) {
      await assert.rejects(service.updatePublication('owned', publication.id, input as Parameters<typeof service.updatePublication>[2]), /填写|选题|时间|日期/);
      assert.deepEqual(await service.view('owned'), before);
    }
  } finally { service.dispose(); }
});

test('远程provider更新时间贯通初次确认及后续回收，未知不回退采集时间', { skip: process.platform === 'win32' }, async () => {
  let calls = 0;
  const updatedAt = ['2026-10-20T12:00:00.000Z', '2026-10-21T12:00:00.000Z', null] as const;
  const source: Source = { fetchContents: async () => {
    const index = calls++;
    return { text: JSON.stringify([{ id: '100', likes: index + 1 }]), fileName: '远程反馈.json', coverage: '工程样本', observedAt: `2026-10-${24+index}T00:00:00.000Z`, updatesByPostId: { '100': updatedAt[index] ?? null } };
  } };
  const { service, projectPath } = await fixture(source);
  try {
    const account = await service.addAccount('owned', { platform: 'xhs', name: '本人账号', platformAccountId: 'remote' });
    const remote = await service.fetchYixiaoer('owned', account.id);
    assert.equal((await service.view('owned')).snapshotCount, 0);
    const preview = await service.previewYixiaoer('owned', { token: remote.token, mapping: { postId: 'id', likes: 'likes' }, basis: 'lifetime', confirmedCumulative: true });
    await service.confirmImport('owned', preview.token);
    assert.equal((await service.view('owned')).publications[0]!.latest!.source.updatedAt, updatedAt[0]);
    await service.collectNow('owned', account.id, false);
    await service.collectNow('owned', account.id, false);
    const reopened = new OperationsFeedbackService({ projectPath });
    try {
      const view = await reopened.view('owned'), history = view.publications[0]!.history;
      assert.equal(calls, 3); assert.equal(view.snapshotCount, 3);
      assert.deepEqual(history.map(item=>item.source.updatedAt), updatedAt);
      assert.deepEqual(history.map(item=>item.observedAt), ['2026-10-24T00:00:00.000Z','2026-10-25T00:00:00.000Z','2026-10-26T00:00:00.000Z']);
      assert.equal(history[2]!.source.updatedAt, null);
      assert.notEqual(history[2]!.source.updatedAt, history[2]!.observedAt);
      assert.equal(view.publications[0]!.latest!.metrics.likes.value, 3);
    } finally { reopened.dispose(); }
  } finally { service.dispose(); }
});
