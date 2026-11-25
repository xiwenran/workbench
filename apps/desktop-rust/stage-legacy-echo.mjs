import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

export async function stageLegacyEcho(mediaRoot, resources) {
  const mount = 'echo/runtime/darwin-arm64';
  // The existing workbench recorded the older resource layout in its immutable approval bindings.
  const legacyMount = `app/resources/${mount}`;
  let input = path.join(mediaRoot, mount);
  try { await lstat(path.join(input, 'manifest.json')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    input = path.join(mediaRoot, legacyMount);
  }
  const marker = 'manifest.json';
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const pin = '14eb924f81d98bd97995a82eb86cd3552e2529ba1384c135f842983ee11a6d1c';
  if (!(await lstat(path.join(input, marker))).isFile()) {
    throw new Error('原 Echo 审批运行清单须为普通文件');
  }
  const manifest = await readFile(path.join(input, marker));
  if (digest(manifest) !== pin) throw new Error('原 Echo 审批运行环境与固定版本不一致');
  const { files } = JSON.parse(manifest);
  const output = path.join(resources, legacyMount);
  await mkdir(path.dirname(output), { recursive: true });
  await cp(input, output, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
  const pending = [output];
  const found = new Set();
  for (const directory of pending) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) { pending.push(file); continue; }
      const relative = path.relative(output, file);
      if (relative === marker) continue;
      const real = await realpath(file);
      if ((!entry.isFile() && !entry.isSymbolicLink()) || !real.startsWith(output + path.sep)
        || (entry.isSymbolicLink() && !relative.startsWith('python/'))
        || files[relative]?.sha256 !== digest(await readFile(real))) {
        throw new Error(`原 Echo 审批运行文件校验失败：${relative}`);
      }
      found.add(relative);
    }
  }
  if (found.size !== Object.keys(files).length || digest(await readFile(path.join(output, marker))) !== pin) {
    throw new Error('原 Echo 审批运行环境文件不完整');
  }
}
