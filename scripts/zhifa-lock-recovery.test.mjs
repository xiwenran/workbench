import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const moduleUrl = pathToFileURL(path.resolve('vendor/zhifa/integration-runtime.mjs')).href;
const { createZhifaRuntime } = await import(moduleUrl);
const config = { feishu: { appId: 'fixture', appSecret: 'fixture', appToken: 'fixture-base', tableId: 'fixture-table' }, yixiaoer: {}, aiWriting: { enabled: false }, schedule: {} };
const record = { recordId: 'fixture-record', xiaohongshuStatus: '待发布', serverModifiedTime: 100 };

test('工作台冻结知发模块：真实发布许可入口自动恢复旧锁，未决尝试仍不能重发', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-lock-'));
  const options = { root, publishFactsRoot: path.join(root, 'facts'), config };
  const scheduler = createZhifaRuntime(options).getScheduler();
  scheduler.loadCurrentPendingRecord = async () => record;
  const scope = scheduler.getPublishScope(record, 'xiaohongshu');
  const permit = await scheduler.prepareRecordPermit(record.recordId);
  const snapshot = { status: '待发布', publishTimeMs: 1000, accountId: 'fixture-account', accountName: 'fixture-account', contentHash: 'fixture-content' };
  const attempt = scheduler.publishAttempts.claim(scope, permit.permitId, snapshot);
  scheduler.publishAttempts.beginSubmission(scope, attempt.attemptId, snapshot);
  const before = fs.readFileSync(scheduler.publishAttempts._paths(scope).state);
  const script = `import {createZhifaRuntime} from ${JSON.stringify(moduleUrl)};const s=createZhifaRuntime(${JSON.stringify(options)}).getScheduler();s.loadCurrentPendingRecord=async()=>(${JSON.stringify(record)});s.publishAttempts._write=()=>process.exit(42);await s.prepareRecordPermit('fixture-record');`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(child.status, 42, child.stderr);
  const lockFile = path.join(options.publishFactsRoot, 'publish-attempts/mutation.lock');
  const lockBytes = fs.readFileSync(lockFile);
  const lock = JSON.parse(lockBytes);
  const resumed = await scheduler.prepareRecordPermit(record.recordId);
  assert.equal(resumed.permitId, permit.permitId);
  assert.deepEqual(fs.readFileSync(scheduler.publishAttempts._paths(scope).state), before);
  assert.deepEqual(fs.readFileSync(path.join(options.publishFactsRoot, 'publish-attempts/retired-locks', `recovered-${lock.owner}`, 'mutation.json')), lockBytes);
  assert.throws(() => scheduler.publishAttempts.claim(scope, permit.permitId, snapshot), error => error.code === 'PERMIT_USED');
  assert.equal(scheduler.publishAttempts.read(scope).attempts[attempt.attemptId].state, 'submitting');
  assert.equal(scheduler.running, false);
});

function fixtureScheduler() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-disk-full-'));
  const scheduler = createZhifaRuntime({ root, publishFactsRoot: path.join(root, 'facts'), config }).getScheduler();
  scheduler.loadCurrentPendingRecord = async () => record;
  return scheduler;
}
function failStateOpen() {
  const original = fs.openSync;
  let hits = 0;
  fs.openSync = (file, ...args) => {
    if (String(file).endsWith('.state.tmp')) {
      hits++;
      throw Object.assign(new Error('fixture state disk full'), { code: 'ENOSPC' });
    }
    return original(file, ...args);
  };
  return { restore: () => { fs.openSync = original; }, hits: () => hits };
}
const diskSnapshot = { status: '待发布', publishTimeMs: 1000, accountId: 'fixture-account', accountName: 'fixture-account', contentHash: 'fixture-content' };

test('工作台真实许可入口：首次事实创建 ENOSPC 后同进程继续，不遗留无事实目录', async () => {
  const scheduler = fixtureScheduler();
  const fault = failStateOpen();
  try { await assert.rejects(scheduler.prepareRecordPermit(record.recordId), error => error.code === 'ENOSPC'); }
  finally { fault.restore(); }
  assert.equal(fault.hits(), 1);
  const scope = scheduler.getPublishScope(record, 'xiaohongshu');
  assert.equal(fs.existsSync(scheduler.publishAttempts._paths(scope).dir), false);
  const permit = await scheduler.prepareRecordPermit(record.recordId);
  assert.ok(permit.permitId);
  assert.equal(scheduler.publishAttempts.read(scope).frozen, false);
  const attempt = scheduler.publishAttempts.claim(scope, permit.permitId, diskSnapshot);
  assert.ok(attempt.attemptId);
  assert.throws(() => scheduler.publishAttempts.claim(scope, permit.permitId, diskSnapshot), error => error.code === 'PERMIT_USED');
  assert.equal(Object.keys(scheduler.publishAttempts.read(scope).attempts).length, 1);
  assert.equal(scheduler.running, false);
});

test('工作台未知提交回执 ENOSPC 后恢复许可仍保留 submitting，阻止重发', async () => {
  const scheduler = fixtureScheduler();
  const scope = scheduler.getPublishScope(record, 'xiaohongshu');
  const permit = await scheduler.prepareRecordPermit(record.recordId);
  const attempt = scheduler.publishAttempts.claim(scope, permit.permitId, diskSnapshot);
  scheduler.publishAttempts.beginSubmission(scope, attempt.attemptId, diskSnapshot);
  const fault = failStateOpen();
  try {
    assert.throws(() => scheduler.publishAttempts.recordAccepted(scope, attempt.attemptId, { taskId: 'unpersisted-task' }), error => error.code === 'ENOSPC');
  } finally { fault.restore(); }
  assert.equal(fault.hits(), 1);
  assert.equal((await scheduler.prepareRecordPermit(record.recordId)).permitId, permit.permitId);
  const saved = scheduler.publishAttempts.read(scope);
  assert.equal(saved.attempts[attempt.attemptId].state, 'submitting');
  assert.equal(saved.attempts[attempt.attemptId].taskId, null);
  assert.equal(Object.keys(saved.attempts).length, 1);
  assert.throws(() => scheduler.publishAttempts.claim(scope, permit.permitId, diskSnapshot), error => error.code === 'PERMIT_USED');
  assert.throws(() => scheduler.publishAttempts.issuePermit(scope, { source: 'manual', intentId: 'retry' }), error => error.code === 'OLD_UNRESOLVED');
  assert.equal(scheduler.running, false);
});

test('工作台同进程恢复归档再次 ENOSPC，后继仍恢复且只占用一次许可', async () => {
  const scheduler = fixtureScheduler();
  const scope = scheduler.getPublishScope(record, 'xiaohongshu');
  const permit = await scheduler.prepareRecordPermit(record.recordId);
  const fault = failStateOpen();
  try { assert.throws(() => scheduler.publishAttempts.claim(scope, permit.permitId, diskSnapshot), error => error.code === 'ENOSPC'); }
  finally { fault.restore(); }
  const rename = fs.renameSync;
  let hits = 0;
  fs.renameSync = (from, to) => {
    if (String(from).endsWith('mutation.lock')) {
      hits++;
      throw Object.assign(new Error('fixture recovery disk full'), { code: 'ENOSPC' });
    }
    return rename(from, to);
  };
  try { await assert.rejects(scheduler.prepareRecordPermit(record.recordId), error => error.code === 'ENOSPC'); }
  finally { fs.renameSync = rename; }
  assert.equal(hits, 1);
  assert.equal((await scheduler.prepareRecordPermit(record.recordId)).permitId, permit.permitId);
  assert.ok(scheduler.publishAttempts.claim(scope, permit.permitId, diskSnapshot).attemptId);
  assert.throws(() => scheduler.publishAttempts.claim(scope, permit.permitId, diskSnapshot), error => error.code === 'PERMIT_USED');
  assert.equal(Object.keys(scheduler.publishAttempts.read(scope).attempts).length, 1);
  assert.equal(scheduler.publishAttempts.read(scope).frozen, false);
  assert.equal(scheduler.running, false);
});
