import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pinnedGit from '../vendor/windows-git/manifest.json' with { type: 'json' };
import pinnedFiles from '../vendor/windows-git/files.json' with { type: 'json' };
import derivedFiles from '../vendor/windows-git/derived-files.json' with { type: 'json' };

export const windowsGitPin = Object.freeze(pinnedGit);
async function sha(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function inventory(root, folder = root, files = {}) {
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    const file = path.join(folder, entry.name), relative = path.relative(root, file).split(path.sep).join('/');
    if (entry.isSymbolicLink()) throw new Error('PortableGit 资源不允许链接');
    if (entry.isDirectory()) await inventory(root, file, files);
    else if (entry.isFile()) { if (relative !== 'runtime-manifest.json') files[relative] = await sha(file); }
    else throw new Error('PortableGit 资源类型无效');
  }
  return files;
}
export async function verifyWindowsGitRuntime(directory) {
  if (await fs.realpath(directory) !== path.resolve(directory)) throw new Error('PortableGit 目录发生重定向');
  const manifest = JSON.parse(await fs.readFile(path.join(directory, 'runtime-manifest.json'), 'utf8'));
  if (manifest.archiveSha256 !== windowsGitPin.sha256 || manifest.version !== windowsGitPin.version) throw new Error('PortableGit 固定来源不符');
  const files = await inventory(directory);
  if (JSON.stringify(Object.keys(files).sort()) !== JSON.stringify(Object.keys(pinnedFiles).sort()) || JSON.stringify(Object.keys(manifest.files ?? {}).sort()) !== JSON.stringify(Object.keys(pinnedFiles).sort()) || Object.entries(pinnedFiles).some(([name, expected]) => files[name] !== expected || manifest.files[name] !== expected)) throw new Error('PortableGit 文件缺失、变化或清单偏离固定来源');
  for (const required of ['usr/bin/bash.exe', 'cmd/git.exe', 'LICENSE.txt']) if (!files[required]) throw new Error('PortableGit 资源不完整：' + required);
  return manifest;
}
export async function prepareWindowsGitRuntime({ sourceRoot, resourceRoot, platform = process.platform }) {
  if (platform !== 'win32') return;
  // Preparation needs Windows and a build-machine 7-Zip; the resulting app
  // ships every runtime file and has no 7-Zip prerequisite.
  if (process.platform !== 'win32') throw new Error('PortableGit 必须在 Windows 构建机准备');
  const cache = path.join(sourceRoot, '.tmp/windows-git', windowsGitPin.version);
  const archive = path.join(cache, 'PortableGit.7z.exe');
  const destination = path.join(resourceRoot, 'git-runtime/win32-x64');
  await fs.mkdir(cache, { recursive: true });
  try { await fs.access(archive); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const response = await fetch(windowsGitPin.url, { signal: AbortSignal.timeout(1800000) });
    if (!response.ok) throw new Error('PortableGit 下载失败：' + response.status);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length !== windowsGitPin.bytes || createHash('sha256').update(bytes).digest('hex') !== windowsGitPin.sha256) throw new Error('PortableGit 官方归档摘要不符');
    await fs.writeFile(archive, bytes, { flag: 'wx' });
  }
  if (await sha(archive) !== windowsGitPin.sha256) throw new Error('PortableGit 缓存摘要不符');
  try { await fs.access(destination); await verifyWindowsGitRuntime(destination); return destination; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const staging = await fs.mkdtemp(path.join(cache, 'extract-'));
  // Never execute the SFX: its RunProgram mutates the tree using host data.
  // Windows hosted builders include 7-Zip; a missing tool fails explicitly.
  execFileSync('7z', ['x', '-y', '-o' + staging, archive], { timeout: 180000 });
  const actual = await inventory(staging);
  const rawFiles = { ...pinnedFiles };
  for (const copy of derivedFiles.copies) {
    if (copy.previousSha256 === null) delete rawFiles[copy.destination];
    else rawFiles[copy.destination] = copy.previousSha256;
  }
  if (JSON.stringify(Object.keys(actual).sort()) !== JSON.stringify(Object.keys(rawFiles).sort()) || Object.entries(rawFiles).some(([name, expected]) => actual[name] !== expected) || actual[derivedFiles.sourceScript] !== derivedFiles.sourceScriptSha256) throw new Error('PortableGit 解包结果偏离官方固定文件树');
  // The only post-install action is the official DLL layout. Copy fixed bytes
  // instead of creating hardlinks or reading host files/configuration.
  for (const copy of derivedFiles.copies) {
    if (!/^ucrt64\/bin\/[^/]+\.dll$/.test(copy.source) || copy.destination !== 'ucrt64/libexec/git-core/' + path.posix.basename(copy.source) || actual[copy.source] !== copy.sha256 || pinnedFiles[copy.destination] !== copy.sha256) throw new Error('PortableGit 派生复制清单不符');
    await fs.copyFile(path.join(staging, copy.source), path.join(staging, copy.destination));
  }
  const manifest = { version: windowsGitPin.version, archiveSha256: windowsGitPin.sha256, source: windowsGitPin.url, files: pinnedFiles };
  await fs.writeFile(path.join(staging, 'runtime-manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' });
  await verifyWindowsGitRuntime(staging);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.cp(staging, destination, { recursive: true, errorOnExist: true, force: false });
  await verifyWindowsGitRuntime(destination);
  return destination;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  await prepareWindowsGitRuntime({ sourceRoot: root, resourceRoot: path.resolve(process.argv[2] ?? 'resources') });
}
