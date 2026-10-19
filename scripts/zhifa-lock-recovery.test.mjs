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
