import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveEchoRuntimeBundle } from './echo-runtime-bundle.js';
import { KnowledgeLibrary } from './knowledge-library.js';
import { KnowledgeCurrentReader } from './knowledge-current-reader.js';
import { KnowledgeSaveService } from './knowledge-save-service.js';
import { KnowledgeLintService } from './knowledge-lint-service.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
async function load(f: { root: string; bundle: string }) { return resolveEchoRuntimeBundle(f.root, process.platform, process.arch, hash(await fs.readFile(path.join(f.bundle, 'manifest.json'), 'utf8'))); }
async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'echo-runtime-')));
  const bundle = path.join(root, 'echo', 'runtime', `${process.platform}-${process.arch}`);
  const files = { 'source/scripts/sample.py': 'print("sample")\n', 'python/bin/python3': '#!/bin/sh\nexit 0\n' };
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(bundle, relative); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, content, { mode: 0o700 });
  }
  const manifest = { schemaVersion: 1, version: 'fixture', platform: `${process.platform}-${process.arch}`, python: 'python/bin/python3', source: 'source', capabilities: ['knowledge-current'], files: Object.fromEntries(Object.entries(files).map(([p, content]) => [p, { sha256: hash(content) }])) };
  const save = () => fs.writeFile(path.join(bundle, 'manifest.json'), JSON.stringify(manifest)); await save();
  return { root, bundle, manifest, save };
}
test('随包运行资源返回包内源码与Python路径，不查找本机Echo或全局Python', async () => {
  const f = await fixture(); const r = await load(f);
  assert.equal(r.sourceRoot, path.join(f.bundle, 'source')); assert.deepEqual(r.pythonCandidates, [path.join(f.bundle, 'python/bin/python3')]);
});
test('缺资源、篡改、外部链接和越界清单均明确拒绝，不回退到全局安装', async () => {
  const f = await fixture(); await fs.writeFile(path.join(f.bundle, 'source/scripts/sample.py'), 'changed');
  await assert.rejects(load(f), /校验/);
  f.manifest.python = '../outside'; await f.save(); await assert.rejects(load(f), /路径/);
  f.manifest.python = 'python/bin/python3'; await f.save();
  await fs.rename(path.join(f.bundle, 'source/scripts/sample.py'), path.join(f.root, 'original.py'));
  await fs.symlink(path.join(f.root, 'original.py'), path.join(f.bundle, 'source/scripts/sample.py'));
  await assert.rejects(load(f), /链接/);
  await assert.rejects(resolveEchoRuntimeBundle(path.join(f.root, 'missing')), /缺失/);
});

test('解释器会自动加载的额外文件必须进入固定清单，拒绝未列出的sitecustomize', async () => {
  const f = await fixture();
  await fs.writeFile(path.join(f.bundle, 'python/sitecustomize.py'), '# unexpected startup code');
  await assert.rejects(load(f), /清单与实际文件不一致/);
});

test('自声明文件哈希不能冒充可信运行包，替换清单与代码一起修改仍拒绝', async () => {
  const f = await fixture(); const trusted = hash(await fs.readFile(path.join(f.bundle, 'manifest.json'), 'utf8'));
  await fs.writeFile(path.join(f.bundle, 'python/bin/python3'), 'altered');
  f.manifest.files['python/bin/python3'].sha256 = hash('altered'); await f.save();
  await assert.rejects(resolveEchoRuntimeBundle(f.root, process.platform, process.arch, trusted), /已核验版本/);
});

test('资源不可用时原生读取、保存与巡检均先拒绝，不读取原库', async () => {
  const f = await fixture(); const library = new KnowledgeLibrary(f.root); let reads = 0;
  library.status = async () => { reads++; throw new Error('不应读取连接或知识页'); };
  const unavailable = async () => { throw new Error('resource-unavailable'); };
  const reader = new KnowledgeCurrentReader(library, f.root, f.root, [], unavailable);
  await assert.rejects(reader.read({ path: 'page.md' }), /resource-unavailable/);
  const saver = new KnowledgeSaveService(library, async () => { throw new Error('不应读取项目'); }, Date.now, undefined, unavailable);
  await assert.rejects(saver.preview({}), /resource-unavailable/);
  const lint = new KnowledgeLintService(library, { assertResources: unavailable });
  await assert.rejects(lint.run(), /resource-unavailable/);
  assert.equal(reads, 0);
});
