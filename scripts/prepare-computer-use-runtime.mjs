import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import fixedFiles from '../vendor/computer-use/files.json' with { type: 'json' };

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const MAX_BYTES = 512 * 1024 * 1024;

export function safeArchivePath(name) {
  if (typeof name !== 'string' || !name || name.includes('\\') || name.includes('\0') || name.startsWith('/') || name.includes(':') || name.split('/').some(part => part === '..' || part === '.' || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw new Error(`不安全的归档路径：${name}`);
  return name.replace(/\/$/, '');
}

/** Only regular files/directories are accepted, including in SDK archives. */
export function readTarFiles(bytes) {
  const data = gunzipSync(bytes, { maxOutputLength: MAX_BYTES });
  const files = [], seen = new Set();
  for (let offset = 0; offset < data.length;) {
    if (offset + 512 > data.length) throw new Error('归档头截断');
    const header = data.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const field = (start, length) => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
    const octal = value => { if (!/^[0-7]*$/.test(value.trim())) throw new Error('归档数字字段无效'); return parseInt(value.trim() || '0', 8); };
    const expected = octal(field(148, 8));
    const actual = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (expected !== actual) throw new Error('归档头校验失败');
    const prefix = field(345, 155), name = safeArchivePath((prefix ? prefix + '/' : '') + field(0, 100));
    const size = octal(field(124, 12)), type = field(156, 1);
    if (!['', '0', '5'].includes(type)) throw new Error(`归档包含链接或特殊成员：${name}`);
    if (seen.has(name)) throw new Error('归档包含重复路径');
    seen.add(name);
    if (size > MAX_BYTES || offset + 512 + size > data.length) throw new Error('归档内容截断或过大');
    if (type !== '5') files.push({ name, bytes: data.subarray(offset + 512, offset + 512 + size) });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

export async function readZipFiles(bytes) {
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const files = [];
  let total = 0;
  for (const member of Object.values(zip.files)) {
    const name = safeArchivePath(member.unsafeOriginalName ?? member.name);
    const type = (Number(member.unixPermissions) >>> 12) & 15;
    if (type && type !== 8 && type !== 4) throw new Error(`归档包含链接或特殊成员：${name}`);
    if (!member.dir) { const content = await member.async('nodebuffer'); total += content.length; if (total > MAX_BYTES) throw new Error('归档过大'); files.push({ name, bytes: content }); }
  }
  return files;
}

export function verifyDownload(bytes, integrity) {
  const split = integrity.indexOf('-'), algorithm = integrity.slice(0, split), expected = integrity.slice(split + 1);
  if (!['sha256', 'sha512'].includes(algorithm)) throw new Error('下载摘要算法无效');
  const actual = createHash(algorithm).update(bytes).digest(algorithm === 'sha256' ? 'hex' : 'base64');
  if (actual !== expected) throw new Error('下载或缓存摘要不一致');
}

async function download(cacheRoot, source, integrity) {
  await fs.mkdir(cacheRoot, { recursive: true });
  const cache = path.join(cacheRoot, sha256(source) + path.extname(new URL(source).pathname));
  try { const stat = await fs.lstat(cache); if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('下载缓存不是普通文件'); const bytes = await fs.readFile(cache); verifyDownload(bytes, integrity); return bytes; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const response = await fetch(source, { signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error(`资源下载失败：HTTP ${response.status} ${source}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  verifyDownload(bytes, integrity);
  const partial = cache + '.' + randomUUID() + '.partial';
  await fs.writeFile(partial, bytes, { flag: 'wx' });
  // Exclusive link avoids replacing another process's cache. Unique partials remain evidence.
  try { await fs.link(partial, cache); } catch (error) { if (error.code !== 'EEXIST') throw error; verifyDownload(await fs.readFile(cache), integrity); }
  return bytes;
}

async function inventory(directory, relative = '', files = {}) {
  const stat = await fs.lstat(path.join(directory, relative));
  if (stat.isSymbolicLink()) throw new Error('运行资源包含符号链接');
  if (stat.isDirectory()) {
    for (const name of (await fs.readdir(path.join(directory, relative))).sort()) await inventory(directory, relative ? relative + '/' + name : name, files);
  } else if (stat.isFile()) { if (relative !== 'runtime-manifest.json') files[relative] = sha256(await fs.readFile(path.join(directory, relative))); }
  else throw new Error('运行资源包含特殊文件');
  return files;
}

export async function verifyComputerUseRuntime(directory, target) {
  if (!['darwin-arm64', 'win32-x64'].includes(target)) throw new Error('不支持的电脑操作运行目标');
  const stat = await fs.lstat(path.join(directory, 'runtime-manifest.json'));
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('运行清单不是普通文件');
  const manifest = JSON.parse(await fs.readFile(path.join(directory, 'runtime-manifest.json'), 'utf8'));
  if (manifest.schemaVersion !== 1 || manifest.version !== '0.37.0' || manifest.target !== target) throw new Error('运行清单版本或目标不一致');
  const suffix = target === 'darwin-arm64' ? target : 'win32-x64-msvc';
  const required = [`bin/cua-driver${target.startsWith('win32') ? '.exe' : ''}`, 'node_modules/@trycua/cua-driver/dist/index.js', 'node_modules/@trycua/cua-driver/package.json', 'node_modules/@ubjs/core/package.json', 'node_modules/@ubjs/node/package.json', `node_modules/@trycua/cua-driver-${suffix}/package.json`, `node_modules/@ubjs/node-${suffix}/package.json`, 'LICENSE', 'NOTICE'];
  if (!manifest.files || required.some(name => !manifest.files[name])) throw new Error('运行清单缺少必要资源');
  const expectedFiles = fixedFiles[target];
  if (JSON.stringify(Object.keys(manifest.files).sort()) !== JSON.stringify(Object.keys(expectedFiles).sort()) || Object.entries(expectedFiles).some(([name, value]) => manifest.files[name] !== value)) throw new Error('运行清单偏离固定来源');
  const files = await inventory(directory);
  if (JSON.stringify(Object.keys(files).sort()) !== JSON.stringify(Object.keys(manifest.files).sort())) throw new Error('运行资源有缺失或多余文件');
  for (const [name, digest] of Object.entries(files)) if (digest !== manifest.files[name]) throw new Error(`运行资源摘要不一致：${name}`);
  return manifest;
}

/** Pinned archives only; never executes npm lifecycle or global installers. */
export async function prepareComputerUseRuntime({ sourceRoot = repository, resourceRoot, platform = process.platform, arch = process.arch }) {
  if (!resourceRoot || !path.isAbsolute(resourceRoot) || path.resolve(resourceRoot) === path.resolve(sourceRoot)) throw new Error('运行资源须使用独立绝对目录');
  const lock = JSON.parse(await fs.readFile(path.join(sourceRoot, 'vendor/computer-use/manifest.json'), 'utf8'));
  const target = `${platform}-${arch}`, configuration = lock.targets[target];
  if (!configuration) throw new Error(`不支持的电脑操作运行目标：${target}`);
  const directory = path.join(resourceRoot, 'computer-use', target);
  let exists = false;
  try { await fs.lstat(directory); exists = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (exists) {
    const manifest = await verifyComputerUseRuntime(directory, target);
    if (manifest.sourceManifestSha256 !== sha256(JSON.stringify(lock))) throw new Error('已有运行资源的来源清单已变化，请使用新的资源目录');
    for (const name of ['LICENSE', 'NOTICE']) if (manifest.files[name] !== sha256(await fs.readFile(path.join(sourceRoot, 'vendor/computer-use', name)))) throw new Error('已有运行资源的许可文本已变化，请使用新的资源目录');
    return manifest;
  }
  const cacheRoot = path.join(sourceRoot, 'vendor/computer-use/0.37.0/cache');
  const packages = lock.packages.filter(pkg => ['@trycua/cua-driver', '@ubjs/core', '@ubjs/node'].includes(pkg.name) || pkg.name.endsWith('-' + configuration.nativeSuffix));
  const contents = [];
  for (const pkg of packages) {
    if (!pkg.url.startsWith('https://registry.npmjs.org/')) throw new Error('SDK 来源必须是官方 npm registry');
    const files = readTarFiles(await download(cacheRoot, pkg.url, pkg.integrity));
    for (const file of files) { if (!file.name.startsWith('package/')) throw new Error('SDK 归档根目录异常'); contents.push({ name: 'node_modules/' + pkg.name + '/' + file.name.slice(8), bytes: file.bytes }); }
  }
  const archive = await download(cacheRoot, configuration.url, 'sha256-' + configuration.sha256);
  const driverFiles = configuration.format === 'zip' ? await readZipFiles(archive) : readTarFiles(archive);
  const binary = driverFiles.filter(file => path.posix.basename(file.name) === configuration.binary);
  if (binary.length !== 1) throw new Error('驱动归档缺少唯一的程序');
  contents.push({ name: 'bin/' + configuration.binary, bytes: binary[0].bytes });
  for (const file of driverFiles.filter(file => /(?:LICENSE|NOTICE|COPYING)/i.test(path.posix.basename(file.name)))) contents.push({ name: 'licenses/driver/' + file.name, bytes: file.bytes });
  for (const name of ['LICENSE', 'NOTICE']) contents.push({ name, bytes: await fs.readFile(path.join(sourceRoot, 'vendor/computer-use', name)) });
  await fs.mkdir(path.dirname(directory), { recursive: true });
  await fs.mkdir(directory);
  for (const file of contents) { const destination = path.join(directory, safeArchivePath(file.name)); await fs.mkdir(path.dirname(destination), { recursive: true }); await fs.writeFile(destination, file.bytes, { flag: 'wx' }); }
  if (platform !== 'win32') await fs.chmod(path.join(directory, 'bin', configuration.binary), 0o755);
  const manifest = { schemaVersion: 1, version: lock.version, target, prerelease: lock.prerelease, sourceManifestSha256: sha256(JSON.stringify(lock)), files: await inventory(directory) };
  await fs.writeFile(path.join(directory, 'runtime-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  return await verifyComputerUseRuntime(directory, target);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [resourceRoot, platform = process.platform, arch = process.arch] = process.argv.slice(2);
  const result = await prepareComputerUseRuntime({ resourceRoot: path.resolve(resourceRoot), platform, arch });
  console.log(JSON.stringify({ version: result.version, target: result.target, files: Object.keys(result.files).length }));
}
