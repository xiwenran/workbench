import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const modules = ['core.image_processor', 'core.realism_filter', 'core.collage_processor',
  'core.diversifier', 'core.screen_detector', 'models.template_model', 'models.collage_model'];

/** Windows 兼容组件使用独立身份；Mac 继续走原保护组件校验。 */
export async function verifyWindowsRongjingWorker(directory, target = 'win32-x64') {
  const root = path.resolve(directory);
  if (target !== 'win32-x64' || await fs.realpath(root) !== root) throw new Error('Windows 融景组件平台或目录不符');
  const manifestPath = path.join(root, 'worker-manifest.json');
  if (!(await fs.lstat(manifestPath)).isFile()) throw new Error('Windows 融景清单须为普通文件');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (manifest.schema !== 1 || manifest.protocol !== 'tuyan-rongjing/1' || manifest.mode !== 'windows-python-onedir'
    || manifest.entrypoint !== 'tuyan-rongjing-worker.exe' || manifest.platform?.system !== 'win32'
    || manifest.platform?.machine !== 'x64' || !/^[a-f0-9]{40}$/.test(manifest.source_head ?? '')
    || JSON.stringify([...(manifest.python_core_modules ?? [])].sort()) !== JSON.stringify([...modules].sort())) {
    throw new Error('Windows 融景兼容组件身份不符');
  }
  const files = {};
  const folded = new Set();
  async function walk(folder) {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      const filename = path.join(folder, entry.name);
      const relative = path.relative(root, filename).split(path.sep).join('/');
      if (entry.isSymbolicLink()) throw new Error('Windows 融景组件不允许符号链接');
      if (entry.isDirectory()) { await walk(filename); continue; }
      if (!entry.isFile()) throw new Error('Windows 融景组件文件类型不符');
      if (relative === 'worker-manifest.json') continue;
      if (folded.has(relative.toLowerCase())) throw new Error('Windows 融景组件路径重名');
      folded.add(relative.toLowerCase());
      if (modules.some(name => relative.toLowerCase().startsWith('_internal/' + name.replaceAll('.', '/') + '.')
        && /\.(pyd|so)$/i.test(relative))) throw new Error('Windows 融景组件混入自编译核心');
      files[relative] = { sha256: createHash('sha256').update(await fs.readFile(filename)).digest('hex') };
    }
  }
  await walk(root);
  const expected = manifest.bundle_files;
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)
    || JSON.stringify(Object.keys(files).sort()) !== JSON.stringify(Object.keys(expected).sort())
    || Object.entries(files).some(([name, item]) => item.sha256 !== expected[name]?.sha256)
    || !files[manifest.entrypoint] || !Object.keys(files).some(name => name.startsWith('_internal/'))) {
    throw new Error('Windows 融景组件缺失或摘要不符，请使用完整目录');
  }
  const exe = await fs.readFile(path.join(root, manifest.entrypoint));
  const offset = exe.length >= 64 ? exe.readUInt32LE(60) : -1;
  if (offset < 64 || offset + 6 > exe.length || exe.subarray(0, 2).toString() !== 'MZ'
    || !exe.subarray(offset, offset + 4).equals(Buffer.from([80, 69, 0, 0])) || exe.readUInt16LE(offset + 4) !== 0x8664) {
    throw new Error('Windows 融景入口须为 x64 程序');
  }
  return manifest;
}
