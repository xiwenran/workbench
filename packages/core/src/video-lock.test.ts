import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { acquireVideoLock } from './video-lock.js';

test('整任务持锁期间其他执行端不能进入，释放后才能接手', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'video-lock-'));
  const release = await acquireVideoLock(root, '.execution-lock');
  const probe = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `import {acquireVideoLock} from ${JSON.stringify(new URL('./video-lock.ts', import.meta.url).href)}; try {await acquireVideoLock(${JSON.stringify(root)}, '.execution-lock'); process.exit(2)} catch(e) {console.log(e.message)}`], { encoding: 'utf8' });
  assert.equal(probe.status, 0); assert.match(probe.stdout, /另一执行端/);
  await release(); const next = await acquireVideoLock(root, '.execution-lock'); await next();
});

test('只回收同机已退出的锁，外机和不完整登记保留现场', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'video-lock-'));
  const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  const file = path.join(root, '.write-lock');
  await fs.writeFile(file, JSON.stringify({ pid: exited.pid, host: os.hostname(), nonce: 'old' }));
  const release = await acquireVideoLock(root, '.write-lock'); await release();
  await fs.writeFile(file, JSON.stringify({ pid: exited.pid, host: 'other-machine' }));
  await assert.rejects(acquireVideoLock(root, '.write-lock'), /归属待核对/);
  await fs.writeFile(file, '');
  await assert.rejects(acquireVideoLock(root, '.write-lock'), /登记完整/);
});
