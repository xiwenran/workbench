import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const execute = promisify(execFile);
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export async function downloadPinned(url, destination, expected) {
  let bytes;
  try { bytes = await fs.readFile(destination); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!bytes) {
    const response = await fetch(url, { signal: AbortSignal.timeout(300000) });
    if (!response.ok) throw new Error(`Windows 资源下载失败：HTTP ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
    if (sha256(bytes) !== expected) throw new Error('Windows 发行资源摘要不符');
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, bytes, { flag: 'wx' });
  }
  if (sha256(bytes) !== expected) throw new Error('Windows 资源缓存摘要不符');
  return destination;
}

// Windows 自带 bsdtar；只有通过固定摘要的官方发行包才到达解包步骤。
export async function extractPython(archive, destination) {
  const { stdout } = await execute('tar', ['-tf', archive], { maxBuffer: 8 * 1024 * 1024 });
  for (const member of stdout.trim().split(/\r?\n/)) {
    if (!member.startsWith('python/') || member.includes('\\') || member.split('/').includes('..')) throw new Error('Python 归档路径无效');
  }
  await execute('tar', ['-xf', archive, '-C', destination], { timeout: 120000 });
}

export async function extractWheel(python, archive, destination) {
  const script = `import pathlib,sys,zipfile,stat
root=pathlib.Path(sys.argv[2]); root.mkdir(parents=True,exist_ok=True)
with zipfile.ZipFile(sys.argv[1]) as z:
 for i in z.infolist():
  p=pathlib.PurePosixPath(i.filename)
  if p.is_absolute() or '..' in p.parts or chr(92) in i.filename or ':' in i.filename or stat.S_ISLNK(i.external_attr>>16): raise ValueError('unsafe wheel member')
  if i.file_size>200*1024*1024: raise ValueError('oversized wheel member')
  if i.is_dir(): continue
  if len(p.parts)>2 and p.parts[0].endswith('.data') and p.parts[1] in ('purelib','platlib'): p=pathlib.PurePosixPath(*p.parts[2:])
  out=root.joinpath(*p.parts); out.parent.mkdir(parents=True,exist_ok=True)
  data=z.read(i)
  if out.exists():
   if out.read_bytes()!=data: raise ValueError('wheel destination differs')
  else:
   with out.open('xb') as f: f.write(data)
`;
  await execute(python, ['-I', '-B', '-c', script, archive, destination], { timeout: 120000, maxBuffer: 1024 * 1024 });
}

export async function inventory(root) {
  const files = {};
  async function walk(relative) {
    for (const entry of (await fs.readdir(path.join(root, relative), { withFileTypes: true })).sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error(`Windows 资源含链接：${rel}`);
      if (entry.isDirectory()) await walk(rel);
      else if (entry.isFile()) files[rel] = { sha256: sha256(await fs.readFile(path.join(root, rel))) };
      else throw new Error('Windows 资源含特殊文件');
    }
  }
  await walk('');
  return files;
}
