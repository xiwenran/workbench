import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { tsImport } from 'tsx/esm/api';
import { windowsPythonDistribution, prepareWindowsEcho } from './windows-runtime-echo.mjs';
const { resolveEchoRuntimeBundle } = await tsImport('../packages/core/src/echo-runtime-bundle.ts', import.meta.url);

const run = promisify(execFile);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const version = 'cpython-3.13.17-20261021-pyyaml-6.0.3';
const release = 'https://github.com/astral-sh/python-build-standalone/releases/download/20261021/';
export const echoPythonDistributions = {
  'win32-x64': windowsPythonDistribution,
  'darwin-arm64': { archive: 'cpython-3.13.17%2B20261021-aarch64-apple-darwin-install_only.tar.gz', sha256: '9c985cbf327425873469896ce748c7134b6deca8edb81e93c589ad2fc5aff445',
    wheel: 'https://files.pythonhosted.org/packages/b1/16/95309993f1d3748cd644e02e38b75d50cbc0d9561d21f390a76242ce073f/pyyaml-6.0.3-cp313-cp313-macosx_11_0_arm64.whl', wheelSha256: '2283a07e2c21a2aa78d9c4442724ec1eb15f5e42a723b99cb3d822d48f5f7ad1' },
};
const hash = value => createHash('sha256').update(value).digest('hex');
async function download(url, filename, expected) {
  try { if (hash(await fs.readFile(filename)) === expected) return; throw new Error('已缓存的 Echo 资源校验失败，请核对来源'); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  const response = await fetch(url, { signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error(`Echo 资源下载失败：${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (hash(bytes) !== expected) throw new Error('Echo 官方发行资源校验失败');
  try { await fs.writeFile(filename, bytes, { flag: 'wx' }); }
  catch (cause) { if (cause.code !== 'EEXIST' || hash(await fs.readFile(filename)) !== expected) throw cause; }
}
export async function prepareEchoRuntime({ destination, echoSource = path.join(repo, 'resources/echo-runtime-sources'), platform = process.platform, arch = process.arch, pythonForExtraction = 'python3' }) {
  if (!path.isAbsolute(destination) || path.resolve(destination) !== destination) throw new Error('请提供规范的 Echo 资源输出目录');
  const target = `${platform}-${arch}`, distribution = echoPythonDistributions[target];
  if (!distribution) throw new Error(`Echo 知识捕获的文件锁尚未完成 ${target} 适配，不生成误标可用的运行包`);
  if (platform !== 'win32' && (platform !== process.platform || arch !== process.arch)) throw new Error('Echo Python 依赖安装须在对应平台构建');
  if (path.basename(destination) !== target || path.basename(path.dirname(destination)) !== 'runtime' || path.basename(path.dirname(path.dirname(destination))) !== 'echo') throw new Error('Echo 输出目录须为 echo/runtime/<平台>');
  const resourceRoot = path.dirname(path.dirname(path.dirname(destination)));
  const capture = await fs.readFile(path.join(repo, 'packages/core/src/knowledge-current-capture.ts'), 'utf8');
  const lint = await fs.readFile(path.join(repo, 'packages/core/src/knowledge-lint-service.ts'), 'utf8');
  const pairs = [...capture.split('export const CURRENT_CAPTURE_SOURCES = {')[1].split('} as const')[0].matchAll(/"([^"]+)": "([a-f0-9]{64})"/g)].map(m => [m[1], m[2]]);
  for (const m of lint.split('export const LINT_SOURCE_HASHES: Record<string, string> = {')[1].split('};')[0].matchAll(/"([^"]+)": "([a-f0-9]{64})"/g)) pairs.push([`scripts/obsidian_lint/${m[1]}`, m[2]]);
  const sources = Object.fromEntries(pairs);
  if (Object.keys(sources).length !== 10) throw new Error('Echo 捕获与巡检来源清单发生变化，请先更新构建合同');
  const frozenSources = new Map();
  for (const [relative, expected] of Object.entries(sources)) {
    const file = path.join(echoSource, relative);
    const content = await fs.readFile(file);
    if (await fs.realpath(file) !== file || hash(content) !== expected) throw new Error(`Echo 业务来源不匹配：${relative}`);
    frozenSources.set(relative, content);
  }
  const marker = path.join(destination, 'manifest.json');
  try { await fs.access(marker); await resolveEchoRuntimeBundle(resourceRoot, platform, arch); return destination; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  await fs.mkdir(path.dirname(destination), { recursive: true });
  try { await fs.mkdir(destination); } catch (cause) { if (cause.code === 'EEXIST') throw new Error('Echo 候选目录正在准备或有未完成现场，请指定新的输出目录'); throw cause; }
  const cache = path.join(repo, '.tmp/echo-runtime-downloads'); await fs.mkdir(cache, { recursive: true });
  if (platform === 'win32') {
    await prepareWindowsEcho({ destination, frozenSources, cache, pythonForExtraction });
    await resolveEchoRuntimeBundle(resourceRoot, platform, arch);
    return destination;
  }
  const archive = path.join(cache, decodeURIComponent(distribution.archive)), wheel = path.join(cache, path.basename(distribution.wheel));
  await download(release + distribution.archive, archive, distribution.sha256);
  await download(distribution.wheel, wheel, distribution.wheelSha256);
  // 安全过滤归档成员，拒绝绝对路径、越界链接和特殊文件；不运行下载的安装脚本。
  const extract = 'import tarfile,sys; t=tarfile.open(sys.argv[1]); t.extractall(sys.argv[2],filter="data")';
  try { await fs.access(path.join(destination, 'python')); throw new Error('Echo 候选目录已有未完成 Python，请保留现场并选择新的输出目录'); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  await run(pythonForExtraction, ['-I', '-B', '-c', extract, archive, destination], { timeout: 120000, maxBuffer: 1024 * 1024 });
  const python = path.join(destination, 'python/bin/python3');
  await run(python, ['-I', '-B', '-m', 'pip', 'install', '--isolated', '--disable-pip-version-check', '--no-index', '--no-deps', '--no-compile', wheel], { timeout: 120000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, maxBuffer: 1024 * 1024 });
  // pip 的本地 wheel 来源会记录构建者路径；正式资源只保留公开发行地址。
  const metadata = path.join(destination, 'python/lib/python3.13/site-packages/PyYAML-6.0.3.dist-info/direct_url.json');
  const packageEntries = await fs.readdir(path.dirname(path.dirname(metadata)));
  const actualMetadata = packageEntries.find(name => name.toLowerCase() === 'pyyaml-6.0.3.dist-info');
  if (!actualMetadata) throw new Error('Echo PyYAML 发行元信息缺失');
  const metadataRoot = path.join(path.dirname(path.dirname(metadata)), actualMetadata);
  const directUrl = JSON.stringify({ url: distribution.wheel, archive_info: { hashes: { sha256: distribution.wheelSha256 } } }) + '\n';
  await fs.writeFile(path.join(metadataRoot, 'direct_url.json'), directUrl);
  const record = path.join(metadataRoot, 'RECORD');
  const recordRows = (await fs.readFile(record, 'utf8')).split('\n');
  const directUrlPath = `${actualMetadata}/direct_url.json`;
  if (!recordRows.some(row => row.startsWith(directUrlPath + ','))) throw new Error('Echo PyYAML 来源记录缺项');
  await fs.writeFile(record, recordRows.map(row => row.startsWith(directUrlPath + ',') ? `${directUrlPath},sha256=${createHash('sha256').update(directUrl).digest('base64url')},${Buffer.byteLength(directUrl)}` : row).join('\n'));
  const probe = await run(python, ['-I', '-B', '-c', 'import sys,yaml,fcntl; assert sys.version_info[:3]==(3,13,17); assert yaml.__version__=="6.0.3"; print("echo-ready")'], { timeout: 10000 });
  if (probe.stdout.trim() !== 'echo-ready') throw new Error('Echo 随包 Python 与依赖未就绪');
  for (const relative of Object.keys(sources)) {
    const output = path.join(destination, 'source', relative); await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(output, frozenSources.get(relative), { flag: 'wx' });
  }
  const files = {};
  async function walk(dir) {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) await walk(file);
      else {
        const resolved = await fs.realpath(file);
        if (!resolved.startsWith(destination + path.sep)) throw new Error('Echo 发行资源有越界链接');
        files[path.relative(destination, file).split(path.sep).join('/')] = { sha256: hash(await fs.readFile(resolved)) };
      }
    }
  }
  await walk(destination);
  if (!Object.keys(files).some(name => /LICENSE|COPYING/i.test(name))) throw new Error('Echo Python 发行包缺少许可材料');
  await fs.writeFile(marker, JSON.stringify({ schemaVersion: 1, version, platform: target, python: 'python/bin/python3', source: 'source', capabilities: ['knowledge-current', 'knowledge-lint'], provenance: { pythonRelease: 'astral-sh/python-build-standalone:20261021', pythonArchiveSha256: distribution.sha256, pyYamlVersion: '6.0.3', pyYamlWheelSha256: distribution.wheelSha256 }, files }, null, 2) + '\n', { flag: 'wx' });
  await resolveEchoRuntimeBundle(resourceRoot, platform, arch);
  return destination;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const destination = path.resolve(process.argv[2] || path.join(repo, '.tmp/echo-runtime/echo/runtime', `${process.platform}-${process.arch}`));
  console.log(await prepareEchoRuntime({ destination }));
}
