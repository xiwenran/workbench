import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageWechatShare } from './stage-wechat-share.mjs';
import { stageWechatRuntime } from './stage-wechat-runtime.mjs';
import { stageBrowserAutomation } from './stage-browser-automation.mjs';
import { stageYouTubeRuntime } from './stage-youtube-runtime.mjs';
import { stageLegacyEcho } from './stage-legacy-echo.mjs';
import { stageControlledVideo } from './stage-controlled-video.mjs';
import { verifyComputerUseRuntime } from '../../scripts/prepare-computer-use-runtime.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const desktop = path.join(root, 'apps/desktop-rust');
const config = JSON.parse(await readFile(path.join(desktop, 'tauri.conf.json'), 'utf8'));
const manifests = await Promise.all([
  readFile(path.join(desktop, 'codex-manifest.json'), 'utf8').then(JSON.parse),
  readFile(path.join(root, 'vendor/codex/manifest.json'), 'utf8').then(JSON.parse),
]);
const args = process.argv.slice(2);
const production = args.at(-1) === '--production';
if (production) args.pop();
const [target, executable, wasm, source, output, media, ...extra] = args;
if (!['darwin-arm64', 'win32-x64'].includes(target) || !executable || !wasm || !source || !output || extra.length) {
  throw new Error('用法：node apps/desktop-rust/stage-candidate.mjs <darwin-arm64|win32-x64> <Rust 可执行文件> <WASM> <引擎资源目录> <新候选目录> [媒体资源目录]');
}

const mac = target === 'darwin-arm64';
const productionName = mac ? '工作台.app' : '工作台';
if (production && path.basename(output) !== productionName) {
  throw new Error(`正式更新包的输出必须是「${productionName}」`);
}
const bundleName = production ? '工作台' : config.productName;
const bundleIdentifier = production ? 'com.xili.contentworkbench' : config.identifier;
const sourceRoot = await realpath(source);
const mediaRoot = media ? await realpath(media) : sourceRoot;
const destination = path.resolve(output);
if (mac && (process.platform !== 'darwin' || !destination.endsWith('.app'))) {
  throw new Error('请在 macOS 组装 .app 候选');
}
const sourceCommit = execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const sourceModified = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal', '--',
  'apps/desktop-rust', 'web/src', 'web/index.html', 'web/vite.config.ts', 'vendor/codex/manifest.json', 'web/public/branding',
  'resources/product-workspace/skills',
  'resources/agent-skills', 'scripts/workbench-notes.mjs', 'scripts/workbench-publish.mjs',
  'resources/mobile-douyin', 'apps/wechat-share',
  'packages/core/src/vendor/wechat', 'scripts/prepare-browser-automation-runtime.mjs',
  'packages/core/src/browser-automation-service.ts', 'packages/core/src/browser-automation-runtime.ts',
  'packages/core/src/browser-automation-transport.ts', 'packages/core/src/browser-automation-types.ts',
  'resources/echo-hook-sources', 'packages/core/src/echo-hook-package.ts', 'packages/core/src/echo-hook-runner.py',
  'scripts/video', 'vendor/video', 'tools/material-video', 'scripts/prepare-video-runtime.mjs',
  'packages/core/src/video-*.ts',
  'scripts/prepare-wechat-chat-share.mjs',
  'packages/core/src/social-research/youtube-runtime-pins.json'], { cwd: root, encoding: 'utf8' }).trim().length > 0;
const version = `v${config.version} (${sourceCommit})`;
const engine = JSON.parse(await readFile(await bundledFile(`vendor/codex/${target}/codex-package.json`), 'utf8'));
if (production && (sourceModified || engine.version !== manifests[0].version)) {
  throw new Error('正式更新包需要已提交的源码和轻量版固定 Codex');
}
const codex = manifests.find(manifest => manifest.version === engine.version);
if (!codex) throw new Error('候选引擎版本不在固定清单内');
const files = codex.targets[target].files;
const videoMarker = path.join(mediaRoot, 'video/runtime-manifest.json');
const video = await readFile(videoMarker, 'utf8').then(JSON.parse, error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
const availableVideo = video?.available === true && video.target === target;
const binary = name => `bin/${name}${mac ? '' : '.exe'}`;
const videoFiles = [
  binary('ffmpeg'), binary('ffprobe'), 'vendor/video/fonts/NotoSansSC-Regular.ttf',
  ...['ip-hand', 'ip-anchor', 'identity', 'style'].map(name => `tools/handdraw-production/assets/${name}.png`),
];
const candidate = { version, target, sourceModified, codex: codex.version, video: availableVideo, signing: mac ? 'ad-hoc' : 'unsigned' };

function safeRelative(relative) {
  return typeof relative === 'string' && relative.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\:\0]/.test(part));
}

async function bundledFile(relative, resourceRoot = sourceRoot) {
  if (!safeRelative(relative)) throw new Error('随包资源路径无效');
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
const frontendStat = await lstat(wasm);
const reactFrontendDir = frontendStat.isDirectory() ? path.resolve(wasm) : null;
if (reactFrontendDir) {
  const indexCheck = await lstat(path.join(reactFrontendDir, 'index.html')).catch(() => null);
  if (!indexCheck?.isFile()) {
    throw new Error('React 前端构建目录缺少 index.html');
  }
} else if (!(await header(wasm, 8)).equals(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]))) {
  throw new Error('Rust/WASM 界面文件无效');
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
  if (reactFrontendDir) {
    await copyTree(reactFrontendDir, path.join(resources, 'renderer'));
    candidate.frontend = 'react';
  } else {
    for (const name of ['loader.js', 'workbench.css']) {
      await copy(path.join(desktop, 'renderer', name), path.join(resources, 'renderer', name));
    }
    const indexHtml = (await readFile(path.join(desktop, 'renderer/index.html'), 'utf8'))
      .replaceAll('__WORKBENCH_VERSION__', version);
    await mkdir(path.join(resources, 'renderer'), { recursive: true });
    await writeFile(path.join(resources, 'renderer/index.html'), indexHtml, { flag: 'wx' });
    await copy(wasm, path.join(resources, 'renderer/workbench.wasm'));
    for (const rel of [
      'animation-effects/runtime.js',
      'animation-effects/catalog.json',
      ...['camera', 'lp', 'motion', 'motion2', 'photo', 'ui'].map(pack => `animation-effects/packs/${pack}/pack.js`),
    ]) {
      await copy(path.join(desktop, 'renderer', rel), path.join(resources, 'renderer', rel));
    }
    candidate.frontend = 'wasm';
  }
  const previews = path.join(resources, 'renderer/workflow-previews');
  if (!reactFrontendDir) {
    execFileSync(path.resolve(executable), ['--prepare-visual-previews', path.join(root, 'web/public/workflow-previews'), previews]);
  }
  candidate.previewCount = (await readdir(previews)).length;
  candidate.previewBytes = await logicalSize(previews);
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
  await copy(path.join(root, 'scripts/workbench-publish.mjs'), path.join(agentSkillsRoot, 'workbench-publish/scripts/workbench-publish.mjs'));
  await copy(path.join(root, 'scripts/workbench-publish.mjs'), path.join(agentSkillsRoot, 'workbench-notes/scripts/workbench-publish.mjs'));
  await copy(path.join(root, 'scripts/workbench-notes.mjs'), path.join(agentSkillsRoot, 'workbench-notes/scripts/workbench-notes.mjs'));
  candidate.agentSkills = ['workbench-notes', 'workbench-publish', 'topic-radar'];
  for (const name of Object.keys(files)) {
    const relative = `vendor/codex/${target}/${name}`;
    await copy(await bundledFile(relative), path.join(resources, relative));
  }
  for (const name of ['LICENSE', 'NOTICE']) {
    await copy(path.join(root, 'vendor/codex', name), path.join(resources, 'vendor/codex', name));
  }
  candidate.wechatRuntime = await stageWechatRuntime(resources, target);
  candidate.browserAutomation = await stageBrowserAutomation(root, resources);
  const cuaCandidates = [
    path.join(sourceRoot, 'computer-use', target),
    path.join(root, 'vendor/computer-use/0.37.0/prepared/computer-use', target),
  ];
  for (const cuaSource of cuaCandidates) {
    const stat = await lstat(cuaSource).catch(() => null);
    if (!stat?.isDirectory()) continue;
    const cuaManifest = await verifyComputerUseRuntime(cuaSource, target);
    const cuaDest = path.join(resources, 'computer-use', target);
    await copyTree(cuaSource, cuaDest);
    if (mac) {
      execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', path.join(cuaDest, 'bin/cua-driver')], { stdio: 'inherit' });
    }
    candidate.computerUse = { version: cuaManifest.version, target };
    break;
  }
  await copyTree(path.join(root, 'resources/echo-hook-sources'), path.join(resources, 'echo/hook-sources'));
  if (mac) {
    candidate.mobileDouyin = true;
    if (production) {
      await stageLegacyEcho(mediaRoot, resources);
      candidate.wechatShare = await stageWechatShare({
        sourceRoot: root, work: path.join(stage, 'wechat-share-work'), bundle,
        bundleId: bundleIdentifier, revision: sourceCommit,
      });
    }
  }
  if (availableVideo && mac && production) {
    candidate.videoRenderer = await stageControlledVideo(root, resources, mediaRoot);
  } else if (availableVideo) {
    const included = {};
    for (const name of videoFiles) {
      if (!/^[a-f0-9]{64}$/.test(video.files?.[name] ?? '')) throw new Error(`视频资源清单缺项：${name}`);
      await copy(await bundledFile(name, mediaRoot), path.join(resources, name));
      included[name] = video.files[name];
    }
    await copy(await bundledFile(`${videoFiles[2]}.OFL.txt`, mediaRoot), path.join(resources, `${videoFiles[2]}.OFL.txt`));
    await mkdir(path.join(resources, 'video'));
    const marker = JSON.stringify({ ...video, files: included }, null, 2);
    await writeFile(path.join(resources, 'video/runtime-manifest.json'), marker, { flag: 'wx' });
  }
  const youtubeRuntime = await stageYouTubeRuntime(mediaRoot, resources, target);
  if (youtubeRuntime) candidate.youtubeRuntime = youtubeRuntime;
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
<key>NSAppleEventsUsageDescription</key><string>将你选中的 PowerPoint 或 Word 资料导出为页图。</string>
</dict></plist>`;
    await writeFile(path.join(bundle, 'Contents/Info.plist'), plist, { flag: 'wx' });
    await copy(path.join(root, 'web/public/branding/app-icon.icns'), path.join(resources, 'app-icon.icns'));
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', bundle], { stdio: 'inherit' });
    if (candidate.wechatShare) {
      execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle], { stdio: 'inherit' });
    }
  }
  const logicalBytes = await logicalSize(bundle);
  await rename(bundle, destination);
  console.log(JSON.stringify({ ...candidate, candidatePath: destination, logicalBytes }));
} finally {
  await rm(stage, { recursive: true, force: true });
}
