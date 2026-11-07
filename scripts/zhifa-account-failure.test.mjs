import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createZhifaRuntime } from '../vendor/zhifa/integration-runtime.mjs';

async function fixture(mode = 'expired') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zhifa-account-failure-')));
  const name = '测试账号', id = 'fixture-account';
  let remote = { recordId: 'fixture-record', title: '账号失败回写测试', description: '正文', tags: [], attachments: [], videoCover: [], contentType: '图文', xiaohongshuAccount: name, xiaohongshuStatus: '待发布', xiaohongshuPublishChannel: '蚁小二', publishTime: new Date(Date.now() - 60000).toISOString(), serverModifiedTime: 1, note: '保留人工备注' };
  const calls = { writes: [], requests: [], changeRecord: false, failWrite: false };
  const runtime = createZhifaRuntime({ root, publishFactsRoot: path.join(root, 'facts'), config: { feishu: { appId: 'fixture-app', appSecret: 'fixture-secret', appToken: 'fixture-base', tableId: 'fixture-table' }, yixiaoer: { apiKey: 'fixture-key', teamId: 'fixture-team' }, isMasterPublisher: true, accountMapping: { xiaohongshu: mode === 'missing' ? {} : { [name]: id } } }, axiosAdapter: async request => {
    calls.requests.push({ method: request.method, url: request.url, params: request.params });
    assert.equal(request.method, 'get', '账号失败不得提交发布任务');
    let data;
    if (request.url === '/teams') data = [{ id: 'fixture-team', name: 'fixture' }];
    else if (request.url === '/v2/platform/accounts') {
      assert.equal(request.params.loginStatus, undefined, '按完整账号中的真实 status 判断，不以筛选遗漏冒充失效');
      if (mode === 'network') throw new Error('fixture network failure');
      if (calls.changeRecord) remote = { ...remote, xiaohongshuAccount: '其他账号', serverModifiedTime: 2 };
      data = { data: mode === 'removed' ? [] : [{ id, status: mode === 'unknown' ? undefined : mode === 'normal' ? 1 : 2 }], totalSize: mode === 'removed' ? 0 : 1 };
    } else throw new Error('fixture task lookup stopped');
    return { data: { data }, status: 200, statusText: 'OK', headers: {}, config: request };
  } });
  runtime.authorize('xiaohongshu', [name], mode === 'missing' ? {} : { [name]: id });
  await runtime.publisher.ensureLogin({ apiKey: 'fixture-key', teamId: 'fixture-team' });
  const scheduler = runtime.getScheduler();
  scheduler.loadCurrentPendingRecord = async () => structuredClone(remote);
  scheduler.feishu.downloadAllAttachments = async () => [];
  scheduler.feishu.updateRecord = async (recordId, fields, platform, options) => {
    calls.writes.push({ recordId, fields, platform, options });
    if (calls.failWrite) throw new Error('fixture write unavailable');
    remote = { ...remote, xiaohongshuStatus: fields['小红书发布状态'], note: fields['备注'], serverModifiedTime: remote.serverModifiedTime + 1 };
  };
  const scope = scheduler.getPublishScope(remote, 'xiaohongshu');
  return { runtime, scheduler, calls, scope, remote: () => remote, run: () => scheduler.processSingleRecord(structuredClone(remote)) };
}

for (const [mode, reason] of [['expired', '登录失效'], ['missing', '未建立映射'], ['removed', '当前团队']]) {
  test(`真实发布入口：${mode} 生成失败事实，同次写回状态和原因`, async () => {
    const f = await fixture(mode);
    const result = await f.run();
    assert.equal(result.failed, 1); assert.equal(result.deferred, 0);
    assert.equal(f.remote().xiaohongshuStatus, '发布失败');
    assert.match(f.remote().note, new RegExp(reason)); assert.match(f.remote().note, /保留人工备注/);
    assert.equal(f.calls.writes.length, 1); assert.equal(f.calls.writes[0].options.noRetry, true);
    const attempt = Object.values(f.scheduler.publishAttempts.read(f.scope).attempts)[0];
    assert.equal(attempt.state, 'failed_confirmed'); assert.equal(attempt.taskId, null); assert.equal(attempt.sync.state, 'synced');
    await f.scheduler.syncAttemptResult(f.scope, attempt.attemptId);
    assert.equal(f.calls.writes.length, 1, '重复同步不重复追加备注');
    f.runtime.dispose();
  });
}

for (const mode of ['unknown', 'network', 'normal']) test(`账号 ${mode} 不伪造登录失效或失败回写`, async () => {
  const f = await fixture(mode); const result = await f.run();
  assert.equal(result.failed, 0); assert.equal(result.deferred, 1); assert.equal(f.calls.writes.length, 0);
  assert.equal(Object.keys(f.scheduler.publishAttempts.read(f.scope).attempts).length, 0);
  f.runtime.dispose();
});

test('校验期间账号变化时保留新人工意图，不回写旧错误', async () => {
  const f = await fixture(); f.calls.changeRecord = true; await f.run();
  assert.equal(f.calls.writes.length, 0); assert.equal(f.remote().xiaohongshuAccount, '其他账号');
  f.runtime.dispose();
});

test('飞书写失败时保留失败事实，恢复后仅补状态和备注', async () => {
  const f = await fixture(); f.calls.failWrite = true;
  assert.equal((await f.run()).failed, 1);
  const attempt = Object.values(f.scheduler.publishAttempts.read(f.scope).attempts)[0];
  assert.equal(attempt.sync.state, 'failed'); assert.equal(f.remote().xiaohongshuStatus, '待发布');
  f.calls.failWrite = false; await f.scheduler.syncAttemptResult(f.scope, attempt.attemptId);
  assert.equal(f.remote().xiaohongshuStatus, '发布失败'); assert.match(f.remote().note, /登录失效/);
  assert.equal(f.calls.requests.filter(x => x.url.includes('taskSets')).length, 0);
  f.runtime.dispose();
});
