import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const version = '24.22.3';
const root = fileURLToPath(new URL('../../', import.meta.url));
const releases = {
  'darwin-arm64': ['tar.gz', 'ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd', 'bin/node'],
  'win32-x64': ['zip', 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f', 'node.exe'],
};

async function verified(file, digest) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== digest) throw new Error('内置 Node.js 运行包摘要不符');
}

export async function stageBundledNode(resources, target) {
  const [extension, digest, executable] = releases[target];
  const distribution = 'node-v' + version + '-' + (target === 'win32-x64' ? 'win-x64' : target);
  const filename = distribution + '.' + extension;
  const cache = path.join(root, '.tmp/node-dist');
  const archive = path.join(cache, filename);
  await mkdir(cache, { recursive: true });
  const found = await stat(archive).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!found) {
    const partial = archive + '-' + randomUUID() + '.partial';
    try {
      const response = await fetch('https://nodejs.org/dist/v' + version + '/' + filename,
        { signal: AbortSignal.timeout(300_000) });
      if (!response.ok || !response.body) throw new Error('内置 Node.js 运行包下载失败：HTTP ' + response.status);
      await pipeline(Readable.fromWeb(response.body), createWriteStream(partial, { flags: 'wx' }));
      await verified(partial, digest);
      await rename(partial, archive);
    } finally { await rm(partial, { force: true }); }
  } else {
    await verified(archive, digest);
  }
  const runtime = path.join(resources, 'bundled-node');
  await mkdir(path.join(runtime, 'bin'), { recursive: true });
  const staging = await mkdtemp(path.join(runtime, '.node-'));
  try {
    execFileSync('tar', ['-xf', archive, '-C', staging, distribution + '/' + executable, distribution + '/LICENSE']);
    const installed = path.join(runtime, 'bin', path.basename(executable));
    await rename(path.join(staging, distribution, executable), installed);
    await rename(path.join(staging, distribution, 'LICENSE'), path.join(runtime, 'LICENSE'));
    if (target === 'darwin-arm64') await chmod(installed, 0o755);
  } finally { await rm(staging, { recursive: true, force: true }); }
  return { version, target, archiveSha256: digest };
}
