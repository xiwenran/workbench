import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readComponentCatalog, canonicalBytes, digestBytes } from './package-runtime-components.mjs';
import { allowedVendorEntry } from './protection-config.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 只有这两块主包资源按源码原样拷贝，可脱离原生组件单独重算；其余主包资源仍要求与组件版本一致。
export const rebasedPrefixes = ['product-workspace', 'mobile-douyin'];

const git = (args, encoding = 'utf8') => execFileSync('git', args, { cwd: root, encoding, maxBuffer: 256 * 1024 * 1024 });
const shipped = relative => relative.split('/').every(name => allowedVendorEntry(name) && name !== '__pycache__') && !relative.endsWith('.pyc');

/** 沿用已发布组件，只把商品与抖音草稿两块主包资源按指定提交重算，写出新清单及对应 base 文件。 */
export async function rebaseComponentCatalog({ catalogFile, commit, output }) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('需要完整提交 --commit');
  for (const value of [catalogFile, output]) if (!path.isAbsolute(value) || path.resolve(value) !== value) throw new Error('清单与输出须为规范绝对路径');
  const { catalog } = await readComponentCatalog(catalogFile, {});
  const others = git(['diff', '--name-only', catalog.sourceCommit, commit, '--', 'resources', ...rebasedPrefixes.map(prefix => `:(exclude)resources/${prefix}`)]).trim();
  if (others) throw new Error(`除商品与抖音草稿外仍有主包资源变化，不能只重算这两块：\n${others}`);
  const baseFiles = Object.fromEntries(Object.entries(catalog.baseFiles).filter(([name]) => !rebasedPrefixes.some(prefix => name.startsWith(`${prefix}/`))));
  await fs.mkdir(output);
  const tree = git(['ls-tree', '-r', '-z', commit, '--', ...rebasedPrefixes.map(prefix => `resources/${prefix}`)]).split('\0').filter(Boolean);
  for (const line of tree) {
    const [meta, file] = line.split('\t'), [mode, type, oid] = meta.split(' ');
    const relative = file.slice('resources/'.length);
    if (!shipped(relative)) continue;
    if (type !== 'blob' || !['100644', '100755'].includes(mode)) throw new Error(`主包资源含链接或特殊文件：${file}`);
    const bytes = git(['cat-file', 'blob', oid], null);
    baseFiles[relative] = { kind: 'file', sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, mode: mode === '100755' ? 0o755 : 0o644 };
    const destination = path.join(output, 'base', relative);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, bytes, { flag: 'wx', mode: baseFiles[relative].mode });
  }
  for (const prefix of rebasedPrefixes) if (!Object.keys(baseFiles).some(name => name.startsWith(`${prefix}/`))) throw new Error(`重算后缺少主包资源：${prefix}`);
  const sorted = Object.fromEntries(Object.keys(baseFiles).sort().map(name => [name, baseFiles[name]]));
  const next = { ...catalog, baseSourceCommit: commit, baseFiles: sorted };
  const bytes = canonicalBytes(next), file = path.join(output, 'catalog.json');
  await fs.writeFile(file, bytes, { flag: 'wx' });
  await readComponentCatalog(file, {});
  const changed = Object.keys(sorted).filter(name => JSON.stringify(sorted[name]) !== JSON.stringify(catalog.baseFiles[name]));
  const removed = Object.keys(catalog.baseFiles).filter(name => !(name in sorted));
  return { catalogFile: file, catalogSha256: digestBytes(bytes), componentsUnchanged: JSON.stringify(next.components) === JSON.stringify(catalog.components), changed, removed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = Object.fromEntries(process.argv.slice(2).map(arg => { const match = /^--(catalog|commit|output)=(.+)$/.exec(arg); if (!match) throw new Error(`未知参数：${arg}`); return [match[1], match[2]]; }));
  console.log(JSON.stringify(await rebaseComponentCatalog({ catalogFile: options.catalog, commit: options.commit ?? git(['rev-parse', 'HEAD']).trim(), output: options.output }), null, 2));
}
