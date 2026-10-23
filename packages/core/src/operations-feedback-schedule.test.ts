import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { OperationsFeedbackService } from './operations-feedback.js';

type Source = NonNullable<ConstructorParameters<typeof OperationsFeedbackService>[0]['yixiaoer']>;
function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}
async function fixture(source: Source) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'feedback-schedule-'));
  const projectPath = async (project: string) => { assert.equal(project, 'owned'); return root; };
  const service = new OperationsFeedbackService({ projectPath, projectIds: async () => ['owned'], yixiaoer: source });
  const account = await service.addAccount('owned', { platform: 'xhs', name: '自有样本号', platformAccountId: 'remote-account' });
  return { service, account, root, projectPath };
}
async function bind(service: OperationsFeedbackService, accountId: string) {
  const remote = await service.fetchYixiaoer('owned', accountId);
  const preview = await service.previewYixiaoer('owned', { token: remote.token, mapping: { postId: 'id', likes: 'likes' }, basis: 'lifetime', confirmedCumulative: true });
  assert.deepEqual(await service.confirmImport('owned', preview.token), { duplicate: false, imported: 1 });
}
const batch = (count: number) => ({ text: JSON.stringify([{ id: '100', likes: count }]), observedAt: new Date(Date.UTC(2026, 9, 23, 12, 0, count)).toISOString(), fileName: '调度工程样本.json', coverage: '仅测试样本范围' });

test('手工回收等待确认期间关闭计划，旧runId失效且不新增快照', { skip: process.platform === 'win32', timeout: 15_000 }, async context => {
  let calls = 0;
  const { service, account } = await fixture({ fetchContents: async () => batch(++calls) });
  const entered = gate(), resume = gate();
  try {
    await bind(service, account.id);
    await service.setSchedule('owned', { accountId: account.id, enabled: true, intervalHours: 6 });
    const before = await service.view('owned');
    const confirm = service.confirmImport.bind(service);
    context.mock.method(service, 'confirmImport', async (project: string, token: string) => {
      entered.release();
      await resume.wait;
      return confirm(project, token);
    });
    // scheduled=false 专门覆盖手工回收，不能只依靠 scheduled && !enabled 拦截。
    const work = service.collectNow('owned', account.id, false);
    const rejected = assert.rejects(work, /变化|停止|未保存/);
    await entered.wait;
    const running = (await service.view('owned')).collectionPlans[0]!;
    assert.equal(running.state, 'running'); assert.ok(running.runId);
    await service.setSchedule('owned', { accountId: account.id, enabled: false, intervalHours: 6 });
    const stopped = (await service.view('owned')).collectionPlans[0]!;
    assert.equal(stopped.runId, undefined);
    resume.release();
    await rejected;
    const after = await service.view('owned'), plan = after.collectionPlans[0]!;
    assert.equal(calls, 2);
    assert.equal(after.snapshotCount, before.snapshotCount);
    assert.equal(after.publications[0]!.history.length, 1);
    assert.equal(after.publications[0]!.latest!.metrics.likes.value, 1);
    assert.equal(plan.enabled, false); assert.equal(plan.nextRunAt, null);
    assert.ok(plan.state === 'idle' || plan.state === 'failed');
    assert.match(plan.message, /关闭|停止|变化|未保存/);
  } finally { resume.release(); service.dispose(); }
});

test('dispose中止在途远程预览，迟到响应不产生可确认token', { skip: process.platform === 'win32', timeout: 15_000 }, async () => {
  const entered = gate(), resume = gate();
  let received: AbortSignal | undefined, calls = 0;
  const { service, account } = await fixture({ fetchContents: async input => {
    calls++; received = input.signal;
    entered.release();
    // 故意模拟忽略取消后仍返回的来源，核验服务端结果提交门。
    await resume.wait;
    return batch(calls);
  } });
  let returnedToken: string | undefined;
  try {
    const pending = service.fetchYixiaoer('owned', account.id).then(value => { returnedToken = value.token; return value; });
    const rejected = assert.rejects(pending, /停止|关闭/);
    await entered.wait;
    assert.ok(received); assert.equal(received.aborted, false);
    service.dispose();
    assert.equal(received.aborted, true);
    resume.release(); await rejected;
    assert.equal(returnedToken, undefined);
    const internal = service as unknown as { remotePending: Map<string, unknown>; pending: Map<string, unknown> };
    assert.equal(internal.remotePending.size, 0); assert.equal(internal.pending.size, 0);
    assert.equal((await service.view('owned')).snapshotCount, 0);
    await assert.rejects(service.fetchYixiaoer('owned', account.id), /关闭/);
    assert.equal(calls, 1);
  } finally { resume.release(); service.dispose(); }
});

test('到期计划成功只补一次，保持启用并保存下一次回收时间', { skip: process.platform === 'win32', timeout: 15_000 }, async () => {
  let calls = 0;
  const source = { fetchContents: async () => batch(++calls) };
  const { service, account, root, projectPath } = await fixture(source);
  try {
    await bind(service, account.id);
    await service.setSchedule('owned', { accountId: account.id, enabled: true, intervalHours: 12 });
    const file = path.join(root, 'operations-feedback', 'state.json');
    const persisted = JSON.parse(await readFile(file, 'utf8'));
    persisted.collectionPlans[0].nextRunAt = '2020-01-01T00:00:00.000Z';
    await writeFile(file, JSON.stringify(persisted));
    const started = Date.now();
    await service.runDue();
    const after = await service.view('owned'), plan = after.collectionPlans[0]!;
    assert.equal(calls, 2); assert.equal(after.snapshotCount, 2);
    assert.equal(after.publications[0]!.history.length, 2);
    assert.equal(after.summaries[0]!.metrics.likes.value, 2);
    assert.equal(plan.enabled, true); assert.equal(plan.state, 'success');
    assert.equal(plan.lastSuccessAt, batch(2).observedAt);
    assert.ok(plan.lastAttemptAt); assert.ok(plan.nextRunAt);
    assert.ok(Date.parse(plan.nextRunAt) >= started + 12 * 3_600_000);
    assert.ok(Date.parse(plan.nextRunAt) <= Date.now() + 12 * 3_600_000);
    await service.runDue();
    assert.equal(calls, 2);
    const reopened = new OperationsFeedbackService({ projectPath, projectIds: async () => ['owned'], yixiaoer: source });
    try {
      const restored = await reopened.view('owned');
      assert.equal(restored.snapshotCount, 2);
      assert.equal(restored.collectionPlans[0]!.enabled, true);
      assert.equal(restored.collectionPlans[0]!.nextRunAt, plan.nextRunAt);
      await reopened.runDue(); assert.equal(calls, 2);
    } finally { reopened.dispose(); }
  } finally { service.dispose(); }
});
