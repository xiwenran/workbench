import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import pin from '../../../vendor/windows-git/manifest.json' with { type: 'json' };
import pinnedFiles from '../../../vendor/windows-git/files.json' with { type: 'json' };

/** 运行时只验证随包资源，不携带下载器或执行安装脚本。 */
export async function resolveWindowsGitRuntime(resourceRoot: string) {
  const root = path.join(resourceRoot, 'git-runtime/win32-x64');
  if (await fs.realpath(root) !== path.resolve(root)) throw new Error('随包 Git 目录发生重定向');
  const marker = path.join(root, 'runtime-manifest.json');
  if (!(await fs.lstat(marker)).isFile()) throw new Error('随包 Git 清单无效');
  const manifest = JSON.parse(await fs.readFile(marker, 'utf8'));
  if (manifest.version !== pin.version || manifest.archiveSha256 !== pin.sha256 || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) throw new Error('随包 Git 固定版本不符');
  const files: string[] = [];
  async function walk(folder: string, prefix = '') {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isSymbolicLink()) throw new Error('随包 Git 不允许链接');
      if (entry.isDirectory()) await walk(path.join(folder, entry.name), name + '/');
      else if (entry.isFile()) { if (name !== 'runtime-manifest.json') files.push(name); }
      else throw new Error('随包 Git 文件类型无效');
    }
  }
  await walk(root);
  const expectedFiles: Readonly<Record<string, string>> = pinnedFiles;
  if (JSON.stringify(files.sort()) !== JSON.stringify(Object.keys(expectedFiles).sort()) || JSON.stringify(Object.keys(manifest.files).sort()) !== JSON.stringify(Object.keys(expectedFiles).sort()) || Object.entries(expectedFiles).some(([name, expected]) => manifest.files[name] !== expected)) throw new Error('随包 Git 文件缺失、多余或清单偏离固定来源');
  for (const name of files) {
    const expected = expectedFiles[name]!;
    if (name.includes('\\') || name.includes(':') || name.split('/').some(part => !part || part === '.' || part === '..') || !/^[a-f0-9]{64}$/.test(expected)) throw new Error('随包 Git 清单路径或摘要无效');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path.join(root, name))) hash.update(chunk);
    if (hash.digest('hex') !== expected) throw new Error('随包 Git 内容校验失败');
  }
  for (const name of ['usr/bin/bash.exe', 'cmd/git.exe', 'LICENSE.txt']) if (!manifest.files[name]) throw new Error('随包 Git 缺少必要文件');
  return { bashPath: path.join(root, 'usr/bin/bash.exe'), gitPath: path.join(root, 'cmd/git.exe') };
}
