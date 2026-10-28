import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readComponentCatalog } from './package-runtime-components.mjs';
import { rebaseComponentCatalog, rebasedPrefixes } from './rebase-component-catalog.mjs';
import { assertBaseCompatible } from './release-desktop.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const catalogFile = path.join(root, '.tmp/light-share-20261027/components-final/darwin-arm64/catalog.json');
const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const available = await fs.access(catalogFile).then(() => true, () => false);

test('只重算商品与抖音草稿主包资源，组件条目与其他主包资源原样保留，发布检查认可', { skip: !available && '本机无已发布清单' }, async () => {
  const output = path.join(await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rebase-catalog-'))), 'out');
  const result = await rebaseComponentCatalog({ catalogFile, commit: head, output });
  const before = (await readComponentCatalog(catalogFile, {})).catalog, after = (await readComponentCatalog(result.catalogFile, {})).catalog;
  assert.equal(result.componentsUnchanged, true);
  assert.equal(after.sourceCommit, before.sourceCommit);
  assert.equal(after.release, before.release);
  assert.equal(after.baseSourceCommit, head);
  assert.ok([...result.changed, ...result.removed].every(name => rebasedPrefixes.some(prefix => name.startsWith(`${prefix}/`))));
  for (const name of result.changed) assert.equal((await fs.readFile(path.join(output, 'base', name))).length, after.baseFiles[name].bytes);
  assert.throws(() => assertBaseCompatible(root, before.sourceCommit, head), /主包静态资源来源已变化/);
  assertBaseCompatible(root, before.sourceCommit, head, head);
  assert.throws(() => assertBaseCompatible(root, before.sourceCommit, head, before.sourceCommit), /来源与本次提交不符/);
});
