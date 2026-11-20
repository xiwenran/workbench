import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { stageYouTubeRuntime } from './stage-youtube-runtime.mjs';

const target = 'darwin-arm64';
const relative = path.join('social-research', 'runtime', target);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function fixture(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'workbench-youtube-stage-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'source');
  const resources = path.join(directory, 'resources');
  const input = path.join(source, relative);
  const output = path.join(resources, relative);
  const files = {};
  for (const name of ['python/bin/python3.13', 'youtube/yt-dlp', 'youtube/LICENSE', 'youtube/THIRD_PARTY_LICENSES.txt', 'packages/xhs/unused.py']) {
    const file = path.join(input, name);
    const data = Buffer.from(name);
    const mode = name.startsWith('python/') ? 0o755 : 0o644;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, data, { mode });
    files[name] = { kind: 'file', bytes: data.length, mode, sha256: hash(data) };
  }
  await symlink('python3.13', path.join(input, 'python/bin/python3'));
  files['python/bin/python3'] = { kind: 'symlink', target: 'python3.13' };
  const manifest = JSON.stringify({ schemaVersion: 1, pythonVersion: '3.13.17', target, files });
  await writeFile(path.join(input, 'manifest.json'), manifest);
  return { source, resources, input, output, manifest, pin: hash(manifest) };
}

test('候选仅复制固定 YouTube 下载所需的 Python、工具和许可证', async t => {
  const { source, resources, output, manifest, pin } = await fixture(t);
  const result = await stageYouTubeRuntime(source, resources, target, pin);
  assert.equal(result.manifestSha256, pin);
  assert.equal(result.fileCount, 5);
  assert.equal(await readFile(path.join(output, 'manifest.json'), 'utf8'), manifest);
  assert.equal(await readlink(path.join(output, 'python/bin/python3')), 'python3.13');
  assert.equal(await readFile(path.join(output, 'youtube/yt-dlp'), 'utf8'), 'youtube/yt-dlp');
  assert.equal(await readFile(path.join(output, 'youtube/LICENSE'), 'utf8'), 'youtube/LICENSE');
  await assert.rejects(lstat(path.join(output, 'packages')), { code: 'ENOENT' });
});

test('Windows 或缺少 YouTube 组件时正常组装，摘要不符明确失败', async t => {
  const { source, resources, input, output, pin } = await fixture(t);
  assert.equal(await stageYouTubeRuntime(source, resources, 'win32-x64'), null);
  assert.equal(await stageYouTubeRuntime(resources, resources, target), null);
  await assert.rejects(stageYouTubeRuntime(source, resources, target), /不是固定版本/);
  await writeFile(path.join(input, 'youtube/yt-dlp'), 'X'.repeat('youtube/yt-dlp'.length));
  await assert.rejects(stageYouTubeRuntime(source, resources, target, pin), /文件摘要不符/);
  await assert.rejects(lstat(path.join(output, 'manifest.json')), { code: 'ENOENT' });
});
