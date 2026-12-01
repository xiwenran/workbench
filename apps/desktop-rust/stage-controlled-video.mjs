import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { prepareVideoRuntime } from '../../scripts/prepare-video-runtime.mjs';

const materialFiles = [
  'cli.mjs', 'browser-rpc.mjs', 'audio-peaks.mjs', 'manifest.mjs', 'runtime.js',
  'preview.html', 'NOTICE', 'LICENSE',
];
const digest = data => createHash('sha256').update(data).digest('hex');

export async function stageControlledVideo(sourceRoot, resources, mediaRoot) {
  const marker = path.join(resources, 'video/runtime-manifest.json');
  const prior = JSON.parse(await readFile(path.join(mediaRoot, 'video/runtime-manifest.json'), 'utf8'));
  const target = prior.target;
  if (!prior.available || !['darwin-arm64', 'win32-x64'].includes(target)) throw new Error('未找到当前系统的视频资源');
  const require = createRequire(path.join(sourceRoot, 'package.json'));
  const { build } = require('esbuild');

  for (const name of target === 'darwin-arm64' ? ['ffmpeg', 'ffprobe'] : []) {
    const relative = `bin/${name}${target === 'win32-x64' ? '.exe' : ''}`;
    const source = path.join(mediaRoot, relative);
    if (await realpath(source) !== source || !(await lstat(source)).isFile()
      || digest(await readFile(source)) !== prior.files?.[relative]) {
      throw new Error(`现有视频程序未通过摘要核对：${name}`);
    }
    const destination = path.join(resources, relative);
    const installed = await lstat(destination).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (installed) {
      if (!installed.isFile() || await realpath(destination) !== destination
        || digest(await readFile(destination)) !== prior.files[relative]) {
        throw new Error(`候选已有的视频程序摘要不符：${name}`);
      }
    } else {
      await mkdir(path.dirname(destination), { recursive: true });
      await copyFile(source, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    }
  }
  const platform = target === 'darwin-arm64' ? 'darwin' : 'win32';
  const arch = target === 'darwin-arm64' ? 'arm64' : 'x64';
  const python = target === 'darwin-arm64'
    ? 'app/resources/echo/runtime/darwin-arm64/python/bin/python3'
    : 'echo/runtime/win32-x64/python/python.exe';
  await prepareVideoRuntime({ sourceRoot, dependencyRoot: sourceRoot, resourceRoot: resources, platform, arch,
    pythonExecutable: path.join(resources, python), reuseTools: target === 'darwin-arm64' });
  const manifest = JSON.parse(await readFile(marker, 'utf8'));
  for (const name of materialFiles) {
    const relative = `tools/material-video/${name}`;
    const parent = path.join(resources, 'tools/material-video');
    await mkdir(parent, { recursive: true });
    const bytes = await readFile(path.join(sourceRoot, relative));
    await writeFile(path.join(resources, relative), bytes, { flag: 'wx' });
    manifest.files[relative] = digest(bytes);
  }
  const renderer = 'video/controlled-render.mjs';
  await build({ entryPoints: [path.join(sourceRoot, 'scripts/video/controlled-render.ts')],
    outfile: path.join(resources, renderer), bundle: true, platform: 'node', format: 'esm', target: 'node24' });
  const bundled = path.join(resources, renderer);
  manifest.files[renderer] = digest(await readFile(bundled));
  await writeFile(marker, JSON.stringify(manifest, null, 2) + '\n');
  return { path: renderer, sha256: manifest.files[renderer] };
}
