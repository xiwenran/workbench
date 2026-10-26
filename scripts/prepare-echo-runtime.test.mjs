import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { tsImport } from 'tsx/esm/api';
const { resolveEchoRuntimeBundle } = await tsImport('../packages/core/src/echo-runtime-bundle.ts', import.meta.url);
import { copyRuntimeDirectory, desktopBuildMode } from './protection-config.mjs';
import { echoPythonDistributions } from './prepare-echo-runtime.mjs';

test('仅声明已有可信清单且在工作台平台矩阵中的发行资源', async () => {
  const { ECHO_RUNTIME_MANIFEST_PINS } = await tsImport('../packages/core/src/echo-runtime-pins.ts', import.meta.url);
  const codex = JSON.parse(await fs.readFile(new URL('../vendor/codex/manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(echoPythonDistributions).sort(), Object.keys(ECHO_RUNTIME_MANIFEST_PINS).sort());
  assert.ok(Object.keys(echoPythonDistributions).every(target => Object.hasOwn(codex.targets, target)));
});

test('实际构建步骤复制冻结Echo程序并验证副本，保护构建不自动下载', async () => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'echo-packaging-')));
  const frozen = path.join(base, 'frozen/echo/runtime/darwin-arm64');
  const entries = { 'source/scripts/example.py': '# bundled fixture\n', 'python/bin/python3': '#!/bin/sh\nexit 0\n' };
  for (const [relative, content] of Object.entries(entries)) { const f = path.join(frozen, relative); await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, content, { mode: 0o700 }); }
  await fs.writeFile(path.join(frozen, 'manifest.json'), JSON.stringify({ schemaVersion: 1, version: 'fixture', platform: 'darwin-arm64', python: 'python/bin/python3', source: 'source', capabilities: ['knowledge-current', 'knowledge-lint'], files: Object.fromEntries(Object.entries(entries).map(([name, content]) => [name, { sha256: createHash('sha256').update(content).digest('hex') }])) }));
  const code = await fs.readFile(new URL('./build-desktop.mjs', import.meta.url), 'utf8');
  const start = code.indexOf("if (codexPlatform === 'darwin' || codexPlatform === 'win32') {"); const end = code.indexOf('await copyRuntimeDirectory(mode.protectedMode', start);
  assert.ok(start > 0 && end > start);
  const execute = new (Object.getPrototypeOf(async function(){}).constructor)('mode', 'codexPlatform', 'codexArch', 'repositoryRoot', 'echoResourceRoot', 'resourceRoot', 'path', 'prepareEchoRuntime', 'resolveEchoRuntimeBundle', 'copyRuntimeDirectory', 'root', 'copyEchoHookSources', 'ECHO_WORKFLOW_HOOK_SOURCES', 'prepareVideoRuntime', code.slice(start, end));
  const resourceRoot = path.join(base, 'packaged');
  const trusted = createHash('sha256').update(await fs.readFile(path.join(frozen, 'manifest.json'))).digest('hex');
  const verify = (root, platform, arch) => resolveEchoRuntimeBundle(root, platform, arch, trusted);
  const args = ['darwin', 'arm64', base, path.join(resourceRoot, 'echo'), resourceRoot, path, async()=>{throw new Error('测试不允许下载')}, verify, copyRuntimeDirectory, base, async()=>{}, {}, async()=>{}];
  await assert.rejects(execute({protectedMode:true}, ...args), /--echo-runtime-root/);
  await execute({protectedMode:true,echoRuntimeRoot:frozen}, ...args);
  const packaged = await verify(resourceRoot, 'darwin', 'arm64');
  assert.equal(packaged.version, 'fixture'); assert.notEqual(packaged.sourceRoot, path.join(frozen,'source'));
  await fs.writeFile(path.join(frozen,'source/scripts/example.py'),'changed source');
  assert.equal(await fs.readFile(path.join(packaged.sourceRoot,'scripts/example.py'),'utf8'), entries['source/scripts/example.py']);
  assert.equal(desktopBuildMode(base,['--protected','darwin','arm64','--run-id=fixture','--echo-runtime-root='+frozen]).echoRuntimeRoot,frozen);
});
