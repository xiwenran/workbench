import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateCodexArchiveListing, verifyCodexResources } from '../../scripts/prepare-codex-runtime.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const manifest = JSON.parse(await readFile(new URL('./codex-manifest.json', import.meta.url), 'utf8'));
const [platform, output, ...extra] = process.argv.slice(2);
const target = manifest.targets[platform];
if (!target || !output || extra.length) {
  throw new Error('用法：node apps/desktop-rust/prepare-candidate-runtime.mjs <darwin-arm64|win32-x64> <候选资源目录>');
}
const parent = path.resolve(output, 'vendor/codex');
const destination = path.join(parent, platform);
const cache = path.join(root, '.tmp/codex-candidate-runtime', manifest.version);
const archive = path.join(cache, target.asset);

async function exists(file) {
  return lstat(file).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

async function verifyArchive(file) {
  if (!(await lstat(file)).isFile()) throw new Error('官方 Codex 压缩包必须为普通文件');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== target.archiveSha256) throw new Error('官方 Codex 压缩包摘要不符');
}

if (await exists(destination)) {
  await verifyCodexResources(destination, target);
} else {
  await mkdir(cache, { recursive: true });
  if (!await exists(archive)) {
    const partial = `${archive}-${randomUUID()}.partial`;
    try {
      const response = await fetch(target.url, { signal: AbortSignal.timeout(1_800_000) });
      if (!response.ok || !response.body) throw new Error(`官方 Codex 下载失败：HTTP ${response.status}`);
      await pipeline(Readable.fromWeb(response.body), createWriteStream(partial, { flags: 'wx' }));
      await verifyArchive(partial);
      await rename(partial, archive);
    } finally {
      await rm(partial, { force: true });
    }
  } else {
    await verifyArchive(archive);
  }
  validateCodexArchiveListing(
    execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }),
    execFileSync('tar', ['-tvzf', archive], { encoding: 'utf8' }),
    target.files,
  );
  await mkdir(parent, { recursive: true });
  const temporary = await mkdtemp(path.join(parent, '.preparing-'));
  try {
    execFileSync('tar', ['-xzf', archive, '-C', temporary]);
    await verifyCodexResources(temporary, target);
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

console.log(JSON.stringify({ version: manifest.version, target: platform, directory: destination }));
