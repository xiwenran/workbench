import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { git, sha, hashFile, freezeSource, hashTree, createOwnedRun, cleanupOwnedRun, reacquireOwnedRun, validReceipt, runStage, sampleVolumeUsage, inputFingerprint, releaseBuildEnvironment } from './release-desktop-state.mjs';
import { releaseOptions, assertBaseCompatible, readAcceptance, restoreBase, acceptAndClean } from './release-desktop.mjs';
import { verifyFrozenSource } from './protection-config.mjs';
import { componentMounts } from './package-runtime-components.mjs';

const temporary = async () => fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-release-test-')));
async function writeZip(file, contents = 'complete-fixture') { const zip = new JSZip(); zip.file('entry.txt', contents); await fs.writeFile(file, await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' })); }
async function repository() {
  const root = await temporary(); git(root, ['init', '--quiet']);
  await fs.writeFile(path.join(root, 'source.txt'), 'committed');
  git(root, ['add', 'source.txt']);
  git(root, ['-c', 'user.name=Release test', '-c', 'user.email=test@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'fixture']);
  return { root, commit: git(root, ['rev-parse', 'HEAD']).trim() };
}
test('入口要求精确平台、新输出、受信目录；清理须显式接受', () => {
  const args = ['--target=win32-x64', '--component-catalog=/fixture/catalog.json', '--output=/fixture/out'];
  assert.equal(releaseOptions(args).channel, 'candidate');
  assert.equal(releaseOptions([...args, '--accept-and-clean']).clean, true);
  assert.throws(() => releaseOptions([...args, '--target=darwin-arm64']), /重复/);
  assert.throws(() => releaseOptions([...args, '--unknown=1']), /未知/);
  assert.throws(() => releaseOptions(['--target=linux-x64']), /target/);
});
test('操作人接受已核验ZIP即可清理自有层；未运行的实机与升级验收仍为not-run', async () => {
  const parent = await temporary(), output = await temporary(), run = await createOwnedRun(parent);
  const zip = path.join(output, 'final.zip'); await writeZip(zip); const zipHash = await hashFile(zip);
  const receipt = { schema: 1, status: 'complete', inputKey: 'fixture', files: { 'final.zip': await hashFile(zip) }, disk: {}, runtimeValidation: 'not-run', upgradeValidation: 'not-run' };
  await fs.writeFile(path.join(output, 'release-receipt.json'), JSON.stringify(receipt));
  await acceptAndClean({ receipt, output, run, volume: parent });
  assert.equal(receipt.cleanup, 'owned-temporary-tree-removed');
  assert.equal(receipt.runtimeValidation, 'not-run'); assert.equal(receipt.upgradeValidation, 'not-run');
  assert.equal(await hashFile(zip), zipHash);
  await assert.rejects(fs.access(run.directory), /ENOENT/);
});
test('冻结还原指定commit，保留当前dirty文件；额外输入、模式与类型变化拒绝', async () => {
  const { root, commit } = await repository(), destination = path.join(root, 'frozen');
  await fs.writeFile(path.join(root, 'source.txt'), 'dirty-user-work');
  await freezeSource(root, commit, destination);
  assert.equal(await fs.readFile(path.join(root, 'source.txt'), 'utf8'), 'dirty-user-work');
  assert.equal(await fs.readFile(path.join(destination, 'source.txt'), 'utf8'), 'committed');
  const mode = { sourceRoot: destination, sourceCommit: commit };
  assert.equal((await verifyFrozenSource(root, mode)).trackedFiles, 1);
  await fs.chmod(path.join(destination, 'source.txt'), 0o755);
  await assert.rejects(verifyFrozenSource(root, mode), /权限/);
  await fs.chmod(path.join(destination, 'source.txt'), 0o644);
  await fs.writeFile(path.join(destination, 'extra.js'), 'untracked input');
  await assert.rejects(verifyFrozenSource(root, mode), /额外/);
});
test('实际依赖字节和执行权限改变会改变指纹，外部链接内容也被计入', async () => {
  const root = await temporary(), external = await temporary(), file = path.join(root, 'dependency.js');
  await fs.writeFile(file, 'original'); await fs.writeFile(path.join(external, 'entry'), 'one');
  await fs.symlink(external, path.join(root, 'external'));
  const first = await hashTree(root); await fs.writeFile(path.join(external, 'entry'), 'two');
  assert.notEqual(await hashTree(root), first);
  const second = await hashTree(root); await fs.chmod(file, 0o755);
  assert.notEqual(await hashTree(root), second);
});
test('两次工具调用ID变化保持同一输入key；真实构建环境变化必须改变key', async () => {
  const { root, commit } = await repository();
  for (const relative of ['scripts', 'packages/core/src', 'apps/desktop/src', 'node_modules']) await fs.mkdir(path.join(root, relative), { recursive: true });
  const originalCall = process.env.CODEX_TOOL_CALL_ID, originalBuild = process.env.VITE_RELEASE_TEST_INPUT;
  try {
    process.env.CODEX_TOOL_CALL_ID = 'first-call'; process.env.VITE_RELEASE_TEST_INPUT = 'one';
    const first = await inputFingerprint(root, { commit });
    process.env.CODEX_TOOL_CALL_ID = 'second-call';
    assert.equal(await inputFingerprint(root, { commit }), first);
    process.env.VITE_RELEASE_TEST_INPUT = 'two';
    assert.notEqual(await inputFingerprint(root, { commit }), first);
  } finally {
    if (originalCall === undefined) delete process.env.CODEX_TOOL_CALL_ID; else process.env.CODEX_TOOL_CALL_ID = originalCall;
    if (originalBuild === undefined) delete process.env.VITE_RELEASE_TEST_INPUT; else process.env.VITE_RELEASE_TEST_INPUT = originalBuild;
  }
});
test('实际阶段子进程收到的环境与指纹使用的规范化环境逐项一致', async () => {
  const root = await temporary(), measurements = [], expected = sha(JSON.stringify(Object.entries(releaseBuildEnvironment()).sort()));
  const program = `const {createHash}=require('node:crypto'); const e=Object.entries(process.env).sort(); console.log(JSON.stringify({digest:createHash('sha256').update(JSON.stringify(e)).digest('hex'), hasCallId:Object.hasOwn(process.env,'CODEX_TOOL_CALL_ID')}));`;
  const result = JSON.parse((await runStage('environment-check', ['-e', program], { root, measurements })).trim());
  assert.equal(result.digest, expected); assert.equal(result.hasCallId, false);
});
test('自有临时层持原锁清理；相邻历史目录与最终文件保留', async () => {
  const parent = await temporary(), historic = path.join(parent, 'historical'), final = path.join(parent, 'final.zip');
  await fs.mkdir(historic); await fs.writeFile(final, 'final');
  const run = await createOwnedRun(parent); await fs.mkdir(path.join(run.directory, 'stage'));
  await fs.writeFile(path.join(run.directory, 'stage/file'), 'rebuildable');
  await cleanupOwnedRun(run);
  await assert.rejects(fs.access(run.directory), /ENOENT/);
  assert.equal((await fs.stat(historic)).isDirectory(), true); assert.equal(await fs.readFile(final, 'utf8'), 'final');
});
test('外部链接、错误身份、无锁与活动进程均保留；不扫描或收养历史目录', async () => {
  const parent = await temporary(), external = await temporary(), run = await createOwnedRun(parent);
  await fs.writeFile(path.join(external, 'keep'), 'user-data');
  await assert.rejects(cleanupOwnedRun({ ...run, ino: run.ino + 1 }), /身份/);
  await assert.rejects(cleanupOwnedRun({ directory: external }), /活动锁/);
  await assert.rejects(reacquireOwnedRun(parent, run.owner), /仍活动/);
  await fs.symlink(external, path.join(run.directory, 'outside'));
  await assert.rejects(cleanupOwnedRun(run), /外部链接/);
  assert.equal(await fs.readFile(path.join(external, 'keep'), 'utf8'), 'user-data');
  assert.equal((await fs.stat(run.directory)).isDirectory(), true);
  await run.lock.close();
});
test('目录归属篡改与锁文件替换被拒绝', async () => {
  const parent = await temporary(), run = await createOwnedRun(parent);
  await fs.writeFile(path.join(run.directory, 'release-owner.json'), '{}');
  await assert.rejects(cleanupOwnedRun(run), /归属/);
  await run.lock.close();
});
test('原构建进程退出后按回执重取锁；第二清理者不能并发取得锁', async () => {
  const parent = await temporary(), module = path.join(path.dirname(fileURLToPath(import.meta.url)), 'release-desktop-state.mjs');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `import {createOwnedRun} from ${JSON.stringify(module)}; const r=await createOwnedRun(${JSON.stringify(parent)}); console.log(JSON.stringify(r.owner)); await r.lock.close();`], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const owner = JSON.parse(child.stdout.trim()), run = await reacquireOwnedRun(parent, owner);
  await assert.rejects(reacquireOwnedRun(parent, owner), /EEXIST/);
  await cleanupOwnedRun(run); await assert.rejects(fs.access(owner.directory), /ENOENT/);
});
test('父进程退出但其构建子进程组仍存活，清理必须保留现场', async () => {
  const parent = await temporary(), module = path.join(path.dirname(fileURLToPath(import.meta.url)), 'release-desktop-state.mjs');
  const program = `import {createOwnedRun} from ${JSON.stringify(module)}; import {spawn} from 'node:child_process'; import fs from 'node:fs/promises'; const r=await createOwnedRun(${JSON.stringify(parent)}); const child=spawn(process.execPath,['-e','setTimeout(()=>{},5000)'],{detached:true,stdio:'ignore'}); child.unref(); await fs.writeFile(r.directory+'/release-process-groups.json',JSON.stringify({token:r.token,groups:[child.pid]})); console.log(JSON.stringify({owner:r.owner,child:child.pid})); await r.lock.close();`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout.trim());
  try {
    await assert.rejects(reacquireOwnedRun(parent, result.owner), /子进程组仍活动/);
    assert.equal((await fs.stat(result.owner.directory)).isDirectory(), true);
  } finally { process.kill(-result.child, 'SIGTERM'); }
});
test('只有完整ZIP及回执命中；缺少、篡改、错误键、未完成都不复用', async () => {
  const output = await temporary(), zip = path.join(output, 'final.zip'); await writeZip(zip);
  const receipt = { schema: 1, status: 'complete', inputKey: 'key', files: { 'final.zip': await hashFile(zip) } };
  const marker = path.join(output, 'release-receipt.json'); await fs.writeFile(marker, JSON.stringify(receipt));
  assert.equal((await validReceipt(output, 'key')).status, 'complete');
  assert.equal(await validReceipt(output, 'different-key'), null);
  await fs.writeFile(zip, 'damaged'); assert.equal(await validReceipt(output, 'key'), null);
  await fs.writeFile(marker, JSON.stringify({ ...receipt, status: 'failed' })); assert.equal(await validReceipt(output, 'key'), null);
  assert.equal(await validReceipt(path.join(output, 'missing'), 'key'), null);
});
test('坏ZIP即使重新计算SHA且回执匹配也不复用、不清理，CRC坏包保留现场', async () => {
  const parent = await temporary(), output = await temporary(), run = await createOwnedRun(parent), zip = path.join(output, 'broken.zip');
  await writeZip(zip, 'crc-payload-marker');
  const bytes = await fs.readFile(zip), at = bytes.indexOf(Buffer.from('crc-payload-marker'));
  assert.ok(at > 0); bytes[at] ^= 1; await fs.writeFile(zip, bytes);
  const receipt = { schema: 1, status: 'complete', inputKey: 'key', files: { 'broken.zip': await hashFile(zip) }, disk: {}, runtimeValidation: 'not-run', upgradeValidation: 'not-run' };
  await fs.writeFile(path.join(output, 'release-receipt.json'), JSON.stringify(receipt));
  assert.equal(await validReceipt(output, 'key'), null);
  await assert.rejects(acceptAndClean({ receipt, output, run, volume: parent }), /ZIP或完整回执失效/);
  assert.equal((await fs.stat(run.directory)).isDirectory(), true);
  assert.equal(receipt.runtimeValidation, 'not-run'); await run.lock.close();
  await fs.writeFile(zip, 'not-a-zip'); receipt.files['broken.zip'] = await hashFile(zip);
  await fs.writeFile(path.join(output, 'release-receipt.json'), JSON.stringify(receipt)); assert.equal(await validReceipt(output, 'key'), null);
});
test('磁盘采样记录卷级最小可用空间，明确不等于本任务精确峰值', async () => {
  const root = await temporary(), sampler = await sampleVolumeUsage(root);
  await new Promise(resolve => setTimeout(resolve, 560)); await sampler.stop();
  assert.ok(sampler.data.samples >= 2); assert.ok(sampler.data.minimumFreeBytes <= sampler.data.firstFreeBytes);
  assert.equal(sampler.data.sampleIntervalMs, 500); assert.match(sampler.data.scope, /other processes/);
});
test('清理验收逐项绑定commit、目标、ZIP和实际证据；not-run与伪摘要拒绝', async () => {
  const root = await temporary(), evidenceFile = path.join(root, 'actual-check.txt'), file = path.join(root, 'acceptance.json');
  await fs.writeFile(evidenceFile, 'actual runtime and upgrade result');
  const receipt = { sourceCommit: 'a'.repeat(40), target: 'darwin-arm64', files: { 'final.zip': 'b'.repeat(64) } };
  const acceptance = { schema: 1, sourceCommit: receipt.sourceCommit, target: receipt.target, zipSha256: receipt.files['final.zip'], runtimeValidation: 'passed', upgradeValidation: 'passed', evidence: [{ path: evidenceFile, sha256: await hashFile(evidenceFile) }] };
  await fs.writeFile(file, JSON.stringify(acceptance)); assert.equal((await readAcceptance(file, receipt)).runtimeValidation, 'passed');
  await fs.writeFile(file, JSON.stringify({ ...acceptance, upgradeValidation: 'not-run' })); await assert.rejects(readAcceptance(file, receipt), /未通过/);
  await fs.writeFile(file, JSON.stringify(acceptance)); await fs.writeFile(evidenceFile, 'tampered'); await assert.rejects(readAcceptance(file, receipt), /摘要/);
});
test('base冷恢复从固定Git来源逐字核验，旧base字节不会静默被用到', async () => {
  const { root, commit } = await repository(), work = path.join(root, 'work'); await fs.mkdir(work);
  const target = 'darwin-arm64', baseFile = 'wechat/source.json', bytes = Buffer.from('committed');
  const components = Object.entries(componentMounts(target)).filter(([id]) => id !== 'windows-git').map(([id, mounts]) => ({ id, label: id, version: 'fixed', requires: [], mounts, bindings: id === 'codex' ? { executable: `${mounts[0]}/bin/codex` } : id === 'echo-runtime' ? { python: `${mounts[0]}/python/bin/python3`, source: `${mounts[0]}/source` } : id === 'rongjing' ? { executable: `${mounts[0]}/worker` } : {}, archive: { url: 'https://example.invalid/fixed.zip', sha256: 'a'.repeat(64), bytes: 1 }, manifestSha256: 'b'.repeat(64) }));
  await fs.mkdir(path.join(root, 'packages/core/src/vendor/wechat'), { recursive: true });
  await fs.writeFile(path.join(root, 'packages/core/src/vendor/wechat/source.json'), bytes);
  git(root, ['add', '.']); git(root, ['-c', 'user.name=Release test', '-c', 'user.email=test@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'base']);
  const baseCommit = git(root, ['rev-parse', 'HEAD']).trim(), catalogFile = path.join(root, 'catalog.json');
  const catalog = { schemaVersion: 1, sourceCommit: baseCommit, target, release: 'fixed', components, baseFiles: { [baseFile]: { kind: 'file', sha256: sha(bytes), bytes: bytes.length, mode: 0o644 } } };
  await fs.writeFile(catalogFile, JSON.stringify(catalog));
  const restored = await restoreBase({ repository: root, catalogFile, target, work });
  assert.equal(await fs.readFile(path.join(work, 'components/base', baseFile), 'utf8'), 'committed');
  assert.match(restored.restoredFrom[baseFile], /^git:/);
  const wrongWork = path.join(root, 'wrong'); await fs.mkdir(wrongWork);
  catalog.baseFiles[baseFile].sha256 = 'c'.repeat(64); await fs.writeFile(catalogFile, JSON.stringify(catalog));
  await assert.rejects(restoreBase({ repository: root, catalogFile, target, work: wrongWork }), /摘要/);
});
test('普通业务代码可沿用base，base来源变化明确阻断', async () => {
  const { root, commit } = await repository();
  await fs.mkdir(path.join(root, 'resources')); await fs.writeFile(path.join(root, 'resources/input'), 'changed');
  git(root, ['add', '.']); git(root, ['-c', 'user.name=Release test', '-c', 'user.email=test@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'resource-change']);
  const changed = git(root, ['rev-parse', 'HEAD']).trim();
  assert.throws(() => assertBaseCompatible(root, commit, changed), /重新准备 base\/catalog/);
});
test('阶段子进程真实失败不会被记为成功，耗时与采样边界明确', async () => {
  const measurements = [], root = await temporary();
  await assert.rejects(runStage('intentional-failure', ['-e', 'process.exit(9)'], { root, measurements }), /失败（9）/);
  assert.equal(measurements[0].exitCode, 9); assert.ok(measurements[0].durationMs >= 0); assert.equal(measurements[0].rssSampleIntervalMs, 500);
});
