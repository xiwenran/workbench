import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageBundledNode } from './stage-bundled-node.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const desktop = path.join(root, 'apps/desktop-rust');
const config = JSON.parse(await readFile(path.join(desktop, 'tauri.conf.json'), 'utf8'));
const args = process.argv.slice(2);
const production = args.at(-1) === '--production';
if (production) args.pop();
const [target, executable, frontendDirArg, source, output, media, ...extra] = args;
if (!['darwin-arm64', 'win32-x64'].includes(target) || !executable || !frontendDirArg || !source || !output || extra.length) {
  throw new Error('用法：node apps/desktop-rust/stage-candidate.mjs <darwin-arm64|win32-x64> <Rust 可执行文件> <React 前端目录> <附加资源目录> <新候选目录> [媒体资源目录] [--production]');
}

const mac = target === 'darwin-arm64';
const productionName = mac ? '工作台.app' : '工作台';
if (production && path.basename(output) !== productionName) {
  throw new Error(`正式更新包的输出必须是「${productionName}」`);
}
const bundleName = production ? '工作台' : config.productName;
const bundleIdentifier = production ? 'com.xili.contentworkbench' : config.identifier;
const sourceRoot = await realpath(source).catch(() => null);
const mediaRoot = media ? await realpath(media).catch(() => null) : sourceRoot;
const destination = path.resolve(output);
if (mac && (process.platform !== 'darwin' || !destination.endsWith('.app'))) {
  throw new Error('请在 macOS 组装 .app 候选');
}
const sourceCommit = execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const sourceModified = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal', '--',
  'apps/desktop-rust', 'web/src', 'web/index.html', 'web/vite.config.ts', 'web/public/branding',
  'resources/product-workspace/skills',
  'resources/agent-skills', 'scripts/workbench-bridge-client.mjs', 'scripts/workbench-notes.mjs', 'scripts/workbench-publish.mjs'], { cwd: root, encoding: 'utf8' }).trim().length > 0;
const version = `v${config.version} (${sourceCommit})`;
if (production && sourceModified) {
  throw new Error('正式更新包需要已提交的源码');
}

const videoMarker = mediaRoot ? path.join(mediaRoot, 'video/runtime-manifest.json') : null;
const video = videoMarker
  ? await readFile(videoMarker, 'utf8').then(JSON.parse, error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    })
  : null;
const availableVideo = video?.available === true && video.target === target;
const binary = name => `bin/${name}${mac ? '' : '.exe'}`;
const videoFiles = [binary('ffmpeg'), binary('ffprobe')];
const candidate = { version, target, sourceModified, video: availableVideo, signing: mac ? 'ad-hoc' : 'unsigned' };

function safeRelative(relative) {
  return typeof relative === 'string' && relative.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\:\0]/.test(part));
}

async function bundledFile(relative, resourceRoot = sourceRoot) {
  if (!resourceRoot || !safeRelative(relative)) throw new Error('随包资源路径无效');
  const file = path.join(resourceRoot, relative);
  if (await realpath(file) !== file) throw new Error(`随包资源路径指向其他位置：${relative}`);
  return file;
}

async function header(file, length, offset = 0) {
  const handle = await open(file, 'r');
  try {
    const data = Buffer.alloc(length);
    const { bytesRead } = await handle.read(data, 0, length, offset);
    if (bytesRead !== length) throw new Error('候选输入文件不完整');
    return data;
  } finally {
    await handle.close();
  }
}

const machine = await header(executable, mac ? 8 : 64);
if (mac) {
  if (machine.readUInt32LE(0) !== 0xfeedfacf || machine.readUInt32LE(4) !== 0x0100000c) {
    throw new Error('需要 Apple 芯片版 Rust 可执行文件');
  }
} else {
  if (machine.toString('ascii', 0, 2) !== 'MZ') throw new Error('需要 Windows x64 Rust 可执行文件');
  const pe = await header(executable, 6, machine.readUInt32LE(60));
  if (pe.readUInt32LE(0) !== 0x4550 || pe.readUInt16LE(4) !== 0x8664) {
    throw new Error('需要 Windows x64 Rust 可执行文件');
  }
}

const frontendStat = await lstat(frontendDirArg);
if (!frontendStat.isDirectory()) {
  throw new Error('前端输入必须为 React 构建目录（web/dist）');
}
const reactFrontendDir = path.resolve(frontendDirArg);
const indexCheck = await lstat(path.join(reactFrontendDir, 'index.html')).catch(() => null);
if (!indexCheck?.isFile()) {
  throw new Error('React 前端构建目录缺少 index.html');
}

if (await lstat(destination).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
})) throw new Error('候选输出目录已存在，请选择新目录');

const stage = await mkdtemp(path.join(path.dirname(destination), '.workbench-stage-'));
const bundle = mac ? path.join(stage, '工作台候选.app') : stage;

async function copy(from, to) {
  const stat = await lstat(from);
  if (!stat.isFile()) throw new Error(`候选输入必须为普通文件：${path.basename(from)}`);
  await mkdir(path.dirname(to), { recursive: true });
  await copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  if (process.platform !== 'win32') await chmod(to, stat.mode & 0o777);
}

async function logicalSize(directory) {
  let bytes = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    bytes += entry.isDirectory() ? await logicalSize(file) : (await lstat(file)).size;
  }
  return bytes;
}

async function copyTree(fromDir, toDir) {
  await mkdir(toDir, { recursive: true });
  for (const entry of await readdir(fromDir, { withFileTypes: true })) {
    const src = path.join(fromDir, entry.name);
    const dst = path.join(toDir, entry.name);
    if (entry.isDirectory()) {
      await copyTree(src, dst);
    } else if (entry.isFile()) {
      await copy(src, dst);
    }
  }
}

async function copySkillTree(fromDir, toDir) {
  await mkdir(toDir, { recursive: true });
  for (const entry of await readdir(fromDir, { withFileTypes: true })) {
    if (entry.name === '__pycache__' || entry.name.endsWith('.pyc')) continue;
    const src = path.join(fromDir, entry.name);
    const dst = path.join(toDir, entry.name);
    const info = await lstat(src);
    if (info.isSymbolicLink()) throw new Error(`随包技能不能包含符号链接：${entry.name}`);
    if (info.isDirectory()) {
      await copySkillTree(src, dst);
    } else if (info.isFile()) {
      await copy(src, dst);
    }
  }
}

try {
  const resources = mac ? path.join(bundle, 'Contents/Resources') : path.join(bundle, 'resources');
  const exe = mac ? path.join(bundle, 'Contents/MacOS/workbench-desktop') : path.join(bundle, 'workbench-desktop.exe');
  await copy(executable, exe);
  await copyTree(reactFrontendDir, path.join(resources, 'renderer'));
  candidate.frontend = 'react';

  const productTemplates = path.join(resources, 'product-templates');
  for (const id of ['blue-orange', 'purple-yellow', 'teal-coral', 'college', 'college-panel', 'college-note', 'editorial']) {
    const file = id + '.png';
    await copy(await bundledFile(
      `resources/product-workspace/skills/xiaohongshu-product-upload/assets/product-marketing/${file}`, root,
    ), path.join(productTemplates, file));
  }
  candidate.productTemplateBytes = await logicalSize(productTemplates);

  const productSkillsRoot = path.join(resources, 'product-workspace/skills');
  for (const skill of ['xiaohongshu-product-upload', 'xiaohongshu-shop-ops', 'baidu-netdisk']) {
    const srcSkill = path.join(root, 'resources/product-workspace/skills', skill);
    if (await realpath(srcSkill) !== srcSkill) throw new Error(`随包商品技能路径无效：${skill}`);
    await copySkillTree(srcSkill, path.join(productSkillsRoot, skill));
  }
  candidate.productSkills = ['xiaohongshu-product-upload', 'xiaohongshu-shop-ops', 'baidu-netdisk'];

  const agentSkillsRoot = path.join(resources, 'agent-skills');
  for (const skill of ['workbench-notes', 'workbench-publish', 'topic-radar']) {
    const srcSkill = path.join(root, 'resources/agent-skills', skill);
    if (await realpath(srcSkill) !== srcSkill) throw new Error(`随包 Agent 技能路径无效：${skill}`);
    await copySkillTree(srcSkill, path.join(agentSkillsRoot, skill));
  }
  for (const [dstRel, srcRel] of [
    ['workbench-publish/scripts/workbench-bridge-client.mjs', 'scripts/workbench-bridge-client.mjs'],
    ['workbench-publish/scripts/workbench-publish.mjs', 'scripts/workbench-publish.mjs'],
    ['workbench-notes/scripts/workbench-bridge-client.mjs', 'scripts/workbench-bridge-client.mjs'],
    ['workbench-notes/scripts/workbench-notes.mjs', 'scripts/workbench-notes.mjs'],
  ]) {
    const dst = path.join(agentSkillsRoot, dstRel);
    await rm(dst, { force: true });
    await copy(path.join(root, srcRel), dst);
  }
  candidate.agentSkills = ['workbench-notes', 'workbench-publish', 'topic-radar'];

  candidate.bundledNode = await stageBundledNode(resources, target);

  if (availableVideo && mediaRoot) {
    const included = {};
    for (const name of videoFiles) {
      if (!/^[a-f0-9]{64}$/.test(video.files?.[name] ?? '')) throw new Error(`媒体工具清单缺项：${name}`);
      await copy(await bundledFile(name, mediaRoot), path.join(resources, name));
      included[name] = video.files[name];
    }
    await mkdir(path.join(resources, 'video'), { recursive: true });
    for (const license of ['video/ffmpeg-LICENSE.txt', 'video/ffprobe-LICENSE.txt']) {
      const src = path.join(mediaRoot, license);
      if ((await lstat(src).catch(() => null))?.isFile()) {
        await copy(src, path.join(resources, license));
      }
    }
    const marker = JSON.stringify({ ...video, files: included }, null, 2);
    await writeFile(path.join(resources, 'video/runtime-manifest.json'), marker, { flag: 'wx' });
  }

  const info = JSON.stringify({ ...candidate, channel: production ? 'production' : 'candidate' }, null, 2);
  await writeFile(path.join(resources, 'candidate.json'), info, { flag: 'wx' });

  if (mac) {
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>${bundleName}</string>
<key>CFBundleIdentifier</key><string>${bundleIdentifier}</string>
<key>CFBundleShortVersionString</key><string>${config.version}</string>
<key>CFBundleVersion</key><string>${config.version}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleExecutable</key><string>workbench-desktop</string>
<key>CFBundleIconFile</key><string>app-icon.icns</string>
<key>NSAppleEventsUsageDescription</key><string>将选中的 PowerPoint 或 Word 资料导出为页图。</string>
</dict></plist>`;
    await writeFile(path.join(bundle, 'Contents/Info.plist'), plist, { flag: 'wx' });
    await copy(path.join(root, 'web/public/branding/app-icon.icns'), path.join(resources, 'app-icon.icns'));
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', bundle], { stdio: 'inherit' });
  }
  const logicalBytes = await logicalSize(bundle);
  await rename(bundle, destination);
  console.log(JSON.stringify({ ...candidate, candidatePath: destination, logicalBytes }));
} finally {
  await rm(stage, { recursive: true, force: true });
}
