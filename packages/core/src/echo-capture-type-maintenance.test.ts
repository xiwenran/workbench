import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { auditCaptureTypes, CAPTURE_TYPE_FILES } from './echo-capture-type-maintenance.js';
const python = process.env.CAPTURE_MAINTENANCE_PYTHON;
const source = process.env.CAPTURE_MAINTENANCE_SOURCE;
async function fixture() {
  assert.ok(python); assert.ok(source);
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'capture-maintenance-')));
  const root = path.join(temp, 'source'), runtime = path.join(temp, 'runtime');
  for (const base of [root, runtime]) for (const file of CAPTURE_TYPE_FILES) { const target = path.join(base, file); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.copyFile(path.join(source, file), target); }
  const deps = { python, runtimeSourceRoot: runtime, assertRuntime: async () => {} };
  return { root, runtime, run: () => auditCaptureTypes(async () => root, deps), deps };
}
const skip = !python || !source;
test('三份一致且运行镜像相同，静态核对没有写入', { skip }, async () => {
  const f = await fixture(), before = await Promise.all(CAPTURE_TYPE_FILES.map(file => fs.readFile(path.join(f.root, file))));
  const result = await f.run(); assert.equal(result.state, 'consistent', JSON.stringify(result)); assert.equal(result.codeVersion, 'known'); assert.equal(result.documentationCandidate, undefined);
  for (let i = 0; i < CAPTURE_TYPE_FILES.length; i++) assert.deepEqual(await fs.readFile(path.join(f.root, CAPTURE_TYPE_FILES[i]!)), before[i]);
});
test('类型变更漏文档提供完整修正文稿，运行镜像保留旧包', { skip }, async () => {
  const f = await fixture(); await fs.appendFile(path.join(f.root, CAPTURE_TYPE_FILES[0]), '  - {route: new-type, flow: plan, target: 新目录, write_mode: create}\n');
  const result = await f.run(); assert.equal(result.state, 'needs_review'); assert.deepEqual(result.runtimeDifferences, [CAPTURE_TYPE_FILES[0]]); assert.match(result.documentationCandidate!.content, /\| new-type \|/); assert.match(result.handoffPrompt!, /运行包/);
  assert.doesNotMatch(await fs.readFile(path.join(f.runtime, CAPTURE_TYPE_FILES[0]), 'utf8'), /new-type/);
});
test('脚本漏派生或语法错误可见，未知脚本仅静态检查且不执行', { skip }, async () => {
  const f = await fixture(), file = path.join(f.root, CAPTURE_TYPE_FILES[1]); const original = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, original.replace('frozenset(\n    {entry["script_type"] for entry in _TYPE_ENTRIES} | {"note"}\n)', 'frozenset({"note"})') + '\nraise RuntimeError("候选脚本绝不能执行")\n');
  let result = await f.run(); assert.equal(result.state, 'needs_review'); assert.equal(result.codeVersion, 'requires_release_validation'); assert.match(result.issues.join(''), /派生逻辑/);
  await fs.writeFile(file, original + '\ninvalid syntax !\n'); result = await f.run(); assert.equal(result.state, 'invalid'); assert.match(result.reason, /核对失败/);
});
test('恶意 YAML、重复字段／别名／脚本别名、越界路径均拒绝', { skip }, async () => {
  for (const content of ['types: !!python/object/apply:os.system ["touch never"]', 'types: []\ntypes: []', 'types: &a [*a]', 'types: [{route: one, script_type: duplicate, flow: plan, target: A}, {route: two, script_type: duplicate, flow: plan, target: B}]', 'types: [{route: one, flow: plan, target: ../outside}]']) {
    const f = await fixture(); await fs.writeFile(path.join(f.root, CAPTURE_TYPE_FILES[0]), content); assert.equal((await f.run()).state, 'invalid');
  }
});
test('未连接／缺源／运行资源未核验／链接显式展示', { skip }, async () => {
  assert.equal((await auditCaptureTypes(async () => { throw Object.assign(new Error('未连接'), { code: 'MAINTENANCE_NOT_CONFIGURED' }); })).state, 'not_connected');
  const f = await fixture(); assert.equal((await auditCaptureTypes(async () => path.join(f.root, 'missing'), f.deps)).state, 'missing');
  assert.equal((await auditCaptureTypes(async () => f.root)).state, 'unavailable');
  const link = f.root + '-link'; await fs.symlink(f.root, link); assert.equal((await auditCaptureTypes(async () => link, f.deps)).state, 'unavailable');
  assert.equal((await auditCaptureTypes(async () => f.root, { ...f.deps, assertRuntime: async () => { throw new Error('资源校验失败'); } })).state, 'unavailable');
});
test('已有来源连接调用固定类型入口，断开明确不可核对', { skip }, async () => {
  const f = await fixture();
  await fs.mkdir(path.join(f.root, 'config')); await fs.mkdir(path.join(f.root, 'docs'));
  await fs.writeFile(path.join(f.root, 'config/AGENTS.md'), '# 规则'); await fs.writeFile(path.join(f.root, 'config/CLAUDE.md'), '# 规则'); await fs.writeFile(path.join(f.root, 'docs/obsidian-sync-map.yml'), 'fixture');
  const { EchoMaintenanceSource } = await import('./echo-maintenance-source.js');
  const service = new EchoMaintenanceSource(path.join(f.root, 'app'), undefined, f.deps);
  assert.equal((await service.captureTypes()).state, 'not_connected');
  await service.setRoot({ root: f.root }); assert.equal((await service.captureTypes()).state, 'consistent');
  await service.disconnect(); assert.equal((await service.captureTypes()).state, 'not_connected');
});
