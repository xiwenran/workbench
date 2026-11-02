import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { nativeDevice } from './native.js';

test('实际 Python 入口和其子进程不向随包适配器目录写入字节码', async t => {
  if (process.platform === 'win32') return t.skip('Windows 运行验收后置');
  let python: string;
  try { python = execFileSync('python3', ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).trim(); }
  catch { return t.skip('本机没有可用于契约验证的 Python'); }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'research-entry-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const adapterRoot = path.join(root, 'adapter');
  await fs.mkdir(adapterRoot);
  await fs.mkdir(path.join(root, 'python/bin'), { recursive: true });
  await fs.symlink(python, path.join(root, 'python/bin/python3'));
  await fs.writeFile(path.join(adapterRoot, 'collect_profile.py'), '');
  await fs.writeFile(path.join(adapterRoot, 'sibling.py'), 'VALUE = 1\n');
  await fs.writeFile(path.join(adapterRoot, 'nested.py'), 'VALUE = 2\n');
  await fs.writeFile(path.join(adapterRoot, 'runtime.py'),
    'import json,sys,subprocess,sibling\nfrom pathlib import Path\n' +
    'subprocess.run([sys.executable,"-c","import nested"],cwd=Path(__file__).parent,check=True)\n' +
    'print(json.dumps({"state":"stopped"}))\n');
  const before = (await fs.readdir(adapterRoot)).sort();
  const result = await nativeDevice('status', 'xhs', { runtimeRoot: root, adapterRoot });
  assert.equal(result.state, 'stopped');
  assert.deepEqual((await fs.readdir(adapterRoot)).sort(), before);
});
