import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

async function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(await readFile(filePath));
  return hash.digest('hex');
}

const DEFAULT_EXCLUDED_STATIC_DIRS = new Set(['workflow-previews', 'visual-ui']);
const BUNDLED_PRODUCT_SKILLS = ['xiaohongshu-product-upload', 'xiaohongshu-shop-ops', 'baidu-netdisk'];
const DEFAULT_PRODUCT_SKILLS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../resources/product-workspace/skills',
);

async function copySkillTree(fromDir, toDir) {
  await mkdir(toDir, { recursive: true });
  for (const entry of await readdir(fromDir, { withFileTypes: true })) {
    if (entry.name === '__pycache__' || entry.name.endsWith('.pyc')) continue;
    const src = path.join(fromDir, entry.name);
    const dst = path.join(toDir, entry.name);
    const info = await lstat(src);
    if (info.isSymbolicLink()) throw new Error(`增量技能目录不能包含符号链接：${entry.name}`);
    if (info.isDirectory()) {
      // 静态商品参考图已在安装包 product-templates 内，增量包只同步脚本与说明以保持轻量
      if (entry.name === 'product-marketing' && path.basename(fromDir) === 'assets') continue;
      await copySkillTree(src, dst);
    } else if (info.isFile()) {
      await copyFile(src, dst);
    }
  }
}

async function stageProductSkills(skillsDir, targetStageRoot) {
  if (!skillsDir) return;
  const rootStat = await lstat(skillsDir).catch(() => null);
  if (!rootStat?.isDirectory()) return;
  for (const name of BUNDLED_PRODUCT_SKILLS) {
    const src = path.join(skillsDir, name);
    const skillMd = await lstat(path.join(src, 'SKILL.md')).catch(() => null);
    if (!skillMd?.isFile()) continue;
    await copySkillTree(src, path.join(targetStageRoot, 'product-workspace', 'skills', name));
  }
}

async function copyTree(fromDir, toDir, excludedTopDirs = null) {
  await mkdir(toDir, { recursive: true });
  for (const entry of await readdir(fromDir, { withFileTypes: true })) {
    if (excludedTopDirs && entry.isDirectory() && excludedTopDirs.has(entry.name)) {
      continue;
    }
    const src = path.join(fromDir, entry.name);
    const dst = path.join(toDir, entry.name);
    if (entry.isDirectory()) {
      await copyTree(src, dst, null);
    } else if (entry.isFile()) {
      await copyFile(src, dst);
    }
  }
}

function zipDirectory(sourceDir, outZip) {
  const absOut = path.resolve(outZip);
  if (process.platform === 'win32') {
    execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Compress-Archive -Path '${sourceDir.replaceAll("'", "''")}\\*' -DestinationPath '${absOut.replaceAll("'", "''")}' -CompressionLevel Optimal -Force`,
      ],
      { stdio: 'inherit' },
    );
  } else {
    execFileSync('/usr/bin/zip', ['-rq', absOut, '.'], { cwd: sourceDir, stdio: 'inherit' });
  }
}

export async function buildIncrementalUpdate(options) {
  const {
    rendererDir,
    outDir,
    version,
    commit,
    channel = 'release',
    minHostVersion = version,
    minRuntimeCodex = null,
    notes = '',
    requiresHostUpdate = false,
    requiresFullInstaller = false,
    includeMediaAssets = false,
    hostExe = null,
    fullInstaller = null,
    productSkillsDir = DEFAULT_PRODUCT_SKILLS_DIR,
  } = options;

  if (!rendererDir || !outDir || !version || !commit) {
    throw new Error('缺少必要参数：rendererDir、outDir、version、commit');
  }
  if (!['release', 'main'].includes(channel)) {
    throw new Error(`无效通道：${channel}（仅支持 release 或 main）`);
  }

  const indexHtml = path.join(rendererDir, 'index.html');
  const assetsDir = path.join(rendererDir, 'assets');
  const indexStat = await lstat(indexHtml).catch(() => null);
  const assetsStat = await lstat(assetsDir).catch(() => null);
  if (!indexStat?.isFile() || !assetsStat?.isDirectory()) {
    throw new Error('前端构建目录不完整：缺少 index.html 或 assets/');
  }

  await mkdir(outDir, { recursive: true });
  const stageRoot = await mkdtemp(path.join(os.tmpdir(), 'workbench-inc-'));
  try {
    // 1. 生成 L1 轻量覆盖包（renderer/ + 轻量商品技能脚本，跳过大静态图库）
    const excluded = includeMediaAssets ? null : DEFAULT_EXCLUDED_STATIC_DIRS;
    const overlayStage = path.join(stageRoot, 'overlay');
    await copyTree(rendererDir, path.join(overlayStage, 'renderer'), excluded);
    await stageProductSkills(productSkillsDir, overlayStage);
    const overlayFileName = `workbench-overlay-${version}-${commit}.zip`;
    const overlayZipPath = path.join(outDir, overlayFileName);
    await rm(overlayZipPath, { force: true });
    zipDirectory(overlayStage, overlayZipPath);

    const overlayAsset = {
      fileName: overlayFileName,
      sha256: await sha256File(overlayZipPath),
      size: (await stat(overlayZipPath)).size,
      rendererIndexSha256: await sha256File(indexHtml),
    };

    // 2. 可选：生成 L2 轻量宿主包（workbench-desktop.exe + renderer/ + 商品技能脚本，不含 300MB 底座）
    let hostPackage = null;
    if (hostExe) {
      const hostStage = path.join(stageRoot, 'host');
      await mkdir(hostStage, { recursive: true });
      await copyFile(hostExe, path.join(hostStage, path.basename(hostExe)));
      await copyTree(rendererDir, path.join(hostStage, 'renderer'), excluded);
      await stageProductSkills(productSkillsDir, hostStage);
      const hostFileName = `workbench-host-${version}-${commit}-win32-x64.zip`;
      const hostZipPath = path.join(outDir, hostFileName);
      await rm(hostZipPath, { force: true });
      zipDirectory(hostStage, hostZipPath);
      hostPackage = {
        fileName: hostFileName,
        sha256: await sha256File(hostZipPath),
        size: (await stat(hostZipPath)).size,
      };
    }

    // 3. 可选：记录 L3 完整安装包元数据
    let fullInstallerAsset = null;
    if (fullInstaller) {
      fullInstallerAsset = {
        fileName: path.basename(fullInstaller),
        sha256: await sha256File(fullInstaller),
        size: (await stat(fullInstaller)).size,
      };
    }

    const manifest = {
      schemaVersion: 1,
      version,
      commit,
      channel,
      publishedAt: new Date().toISOString(),
      notes,
      minHostVersion,
      minRuntimeCodex: minRuntimeCodex || null,
      requiresHostUpdate: Boolean(requiresHostUpdate),
      requiresFullInstaller: Boolean(requiresFullInstaller),
      overlay: overlayAsset,
      hostPackage,
      fullInstaller: fullInstallerAsset,
    };

    const manifestPath = path.join(outDir, 'manifest.json');
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    return { manifestPath, overlayZipPath, manifest };
  } finally {
    await rm(stageRoot, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--requires-host-update') {
      out.requiresHostUpdate = true;
    } else if (arg === '--requires-full-installer') {
      out.requiresFullInstaller = true;
    } else if (arg === '--include-media-assets') {
      out.includeMediaAssets = true;
    } else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const val = argv[i + 1];
      if (val === undefined) throw new Error(`参数缺少值：${arg}`);
      i += 1;
      const map = {
        renderer: 'rendererDir',
        'out-dir': 'outDir',
        version: 'version',
        commit: 'commit',
        channel: 'channel',
        'min-host-version': 'minHostVersion',
        'min-runtime-codex': 'minRuntimeCodex',
        notes: 'notes',
        'host-exe': 'hostExe',
        'full-installer': 'fullInstaller',
      };
      const target = map[key];
      if (!target) throw new Error(`未知参数：${arg}`);
      out[target] = val;
    }
  }
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const result = await buildIncrementalUpdate(opts);
  console.log(JSON.stringify(result.manifest, null, 2));
}
