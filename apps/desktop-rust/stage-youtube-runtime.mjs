import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readFile, readlink, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { RESEARCH_YOUTUBE_PINS } from '../../packages/core/src/social-research/runtime-pins.ts';

const youtubeFiles = ['youtube/yt-dlp', 'youtube/LICENSE', 'youtube/THIRD_PARTY_LICENSES.txt'];

export async function stageYouTubeRuntime(source, resources, target, expected = RESEARCH_YOUTUBE_PINS[target]) {
  if (target !== 'darwin-arm64') return null;

  const relative = path.join('social-research', 'runtime', target);
  const input = path.join(source, relative);
  const output = path.join(resources, relative);
  const tool = await lstat(path.join(input, youtubeFiles[0])).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!tool) return null;

  const manifestFile = path.join(input, 'manifest.json');
  const marker = await lstat(manifestFile);
  if (!marker.isFile() || marker.size > 8 * 1024 * 1024 || await realpath(manifestFile) !== manifestFile) {
    throw new Error('YouTube 下载组件清单路径无效');
  }
  const bytes = await readFile(manifestFile);
  const manifestSha256 = createHash('sha256').update(bytes).digest('hex');
  if (manifestSha256 !== expected) throw new Error('YouTube 下载组件不是固定版本');
  const manifest = JSON.parse(bytes.toString('utf8'));
  if (manifest.schemaVersion !== 1 || manifest.target !== target || manifest.pythonVersion !== '3.13.17') {
    throw new Error('YouTube 下载组件版本不兼容');
  }
  if (!Object.hasOwn(manifest.files, 'python/bin/python3') ||
      youtubeFiles.some(name => manifest.files[name]?.kind !== 'file')) {
    throw new Error('YouTube 下载组件缺少 Python、下载程序或许可证');
  }

  const entries = Object.entries(manifest.files).filter(([name]) => name.startsWith('python/') || youtubeFiles.includes(name));
  const links = [];
  let logicalBytes = bytes.length;
  for (const [name, entry] of entries) {
    if (name.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\0]/u.test(part))) {
      throw new Error('YouTube 下载组件含无效文件路径');
    }
    const from = path.join(input, name);
    const to = path.join(output, name);
    const info = await lstat(from);
    if (await realpath(path.dirname(from)) !== path.dirname(from)) throw new Error(`YouTube 下载组件目录无效：${name}`);
    await mkdir(path.dirname(to), { recursive: true });
    if (entry.kind === 'symlink') {
      if (!info.isSymbolicLink() || await readlink(from) !== entry.target || path.isAbsolute(entry.target) ||
          !path.resolve(path.dirname(to), entry.target).startsWith(path.join(output, 'python') + path.sep)) {
        throw new Error(`YouTube 下载组件链接无效：${name}`);
      }
      links.push([to, entry.target]);
      continue;
    }
    if (entry.kind !== 'file' || !info.isFile() || info.size !== entry.bytes || (info.mode & 0o777) !== entry.mode) {
      throw new Error(`YouTube 下载组件文件不符：${name}`);
    }
    await copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(to)) hash.update(chunk);
    if (hash.digest('hex') !== entry.sha256) throw new Error(`YouTube 下载组件文件摘要不符：${name}`);
    await chmod(to, entry.mode);
    logicalBytes += info.size;
  }
  for (const [file, destination] of links) await symlink(destination, file);
  for (const [file] of links) {
    if (!(await realpath(file)).startsWith(path.join(output, 'python') + path.sep)) {
      throw new Error('YouTube 下载组件链接超出 Python 目录');
    }
  }
  const python = await lstat(await realpath(path.join(output, 'python/bin/python3')));
  if (!python.isFile() || !(python.mode & 0o111)) throw new Error('YouTube 下载组件的 Python 不可执行');

  await writeFile(path.join(output, 'manifest.json'), bytes, { flag: 'wx' });
  return { manifestSha256, fileCount: entries.length, logicalBytes };
}
