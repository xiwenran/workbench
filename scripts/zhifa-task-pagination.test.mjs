import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createZhifaRuntime } from '../vendor/zhifa/integration-runtime.mjs';

async function queryTasks(mode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zhifa-pages-'));
  const pages = [];
  const runtime = createZhifaRuntime({ root, publishFactsRoot: path.join(root, 'facts'), config: {}, axiosAdapter: async request => {
    assert.equal(request.method, 'get');
    let data;
    if (request.url.includes('/teams')) data = { data: [{ id: 'fixture-team', name: 'fixture' }] };
    else {
      assert.equal(request.url, '/v2/taskSets');
      assert.equal(request.params.size, 200);
      const page = request.params.page;
      pages.push(page);
      if (mode === 'error') throw new Error('fixture network unavailable');
      const current = mode === 'repeat' ? 1 : page;
      const count = mode === 'capped' ? page <= 2 ? 50 : 0 : page > 101 ? 0 : mode === 'short' && page === 101 ? 10 : 200;
      const rows = Array.from({ length: count }, (_, i) => ({ id: `task-${current}-${i}`, taskSetStatus: 'allsuccessful' }));
      if (mode === 'overlap' && page === 2) rows[0].id = 'task-1-0';
      data = { data: { data: rows, ...(mode === 'no-total' ? {} : { totalSize: mode === 'capped' ? 100 : mode === 'zero-change' && page === 2 ? 0 : 20200 }), size: mode === 'capped' ? 50 : 200, page } };
    }
    return { data, status: 200, statusText: 'OK', headers: {}, config: request };
  } });
  await runtime.publisher.ensureLogin({ teamId: 'fixture-team', apiKey: 'fixture-key' });
  try { return { result: await runtime.publisher.getTaskSetStatus('task-101-49'), pages }; }
  finally { runtime.dispose(); }
}

test('真实冻结发布器查询超过100页，末页任务仍可找到', async () => {
  const result = await queryTasks('normal');
  assert.equal(result.result, 'allsuccessful');
  assert.equal(result.pages.length, 101);
});
test('任务分页重复时拒绝判定查无任务', async () => {
  await assert.rejects(queryTasks('repeat'), /分页重复/);
});
test('任务查询网络失败时继续向上报错', async () => {
  await assert.rejects(queryTasks('error'), /fixture network unavailable/);
});
test('任务分页提前变短但总数未读够时停止查询', async () => {
  await assert.rejects(queryTasks('short'), /分页提前结束/);
});
test('跨页部分重复时停止，避免遗漏其他任务', async () => {
  await assert.rejects(queryTasks('overlap'), /分页重复/);
});
test('已知任务总数变为零时仍识别数据变化', async () => {
  await assert.rejects(queryTasks('zero-change'), /总数无效或查询期间发生变化/);
});
test('服务端限制每页50条时继续读到总数，不误认为末页', async () => {
  const result = await queryTasks('capped');
  assert.deepEqual(result.pages, [1,2]);
});
test('缺少总数时拒绝声称核单完整', async () => {
  await assert.rejects(queryTasks('no-total'), /总数未提供/);
});
