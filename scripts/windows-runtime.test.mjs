import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { tsImport } from 'tsx/esm/api';
import { execute, extractWheel, sha256 } from './windows-runtime-common.mjs';

test('项目内十份 Echo 冻结源码与业务固定摘要逐一对应', async () => {
  const { CURRENT_CAPTURE_SOURCES } = await tsImport('../packages/core/src/knowledge-current-capture.ts', import.meta.url);
  const { LINT_SOURCE_HASHES } = await tsImport('../packages/core/src/knowledge-lint-service.ts', import.meta.url);
  const sources = { ...CURRENT_CAPTURE_SOURCES, ...Object.fromEntries(Object.entries(LINT_SOURCE_HASHES).map(([name, hash]) => [`scripts/obsidian_lint/${name}`, hash])) };
  assert.equal(Object.keys(sources).length, 10);
  for (const [name, hash] of Object.entries(sources)) assert.equal(sha256(await fs.readFile(new URL(`../resources/echo-runtime-sources/${name}`, import.meta.url))), hash, name);
});

test('Windows 视频锁只选择 cp313 Windows x64 或纯 Python wheel，保留独立原生 Canvas', async () => {
  const lock = JSON.parse(await fs.readFile(new URL('../vendor/video/runtime-lock.json', import.meta.url), 'utf8'));
  const target = lock.targets['win32-x64'];
  assert.equal(target.pythonSource, 'echo/runtime/win32-x64/python/python.exe');
  assert.equal(target.canvasNative.package, 'canvas-win32-x64-msvc');
  assert.equal(target.pythonWheels.length, 9);
  for (const wheel of target.pythonWheels) assert.match(wheel.filename, /(?:cp313-cp313-win_amd64|py3-none-any)\.whl$/);
  for (const [name, tool] of Object.entries(target.tools)) { assert.ok(tool.entry.endsWith(`/bin/${name}.exe`)); assert.match(tool.binarySha256, /^[a-f0-9]{64}$/); assert.ok(tool.url.includes('/autobuild-2026-10-26-14-25/')); }
});

test('wheel 解包拒绝越界与 Windows 驱动器路径，重跑保留相同文件且拒绝覆盖', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'windows-wheel-'));
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const archive = path.join(root, 'fixture.whl');
  const output = path.join(root, 'output');
  const make = name => execute(python, ['-I', '-B', '-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr(sys.argv[2],"fixture"); z.close()', archive, name]);
  for (const name of ['../escape.txt', 'C:escape.txt', 'foo\\escape.txt']) { await make(name); await assert.rejects(extractWheel(python, archive, output), /unsafe wheel member/); }
  await make('package/module.py');
  await extractWheel(python, archive, output);
  await extractWheel(python, archive, output);
  await fs.writeFile(path.join(output, 'package/module.py'), 'other');
  await assert.rejects(extractWheel(python, archive, output), /wheel destination differs/);
});
