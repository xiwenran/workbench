import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC_REPO = 'xiwenran/workbench-runtime-components';
const STABLE_PREFIX = 'workbench-v';
const BETA_TAG = 'workbench-beta-latest';
const KEEP_STABLE_RELEASES = 2;

function parseArgs(argv) {
  const out = { dryRun: false, repo: PUBLIC_REPO };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      out.dryRun = true;
    } else if (arg === '--dist-dir') {
      out.distDir = argv[++i];
    } else if (arg === '--repo') {
      out.repo = argv[++i];
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (!out.distDir) {
    throw new Error('用法：node apps/desktop-rust/publish-public-release.mjs --dist-dir <含 manifest.json 的目录> [--dry-run]');
  }
  return out;
}

function gh(args, dryRun) {
  if (dryRun) {
    console.log(`[dry-run] gh ${args.join(' ')}`);
    return '';
  }
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const distDir = path.resolve(opts.distDir);
  const manifestPath = path.join(distDir, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

  if (!manifest.version || !manifest.commit || !['release', 'main'].includes(manifest.channel)) {
    throw new Error('manifest.json 缺少有效的 version / commit / channel 字段');
  }

  const isStable = manifest.channel === 'release';
  const tag = isStable ? `${STABLE_PREFIX}${manifest.version}-${manifest.commit}` : BETA_TAG;
  const title = isStable
    ? `工作台 v${manifest.version} (${manifest.commit})`
    : `工作台测试版增量 (${manifest.commit})`;
  const notes = manifest.notes || title;

  const allowedNames = new Set(['manifest.json', 'SHA256SUMS.txt']);
  if (manifest.overlay?.fileName) allowedNames.add(manifest.overlay.fileName);
  if (manifest.hostPackage?.fileName) allowedNames.add(manifest.hostPackage.fileName);
  if (isStable && manifest.fullInstaller?.fileName) allowedNames.add(manifest.fullInstaller.fileName);

  const entries = await readdir(distDir);
  const assets = entries
    .filter((name) => allowedNames.has(name))
    .map((name) => path.join(distDir, name));

  if (!assets.some((p) => path.basename(p) === 'manifest.json')) {
    throw new Error('发布目录缺少 manifest.json');
  }

  console.log(`目标公开仓：${opts.repo}`);
  console.log(`发布通道：${manifest.channel} -> Tag: ${tag}`);
  console.log(`附件列表：\n${assets.map((a) => `  - ${path.basename(a)}`).join('\n')}`);

  if (isStable) {
    let exists = false;
    try {
      execFileSync('gh', ['release', 'view', tag, '--repo', opts.repo, '--json', 'tagName'], { stdio: 'ignore' });
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      gh(['release', 'upload', tag, ...assets, '--repo', opts.repo, '--clobber'], opts.dryRun);
    } else {
      gh(['release', 'create', tag, ...assets, '--repo', opts.repo, '--title', title, '--notes', notes], opts.dryRun);
    }

    // 仅清理工作台自身的旧稳定版（严格匹配 workbench-v 前缀，绝不碰 echo-* 或旧组件 Release）
    if (!opts.dryRun) {
      const listRaw = gh(['release', 'list', '--repo', opts.repo, '--limit', '30', '--json', 'tagName,isPrerelease,isDraft'], false);
      const releases = JSON.parse(listRaw || '[]');
      const oldStable = releases
        .filter((r) => !r.isPrerelease && !r.isDraft && typeof r.tagName === 'string' && r.tagName.startsWith(STABLE_PREFIX))
        .slice(KEEP_STABLE_RELEASES);
      for (const old of oldStable) {
        console.log(`清理旧工作台稳定版：${old.tagName}`);
        gh(['release', 'delete', old.tagName, '--repo', opts.repo, '--yes', '--cleanup-tag'], false);
      }
    }
  } else {
    try {
      execFileSync('gh', ['release', 'view', tag, '--repo', opts.repo, '--json', 'tagName'], { stdio: 'ignore' });
      gh(['release', 'delete', tag, '--repo', opts.repo, '--yes', '--cleanup-tag'], opts.dryRun);
    } catch {
      // 不存在旧 beta-latest，直接创建
    }
    gh(['release', 'create', tag, ...assets, '--repo', opts.repo, '--prerelease', '--title', title, '--notes', notes], opts.dryRun);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await main();
}
