import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import JSZip from 'jszip';
import { safeArchivePath, readTarFiles, readZipFiles, verifyDownload, verifyComputerUseRuntime, prepareComputerUseRuntime } from './prepare-computer-use-runtime.mjs';
import { tsImport } from 'tsx/esm/api';
const { resolveComputerUseRuntime } = await tsImport('../packages/core/src/computer-use-runtime.ts', import.meta.url);

const root = path.resolve('.tmp/computer-use-20261026/tests-' + randomUUID());
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function tar(name, type = '0') {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100); header.write('00000000001\0', 124); header.write(type, 156); header.fill(32, 148, 156);
  header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  return gzipSync(Buffer.concat([header, Buffer.from('x'), Buffer.alloc(511), Buffer.alloc(1024)]));
}
test('download digest corruption fails closed', () => {
  verifyDownload(Buffer.from('ok'), 'sha256-' + sha('ok'));
  assert.throws(() => verifyDownload(Buffer.from('bad'), 'sha256-' + sha('ok')), /摘要/);
});
test('tar rejects traversal, absolute, links, devices and damaged headers', () => {
  assert.equal(readTarFiles(tar('package/index.js'))[0].bytes.toString(), 'x');
  for (const name of ['../escape', '/escape', 'C:/escape', 'package/../escape', 'package\\escape', 'package/file:stream', 'package/CON', 'package/file.']) assert.throws(() => readTarFiles(tar(name)), /路径/);
  for (const type of ['1', '2', '3', '4', '6', 'x']) assert.throws(() => readTarFiles(tar('package/file', type)), /特殊/);
  assert.throws(() => safeArchivePath('bad\0name'), /路径/);
  const damaged = gunzipSync(tar('package/file')); damaged[1] ^= 1;
  assert.throws(() => readTarFiles(gzipSync(damaged)), /校验/);
});
test('zip rejects traversal and symlinks before extraction', async () => {
  const traversal = new JSZip(); traversal.file('../escape', 'x');
  await assert.rejects(readZipFiles(await traversal.generateAsync({ type: 'nodebuffer' })), /路径/);
  const link = new JSZip(); link.file('link', '/tmp/target', { unixPermissions: 0o120777 });
  await assert.rejects(readZipFiles(await link.generateAsync({ type: 'nodebuffer', platform: 'UNIX' })), /特殊/);
});
test('build and runtime reject jointly forged executable bytes and resource manifest', async () => {
  const resourceRoot = path.join(root, 'forged'), directory = path.join(resourceRoot, 'computer-use/darwin-arm64'); await fs.mkdir(directory, { recursive: true });
  const names = ['bin/cua-driver', 'node_modules/@trycua/cua-driver/dist/index.js', 'node_modules/@trycua/cua-driver/package.json', 'node_modules/@ubjs/core/package.json', 'node_modules/@ubjs/node/package.json', 'node_modules/@trycua/cua-driver-darwin-arm64/package.json', 'node_modules/@ubjs/node-darwin-arm64/package.json', 'LICENSE', 'NOTICE'];
  const files = {};
  for (const name of names) { await fs.mkdir(path.dirname(path.join(directory, name)), { recursive: true }); await fs.writeFile(path.join(directory, name), 'ok'); files[name] = sha('ok'); }
  const manifest = { schemaVersion: 1, version: '0.37.0', target: 'darwin-arm64', files };
  const marker = path.join(directory, 'runtime-manifest.json'); await fs.writeFile(marker, JSON.stringify(manifest));
  await assert.rejects(verifyComputerUseRuntime(directory, 'darwin-arm64'), /固定来源/);
  await assert.rejects(resolveComputerUseRuntime(resourceRoot, 'darwin', 'arm64'), /固定来源/);
  await assert.rejects(verifyComputerUseRuntime(directory, 'win32-x64'), /目标/);
  await fs.writeFile(path.join(directory, 'bin/cua-driver'), 'bad');
  manifest.files['bin/cua-driver'] = sha('bad'); await fs.writeFile(marker, JSON.stringify(manifest));
  await assert.rejects(verifyComputerUseRuntime(directory, 'darwin-arm64'), /固定来源/);
  await assert.rejects(resolveComputerUseRuntime(resourceRoot, 'darwin', 'arm64'), /固定来源/);
  await fs.writeFile(path.join(directory, 'bin/cua-driver'), 'ok');
  manifest.files['missing'] = sha('ok'); await fs.writeFile(marker, JSON.stringify(manifest));
  await assert.rejects(verifyComputerUseRuntime(directory, 'darwin-arm64'), /固定来源/);
  delete manifest.files.missing; delete manifest.files.NOTICE; await fs.writeFile(marker, JSON.stringify(manifest));
  await assert.rejects(verifyComputerUseRuntime(directory, 'darwin-arm64'), /必要/);
});
test('existing partial output is rejected without changing it', async () => {
  const resourceRoot = path.join(root, 'partial'), target = path.join(resourceRoot, 'computer-use/darwin-arm64');
  await fs.mkdir(target, { recursive: true }); await fs.writeFile(path.join(target, 'owner'), 'original');
  await assert.rejects(prepareComputerUseRuntime({ resourceRoot, platform: 'darwin', arch: 'arm64' }), /ENOENT/);
  assert.equal(await fs.readFile(path.join(target, 'owner'), 'utf8'), 'original');
});
