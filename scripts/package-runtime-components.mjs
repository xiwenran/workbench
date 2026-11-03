import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { tsImport } from 'tsx/esm/api';

const { parseRuntimeComponentCatalog, validateFiles, safeRelative, inMount } = await tsImport('../packages/core/src/runtime-component-catalog.ts', import.meta.url);
export const catalogRelativePath = 'runtime-components/catalog.json';
export const componentLabels = Object.freeze({ codex: 'AI 引擎', 'echo-runtime': '任务规则与知识库', 'windows-git': 'Windows 执行工具', rongjing: '图文合成', video: '视频制作', 'computer-use': '电脑操作', 'social-research': '内容雷达采集' });
export const componentMounts = target => ({ codex: [`vendor/codex/${target}`], 'echo-runtime': [`echo/runtime/${target}`], 'windows-git': ['git-runtime/win32-x64'], rongjing: [`rongjing/${target}`], video: ['scripts/video', 'vendor/video', 'tools/handdraw-production/assets', 'skills/ip-handdraw-video', 'video', 'bin', 'node_modules/@napi-rs'], 'computer-use': [`computer-use/${target}`], ...(target === 'darwin-arm64' ? {'social-research': [`social-research/runtime/${target}`]} : {}) });
export const baseResourcePaths = ['wechat', 'echo/workflow-sources', 'echo/pipeline-sources', 'echo/hook-sources', 'echo/echo-hook-runner.py', 'vendor/codex/manifest.json', 'vendor/codex/LICENSE', 'vendor/codex/NOTICE', 'animation-effects', 'social-research/android', 'product-workspace', 'mobile-douyin', 'material-video', 'browser-automation'];
export const canonicalBytes = value => Buffer.from(JSON.stringify(value) + '\n');
export const digestBytes = bytes => createHash('sha256').update(bytes).digest('hex');
export async function digestFile(file) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file)) { hash.update(chunk); bytes += chunk.length; }
  return { sha256: hash.digest('hex'), bytes };
}

export async function inventoryResources(resourceRoot, mounts, target) {
  if (await fs.realpath(resourceRoot) !== resourceRoot) throw new Error('资源根必须为真实规范绝对路径');
  const files = {};
  async function visit(relative) {
    safeRelative(relative);
    const file = path.join(resourceRoot, relative), stat = await fs.lstat(file);
    if (stat.isDirectory()) {
      for (const name of (await fs.readdir(file)).sort()) await visit(`${relative}/${name}`);
    } else if (stat.isFile()) files[relative] = { kind: 'file', ...await digestFile(file), mode: stat.mode & 0o777 };
    else if (stat.isSymbolicLink()) {
      const resolved = await fs.realpath(file);
      if (!resolved.startsWith(resourceRoot + path.sep) || !inMount(path.relative(resourceRoot, resolved).split(path.sep).join('/'), mounts)) throw new Error('组件链接越出自身范围');
      files[relative] = { kind: 'symlink', target: await fs.readlink(file) };
    } else throw new Error('组件含不支持文件类型');
  }
  for (const mount of mounts) { safeRelative(mount); await visit(mount); }
  validateFiles(files, mounts, target);
  return files;
}

// ZIP 中仅有声明的文件与元数据；流式读取大文件，不把原生组件载入内存。
export async function archiveRuntimeComponent({ resourceRoot, mounts, id, target, sourceCommit, archive }) {
  const files = await inventoryResources(resourceRoot, mounts, target);
  if (Object.keys(files).length >= 65535 || Object.values(files).some(entry => entry.kind === 'file' && entry.bytes >= 0xffffffff)) throw new Error('组件超出当前 ZIP 格式上限');
  const manifestBytes = canonicalBytes({ schemaVersion: 1, id, target, sourceCommit, files });
  const zip = new JSZip();
  for (const [name, entry] of Object.entries(files)) {
    const options = { createFolders: false, unixPermissions: entry.kind === 'symlink' ? 0o120777 : 0o100000 | entry.mode };
    const input = entry.kind === 'symlink' ? entry.target : Readable.from((async function* () { yield* createReadStream(path.join(resourceRoot, name)); })(), { objectMode: false });
    zip.file(name, input, options);
  }
  zip.file('component-manifest.json', manifestBytes, { createFolders: false, unixPermissions: 0o100644 });
  await pipeline(zip.generateNodeStream({ streamFiles: true, platform: 'UNIX', compression: 'DEFLATE', compressionOptions: { level: 6 } }), createWriteStream(archive, { flags: 'wx' }));
  if ((await fs.stat(archive)).size >= 0xffffffff) throw new Error('组件归档超出当前 ZIP 格式上限');
  // 防止扫描后被并发改写；失败产物保留为证据，不进入目录。
  if (JSON.stringify(files) !== JSON.stringify(await inventoryResources(resourceRoot, mounts, target))) throw new Error('组件归档期间资源发生变化');
  return { manifestSha256: digestBytes(manifestBytes), archive: await digestFile(archive), files };
}

export async function readComponentCatalog(file, { target, sourceCommit } = {}) {
  const bytes = await fs.readFile(file), sha256 = digestBytes(bytes);
  const catalog = parseRuntimeComponentCatalog(bytes, sha256);
  const required = Object.keys(componentMounts(catalog.target)).filter(id => id !== 'social-research' && (id !== 'windows-git' || catalog.target === 'win32-x64'));
  // 旧目录未登记采集组件时沿用其余能力；新生成的 Mac 目录包含采集组件。
  if (required.some(id => !catalog.components.some(component => component.id === id))) throw new Error('组件目录必须保留全部目标平台能力');
  const mounts = componentMounts(catalog.target);
  for (const component of catalog.components) if (JSON.stringify([...component.mounts].sort()) !== JSON.stringify([...mounts[component.id]].sort())) throw new Error('组件目录挂载缺项');
  const requiredBindings = { codex: ['executable'], 'echo-runtime': ['python', 'source'], rongjing: ['executable'], 'windows-git': ['bash'] };
  for (const component of catalog.components) for (const key of requiredBindings[component.id] ?? []) if (!component.bindings?.[key]) throw new Error(`组件目录缺少运行入口：${component.id}.${key}`);
  if (target && catalog.target !== target) throw new Error('组件目录目标平台不符');
  if (sourceCommit && catalog.sourceCommit !== sourceCommit) throw new Error('组件目录源码提交不符');
  return { bytes, sha256, catalog };
}

export async function verifyLightResources(resourceRoot, info) {
  const anchor = info.runtimeComponents;
  if (info.distributionMode !== 'light' || anchor?.schemaVersion !== 1 || anchor.catalogPath !== catalogRelativePath || anchor.target !== info.codexTarget || anchor.channel !== info.channel || !/^[a-f0-9]{40}$/.test(anchor.sourceCommit)) throw new Error('轻量构建身份或可信锚不符');
  const result = await readComponentCatalog(path.join(resourceRoot, catalogRelativePath), { target: info.codexTarget, sourceCommit: anchor.sourceCommit });
  if (result.sha256 !== anchor.catalogSha256) throw new Error('随包组件目录与编译摘要不符');
  const actualNames = [];
  async function walk(directory, prefix = '') {
    for (const name of await fs.readdir(directory)) {
      const relative = prefix ? `${prefix}/${name}` : name;
      if (!prefix && name === 'web' && info.protection !== 'phase1') continue;
      const file = path.join(directory, name), stat = await fs.lstat(file);
      if (stat.isDirectory()) await walk(file, relative);
      else actualNames.push(relative);
    }
  }
  await walk(resourceRoot);
  const expectedNames = [...Object.keys(result.catalog.baseFiles), catalogRelativePath].sort();
  if (JSON.stringify(actualNames.sort()) !== JSON.stringify(expectedNames)) throw new Error('轻包静态文件闭包不符');
  for (const [relative, entry] of Object.entries(result.catalog.baseFiles)) {
    const file = path.join(resourceRoot, relative);
    if (entry.kind !== 'file' || !(await fs.lstat(file)).isFile() || await fs.realpath(file) !== file) throw new Error('轻包静态文件类型不符');
    const actual = await digestFile(file);
    if (actual.sha256 !== entry.sha256 || actual.bytes !== entry.bytes || ((await fs.stat(file)).mode & 0o777) !== entry.mode) throw new Error(`轻包静态文件摘要或权限不符：${relative}`);
  }
  for (const component of result.catalog.components) for (const mount of component.mounts) {
    try { await fs.lstat(path.join(resourceRoot, mount)); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    throw new Error('轻包混入应下载的原生组件');
  }
  return { catalogSha256: result.sha256, target: result.catalog.target, components: result.catalog.components.length };
}

export async function copyCatalogBase({ catalogFile, destination, target, verifyOnly = false }) {
  const result = await readComponentCatalog(catalogFile, { target });
  // catalog 与 base/ 共同构成构建输入；base 是可审阅的小型随包资源。
  const source = path.join(path.dirname(catalogFile), 'base');
  for (const [relative, entry] of Object.entries(result.catalog.baseFiles)) {
    if (entry.kind !== 'file') throw new Error('主包静态资源仅允许普通文件');
    const file = path.join(source, relative);
    if (!(await fs.lstat(file)).isFile() || await fs.realpath(file) !== file) throw new Error('主包静态资源不能含链接');
    const actual = await digestFile(file);
    if (actual.sha256 !== entry.sha256 || actual.bytes !== entry.bytes || ((await fs.stat(file)).mode & 0o777) !== entry.mode) throw new Error(`主包静态资源摘要或权限不符：${relative}`);
    if (!verifyOnly) {
      const output = path.join(destination, relative);
      await fs.mkdir(path.dirname(output), { recursive: true });
      await fs.copyFile(file, output, fs.constants.COPYFILE_EXCL); await fs.chmod(output, entry.mode);
    }
  }
  if (!verifyOnly) {
    const output = path.join(destination, catalogRelativePath); await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(output, result.bytes, { flag: 'wx' });
  }
  return { schemaVersion: 1, catalogPath: catalogRelativePath, catalogSha256: result.sha256, target: result.catalog.target, sourceCommit: result.catalog.sourceCommit };
}

// resourceRoot 须由调用者提供专属候选副本；签名会修改其中的原生字节和清单。
export async function prepareMacComponentSigning(resourceRoot, signingDirectory, existing = {}) {
  if (process.platform !== 'darwin') throw new Error('Mac 组件签名须在 macOS 执行');
  const { signRongjingWorker, signVideoRuntime } = await import('./package-desktop.mjs');
  const { verifyRongjingWorker } = await import('./protection-config.mjs');
  const { verifyVideoSigning } = await import('./check-protected.mjs');
  await fs.mkdir(signingDirectory, { recursive: true });
  const anchors = {};
  for (const id of ['rongjing', 'video']) {
    const anchor = path.join(signingDirectory, `${id}-pre-sign-manifest.json`);
    if (existing[id]) await fs.copyFile(existing[id], anchor, fs.constants.COPYFILE_EXCL);
    else if (id === 'rongjing') await signRongjingWorker(path.join(resourceRoot, 'rongjing/darwin-arm64'), 'darwin-arm64', anchor);
    else await signVideoRuntime(resourceRoot, anchor);
    if (id === 'rongjing') await verifyRongjingWorker(path.join(resourceRoot, 'rongjing/darwin-arm64'), 'darwin-arm64', anchor);
    else await verifyVideoSigning(resourceRoot, anchor);
    anchors[id] = anchor;
  }
  return anchors;
}

export async function verifyRuntimeComponentSources({ resourceRoot, target, signingAnchors = {} }) {
  const { verifyCodexResources, manifest } = await import('./prepare-codex-runtime.mjs');
  const { verifyComputerUseRuntime } = await import('./prepare-computer-use-runtime.mjs');
  const { resolveEchoRuntimeBundle } = await tsImport('../packages/core/src/echo-runtime-bundle.ts', import.meta.url);
  const { verifyVideoRuntime } = await tsImport('../packages/core/src/video-runtime.ts', import.meta.url);
  const [platform, arch] = target.split('-');
  if (!manifest.targets[target]) throw new Error('不支持的组件平台');
  await verifyCodexResources(path.join(resourceRoot, 'vendor/codex', target), manifest.targets[target]);
  await verifyComputerUseRuntime(path.join(resourceRoot, 'computer-use', target), target);
  if (target === 'win32-x64') {
    await verifyWindowsEchoSources(resourceRoot);
    await verifyWindowsVideoSources(resourceRoot);
    const { verifyWindowsGitRuntime } = await import('./prepare-windows-git-runtime.mjs');
    const { verifyWindowsRongjingWorker } = await import('./windows-rongjing-runtime.mjs');
    await verifyWindowsGitRuntime(path.join(resourceRoot, 'git-runtime', target));
    await verifyWindowsRongjingWorker(path.join(resourceRoot, 'rongjing', target), target);
  } else {
    await resolveEchoRuntimeBundle(resourceRoot, platform, arch);
    const { resolveResearchRuntimeBundle } = await tsImport('../packages/core/src/social-research/runtime-bundle.ts', import.meta.url);
    await resolveResearchRuntimeBundle(resourceRoot, platform, arch);
    await verifyVideoRuntime(resourceRoot);
    const { verifyRongjingWorker } = await import('./protection-config.mjs');
    const { verifyVideoSigning } = await import('./check-protected.mjs');
    await verifyRongjingWorker(path.join(resourceRoot, 'rongjing', target), target, signingAnchors.rongjing);
    await verifyVideoSigning(resourceRoot, signingAnchors.video);
  }
}

async function readPlainManifest(root, relative, maximumBytes) {
  const file = path.join(root, relative), stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximumBytes || await fs.realpath(file) !== file) throw new Error('构建资源清单路径或大小无效');
  const bytes = await fs.readFile(file);
  return { bytes, manifest: JSON.parse(bytes.toString('utf8')) };
}

export async function verifyWindowsEchoSources(resourceRoot, expectedManifestSha256) {
  const { ECHO_RUNTIME_MANIFEST_PINS } = await tsImport('../packages/core/src/echo-runtime-pins.ts', import.meta.url);
  const target = 'win32-x64', mount = `echo/runtime/${target}`, root = path.join(resourceRoot, mount);
  const { bytes, manifest: m } = await readPlainManifest(root, 'manifest.json', 4 * 1024 * 1024);
  if (digestBytes(bytes) !== (expectedManifestSha256 ?? ECHO_RUNTIME_MANIFEST_PINS[target])) throw new Error('Echo 运行资源清单不属于当前已核验版本');
  if (m.schemaVersion !== 1 || m.platform !== target || typeof m.version !== 'string' || !m.version || !Array.isArray(m.capabilities) || !m.capabilities.every(c => typeof c === 'string' && /^[a-z][a-z0-9-]*$/.test(c)) || !m.files || typeof m.files !== 'object' || Array.isArray(m.files)) throw new Error('Echo 运行资源清单或平台不兼容');
  const python = safeRelative(m.python), source = safeRelative(m.source), names = Object.keys(m.files);
  if (!Object.hasOwn(m.files, python) || !names.some(name => name.startsWith(`${source}/`)) || names.length > 20000) throw new Error('Echo 运行资源路径未进入清单');
  const inventory = await inventoryResources(resourceRoot, [mount], target);
  const actualNames = Object.keys(inventory).map(name => name.slice(mount.length + 1)).filter(name => name !== 'manifest.json').sort();
  if (JSON.stringify(actualNames) !== JSON.stringify(names.sort())) throw new Error('Echo 运行资源清单与实际文件不一致');
  for (const name of names) {
    safeRelative(name); const actual = inventory[`${mount}/${name}`], entry = m.files[name];
    if (!entry || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256) || actual.kind !== 'file' || actual.bytes > 160 * 1024 * 1024 || actual.sha256 !== entry.sha256) throw new Error('Echo 运行资源内容校验失败');
  }
  if (!(await fs.stat(path.join(root, source))).isDirectory() || !(await fs.stat(path.join(root, python))).isFile()) throw new Error('Echo 运行入口类型无效');
  // 构建机只核对 Windows PE 文件，不在 macOS 对它做 Unix 可执行位判断。
  await fs.access(path.join(root, python), fs.constants.F_OK);
  return digestBytes(bytes);
}

export async function verifyWindowsVideoSources(resourceRoot) {
  const { videoSourceFiles, verifyVideoSources } = await import('./prepare-video-runtime.mjs');
  const sourceLock = new URL('../vendor/video/runtime-lock.json', import.meta.url);
  const lock = JSON.parse(await fs.readFile(sourceLock, 'utf8'));
  const configuration = lock.targets['win32-x64'];
  const { bytes, manifest: m } = await readPlainManifest(resourceRoot, 'video/runtime-manifest.json', 8 * 1024 * 1024);
  if (m.version !== 1 || m.target !== 'win32-x64' || m.available !== true || m.python !== configuration.pythonSource || m.lockSha256 !== digestBytes(Buffer.from(JSON.stringify(lock))) || !m.files || typeof m.files !== 'object' || Array.isArray(m.files)) throw new Error('Windows 视频清单身份或固定依赖不符');
  const bundledLock = JSON.parse(await fs.readFile(path.join(resourceRoot, 'vendor/video/runtime-lock.json'), 'utf8'));
  if (JSON.stringify(bundledLock) !== JSON.stringify(lock)) throw new Error('Windows 视频随包依赖锁不符');
  await verifyVideoSources(resourceRoot);
  const inventory = await inventoryResources(resourceRoot, componentMounts('win32-x64').video, 'win32-x64');
  const actualNames = Object.keys(inventory).filter(name => name !== 'video/runtime-manifest.json').sort();
  if (JSON.stringify(actualNames) !== JSON.stringify(Object.keys(m.files).sort())) throw new Error('Windows 视频文件闭包不符');
  for (const [name, expected] of Object.entries(m.files)) {
    safeRelative(name); const actual = inventory[name];
    if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected) || actual.kind !== 'file' || actual.sha256 !== expected) throw new Error(`Windows 视频资源摘要不符：${name}`);
  }
  for (const name of [...videoSourceFiles, 'video/ffmpeg-LICENSE.txt', 'video/ffprobe-LICENSE.txt']) if (!m.files[name]) throw new Error('Windows 视频固定资源缺项');
  for (const [name, tool] of Object.entries(configuration.tools)) if (m.files[`bin/${name}.exe`] !== tool.binarySha256) throw new Error('Windows 视频程序与固定发行版不符');
  const canvas = JSON.parse(await fs.readFile(path.join(resourceRoot, 'node_modules/@napi-rs/canvas/package.json'), 'utf8'));
  if (canvas.version !== lock.canvasVersion) throw new Error('Windows Canvas 固定版本不符');
  const python = safeRelative(m.python);
  if (!(await fs.stat(path.join(resourceRoot, python))).isFile() || await fs.realpath(path.join(resourceRoot, python)) !== path.join(resourceRoot, python)) throw new Error('Windows 视频解释器路径无效');
  return digestBytes(bytes);
}

export async function runtimeComponentBindings(resourceRoot, target) {
  const echoMount = `echo/runtime/${target}`, codexMount = `vendor/codex/${target}`;
  const echo = JSON.parse(await fs.readFile(path.join(resourceRoot, echoMount, 'manifest.json'), 'utf8'));
  const codex = JSON.parse(await fs.readFile(path.join(resourceRoot, 'vendor/codex/manifest.json'), 'utf8'));
  const python = safeRelative(echo.python), source = safeRelative(echo.source);
  const executable = safeRelative(codex.targets?.[target]?.executable);
  if (echo.platform !== target || !echo.files?.[python] || !Object.keys(echo.files).some(name => name.startsWith(`${source}/`)) || !codex.targets[target].files?.[executable]) throw new Error('组件运行入口未进入原生清单');
  const bindings = {
    codex: { executable: `${codexMount}/${executable}` },
    'echo-runtime': { python: `${echoMount}/${python}`, source: `${echoMount}/${source}` },
    rongjing: { executable: `rongjing/${target}/tuyan-rongjing-worker${target === 'win32-x64' ? '.exe' : ''}` },
    ...(target === 'win32-x64' ? { 'windows-git': { bash: 'git-runtime/win32-x64/usr/bin/bash.exe' } } : {}),
  };
  for (const [id, entries] of Object.entries(bindings)) for (const [key, relative] of Object.entries(entries)) {
    const file = path.join(resourceRoot, relative), stat = await fs.stat(file);
    const real = await fs.realpath(file);
    if (!inMount(path.relative(resourceRoot, real).split(path.sep).join('/'), componentMounts(target)[id]) || (key === 'source' ? !stat.isDirectory() : !stat.isFile())) throw new Error('组件运行入口类型或范围不符');
    if (target === 'darwin-arm64' && key !== 'source') await fs.access(file, fs.constants.X_OK);
  }
  return bindings;
}

export async function packageRuntimeComponents({ resourceRoot, output, target, sourceCommit, release, urls, signingAnchors = {} }) {
  if (!['darwin-arm64', 'win32-x64'].includes(target) || !/^[a-f0-9]{40}$/.test(sourceCommit) || !release) throw new Error('组件构建身份无效');
  const definitions = componentMounts(target);
  if (target === 'darwin-arm64') delete definitions['windows-git'];
  if (target === 'darwin-arm64' && (!signingAnchors.rongjing || !signingAnchors.video)) throw new Error('Mac 组件必须先签名并提供签前清单');
  if (target === 'darwin-arm64') {
    const { verifyRongjingWorker } = await import('./protection-config.mjs');
    const { verifyVideoSigning } = await import('./check-protected.mjs');
    await verifyRongjingWorker(path.join(resourceRoot, 'rongjing', target), target, signingAnchors.rongjing);
    await verifyVideoSigning(resourceRoot, signingAnchors.video);
  }
  for (const id of Object.keys(definitions)) {
    const url = new URL(urls[id]); if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('组件下载地址须为固定 HTTPS 来源');
  }
  const bindings = await runtimeComponentBindings(resourceRoot, target);
  for (const relative of baseResourcePaths) {
    const stat = await fs.lstat(path.join(resourceRoot, relative));
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw new Error('主包静态资源类型无效');
  }
  await fs.mkdir(output); const base = path.join(output, 'base'); await fs.mkdir(base);
  const allMounts = Object.values(definitions).flat();
  async function copyBase(relative = '') {
    for (const name of (await fs.readdir(path.join(resourceRoot, relative))).sort()) {
      const item = relative ? `${relative}/${name}` : name;
      if (inMount(item, allMounts) || item === 'web') continue;
      if (!inMount(item, baseResourcePaths) && ![...baseResourcePaths, ...allMounts].some(mount => mount.startsWith(`${item}/`))) throw new Error(`资源根含未声明主包资源：${item}`);
      if (['__pycache__', '.cache', '.tmp', '.DS_Store'].includes(name) || name.endsWith('.pyc')) throw new Error(`主包静态资源含缓存：${item}`);
      const source = path.join(resourceRoot, item), stat = await fs.lstat(source);
      if (stat.isDirectory()) await copyBase(item);
      else {
        if (!stat.isFile()) throw new Error('主包静态资源拒绝链接及特殊文件');
        const destination = path.join(base, item); await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.copyFile(source, destination, fs.constants.COPYFILE_EXCL); await fs.chmod(destination, stat.mode & 0o777);
      }
    }
  }
  await copyBase();
  for (const [id, source] of Object.entries(signingAnchors)) {
    if (!['rongjing', 'video'].includes(id)) throw new Error('未知签名锚');
    const destination = path.join(base, 'runtime-components/signing', `${id}-pre-sign-manifest.json`);
    await fs.mkdir(path.dirname(destination), { recursive: true }); await fs.copyFile(source, destination, fs.constants.COPYFILE_EXCL);
  }
  const baseFiles = {};
  for (const name of (await fs.readdir(base)).sort()) Object.assign(baseFiles, await inventoryResources(base, [name], target));
  const components = [];
  for (const [id, mounts] of Object.entries(definitions)) {
    const archive = path.join(output, `${id}-${target}.zip`);
    const packaged = await archiveRuntimeComponent({ resourceRoot, mounts, id, target, sourceCommit, archive });
    components.push({ id, label: componentLabels[id], version: release, requires: id === 'video' ? ['echo-runtime'] : [], mounts, ...(bindings[id] ? { bindings: bindings[id] } : {}), archive: { url: urls[id], ...packaged.archive }, manifestSha256: packaged.manifestSha256 });
  }
  const catalog = { schemaVersion: 1, release, target, sourceCommit, baseFiles, components };
  const bytes = canonicalBytes(catalog); parseRuntimeComponentCatalog(bytes, digestBytes(bytes));
  const file = path.join(output, 'catalog.json'); await fs.writeFile(file, bytes, { flag: 'wx' });
  return { catalogFile: file, catalogSha256: digestBytes(bytes), components: components.map(c => ({ id: c.id, ...c.archive })) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw new Error('用法：node scripts/package-runtime-components.mjs <构建配置.json>');
  const options = JSON.parse(await fs.readFile(path.resolve(process.argv[2]), 'utf8'));
  await verifyRuntimeComponentSources(options);
  console.log(JSON.stringify(await packageRuntimeComponents(options)));
}
