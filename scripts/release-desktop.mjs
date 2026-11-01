import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { readComponentCatalog, copyCatalogBase, digestFile } from './package-runtime-components.mjs';
import { createShare } from './share-desktop.mjs';
import { verifyFrozenSource } from './protection-config.mjs';
import { rebasedPrefixes } from './rebase-component-catalog.mjs';
import { git, sha, hashFile, sourceEntries, freezeSource, inputFingerprint, createOwnedRun, reacquireOwnedRun, cleanupOwnedRun, diskUsage, runStage, validReceipt, verifyZipIntegrity, sampleVolumeUsage } from './release-desktop-state.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function releaseOptions(argv) {
  const allowed = ['target', 'channel', 'source-commit', 'component-catalog', 'base-app', 'output', 'validation-file'];
  const values = {};
  for (const arg of argv) {
    const match = /^--([^=]+)=(.+)$/.exec(arg);
    if (arg === '--accept-and-clean') { values.clean = true; continue; }
    if (!match || !allowed.includes(match[1]) || values[match[1]]) throw new Error(`未知或重复发行参数：${arg}`);
    values[match[1]] = match[2];
  }
  if (!['darwin-arm64', 'win32-x64'].includes(values.target) || !['candidate', 'production'].includes(values.channel ?? 'candidate')) throw new Error('需要 --target=darwin-arm64|win32-x64，channel 仅支持 candidate|production');
  for (const key of ['component-catalog', 'output']) if (!values[key] || !path.isAbsolute(values[key]) || path.resolve(values[key]) !== values[key]) throw new Error(`需要规范绝对路径 --${key}`);
  if (values['base-app'] && (!path.isAbsolute(values['base-app']) || path.resolve(values['base-app']) !== values['base-app'])) throw new Error('base-app 需要规范绝对路径');
  return { ...values, channel: values.channel ?? 'candidate' };
}

export async function readAcceptance(file, receipt) {
  if (!file || !path.isAbsolute(file) || await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile()) throw new Error('清理前需要真实验收文件 --validation-file');
  const validation = JSON.parse(await fs.readFile(file, 'utf8'));
  const zip = Object.keys(receipt.files).find(name => name.endsWith('.zip'));
  if (validation.schema !== 1 || validation.sourceCommit !== receipt.sourceCommit || validation.target !== receipt.target || validation.zipSha256 !== receipt.files[zip] || validation.runtimeValidation !== 'passed' || validation.upgradeValidation !== 'passed' || !Array.isArray(validation.evidence) || validation.evidence.length === 0) throw new Error('运行／升级验收未通过或与最终 ZIP 不匹配');
  for (const evidence of validation.evidence) {
    if (!path.isAbsolute(evidence.path) || await fs.realpath(evidence.path) !== evidence.path || !(await fs.lstat(evidence.path)).isFile() || await hashFile(evidence.path) !== evidence.sha256) throw new Error('验收证据文件缺失或摘要不符');
  }
  return { file, sha256: await hashFile(file), runtimeValidation: validation.runtimeValidation, upgradeValidation: validation.upgradeValidation };
}

export async function acceptAndClean({ receipt, output, run, validationFile, volume }) {
  if (!await validReceipt(output, receipt.inputKey)) throw new Error('最终ZIP或完整回执失效，保留构建层');
  const acceptance = validationFile ? await readAcceptance(validationFile, receipt) : undefined;
  const available = async () => { const value = await fs.statfs(volume); return value.bavail * value.bsize; };
  const freeBeforeCleanup = await available();
  await cleanupOwnedRun(run);
  receipt.cleanup = 'owned-temporary-tree-removed';
  receipt.cleanupAuthorization = 'operator explicitly accepted verified ZIP and authorized removal of owned rebuildable temporary tree';
  if (acceptance) { receipt.acceptance = acceptance; receipt.runtimeValidation = acceptance.runtimeValidation; receipt.upgradeValidation = acceptance.upgradeValidation; }
  receipt.disk.freeBeforeCleanup = freeBeforeCleanup; receipt.disk.freeAfterCleanup = await available();
  receipt.disk.observedFreeChangeBytes = receipt.disk.freeAfterCleanup - freeBeforeCleanup;
  await fs.writeFile(path.join(output, 'release-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  return receipt;
}

// These are the inputs which produce catalog.baseFiles; native component updates are a separate release operation.
export function assertBaseCompatible(repository, catalogCommit, requestedCommit, baseSourceCommit) {
  // 清单已按本次提交重算商品与抖音草稿两块主包资源时，这两块不再要求与组件版本一致
  const rebased = baseSourceCommit === undefined ? [] : baseSourceCommit === requestedCommit ? rebasedPrefixes.map(prefix => `:(exclude)resources/${prefix}`) : (() => { throw new Error('清单重算的主包资源来源与本次提交不符，须重新生成'); })();
  const paths = ['resources', 'vendor/animation-effects', 'vendor/codex/manifest.json', 'vendor/codex/LICENSE', 'vendor/codex/NOTICE',
    'packages/core/src/echo-hook-runner.py', 'packages/core/src/echo-workflow-resources.ts', 'packages/core/src/echo-content-pipeline.ts',
    'packages/core/src/vendor/wechat', 'server/src/wechat-worker.ts', 'tools/social-research-android', 'scripts/prepare-echo-pipeline-resources.mjs'];
  const changed = git(repository, ['diff', '--name-only', catalogCommit, requestedCommit, '--', ...paths, ...rebased]).trim();
  if (changed) throw new Error(`主包静态资源来源已变化，须重新准备 base/catalog（固定原生组件可继续使用）：\n${changed}`);
  const dependencyDefinition = commit => {
    const pkg = JSON.parse(git(repository, ['show', `${commit}:package.json`]));
    return JSON.stringify([pkg.dependencies, pkg.devDependencies, pkg.overrides, pkg.workspaces, pkg.engines]);
  };
  if (dependencyDefinition(catalogCommit) !== dependencyDefinition(requestedCommit) || git(repository, ['diff', '--name-only', catalogCommit, requestedCommit, '--', 'package-lock.json']).trim()) throw new Error('生成 base 的依赖或工具链定义已变化，须重新准备 base/catalog');
  const read = (commit, file) => git(repository, ['show', `${commit}:${file}`]);
  const sections = [
    ['scripts/build-desktop.mjs', 'await prepareWindowsGitRuntime(', 'await copyRuntimeDirectory(mode.isolatedMode'],
    ['scripts/build-desktop.mjs', 'const options = { bundle:', '\nawait build('],
    ['scripts/protection-config.mjs', 'export function allowedVendorEntry(', '// 校验 Git 冻结输入'],
    ['packages/core/src/echo-hook-package.ts', 'export const ECHO_HOOK_FROZEN_SOURCES:', 'const previousCaptureDependencies'],
  ];
  for (const [file, start, end] of sections) {
    const extract = source => { const a = source.indexOf(start), b = source.indexOf(end, a); if (a < 0 || b < 0) throw new Error('无法判定 base 构建来源，须重新准备 catalog'); return source.slice(a, b); };
    if (extract(read(catalogCommit, file)) !== extract(read(requestedCommit, file))) throw new Error(`主包静态资源构建方式已变化，须重新准备 base/catalog：${file}`);
  }
}

export async function restoreBase({ repository, catalogFile, target, baseApp, work }) {
  const result = await readComponentCatalog(catalogFile, { target }), destination = path.join(work, 'components');
  await fs.mkdir(destination);
  await fs.writeFile(path.join(destination, 'catalog.json'), result.bytes, { flag: 'wx' });
  let appResources;
  if (baseApp) {
    if (process.platform !== 'darwin' || await fs.realpath(baseApp) !== baseApp) throw new Error('base-app 须为本机真实已签名 Mac App 目录');
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', baseApp], { stdio: 'pipe' });
    appResources = path.join(baseApp, 'Contents/Resources/runtime-resources');
  }
  const direct = {
    'echo/echo-hook-runner.py': 'packages/core/src/echo-hook-runner.py',
    'social-research/android/runtime.py': 'tools/social-research-android/runtime.py',
    'social-research/android/research_network.py': 'tools/social-research-android/research_network.py',
    'social-research/android/research_setup.py': 'tools/social-research-android/research_setup.py',
    'social-research/android/collect_profile.py': 'tools/social-research-android/collect_profile.py',
    'social-research/android/comments.py': 'tools/social-research-android/comments.py',
    'wechat/LICENSE.txt': 'packages/core/src/vendor/wechat/LICENSE.txt',
    'wechat/QR-LICENSE.txt': 'packages/core/src/vendor/wechat/qr/LICENSE.txt',
    'wechat/source.json': 'packages/core/src/vendor/wechat/source.json',
  };
  let frozen;
  const restoredFrom = {};
  for (const [relative, entry] of Object.entries(result.catalog.baseFiles)) {
    if (entry.kind !== 'file') throw new Error('base 只允许普通文件');
    const output = path.join(destination, 'base', relative);
    await fs.mkdir(path.dirname(output), { recursive: true });
    let bytes, source;
    let originalWorker;
    for (const candidate of [path.join(path.dirname(catalogFile), 'base', relative), ...(appResources ? [path.join(appResources, relative)] : [])]) {
      try {
        const stat = await fs.lstat(candidate);
        if (!stat.isFile() || await fs.realpath(candidate) !== candidate) throw new Error('base 来源含链接或非普通文件');
        const content = await fs.readFile(candidate);
        if (relative === 'wechat/worker.mjs') originalWorker = content;
        if (sha(content) === entry.sha256 && content.length === entry.bytes) { bytes = content; source = candidate; break; }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    // Generated base is rebuilt with the actual installed esbuild, even when an old signed App has a matching copy.
    if (!bytes || relative === 'wechat/worker.mjs') {
      if (relative === 'wechat/worker.mjs') {
        frozen ??= path.join(work, 'base-source');
        for (const item of sourceEntries(repository, result.catalog.sourceCommit).filter(item => item.relative.startsWith('packages/core/src/vendor/wechat/') || ['server/src/wechat-worker.ts', 'packages/core/src/wechat-types.ts'].includes(item.relative))) {
          const file = path.join(frozen, item.relative); await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, git(repository, ['cat-file', 'blob', item.oid], null), { flag: 'wx' });
        }
        const built = await build({ absWorkingDir: repository, bundle: true, platform: 'node', target: 'node24', sourcemap: false, logLevel: 'silent', entryPoints: [path.join(frozen, 'server/src/wechat-worker.ts')], format: 'esm', write: false });
        const currentPrefix = path.relative(repository, frozen).split(path.sep).join('/') + '/';
        const originalPrefix = target === 'darwin-arm64' ? /^\/\/ (.*)server\/src\/wechat-worker\.ts$/m.exec(originalWorker?.toString() ?? '')?.[1] : '';
        if (originalPrefix === undefined) throw new Error('缺少固定 Mac worker 来源路径；须提供带有效 base 的 catalog 或已签名 base-app');
        bytes = Buffer.from(built.outputFiles[0].text.replaceAll(currentPrefix, originalPrefix)); source = `git:${result.catalog.sourceCommit}:wechat-build-with-current-esbuild`;
      } else {
        const mapped = direct[relative] ?? (relative.startsWith('animation-effects/') ? `vendor/${relative}` : relative.startsWith('vendor/codex/') ? relative : relative.startsWith('echo/workflow-sources/') ? `resources/echo-workflow-sources/${relative.slice(22)}` : relative.startsWith('echo/pipeline-sources/') ? `resources/echo-pipeline-sources/${relative.slice(22)}` : relative.startsWith('echo/hook-sources/') ? `resources/echo-hook-sources/${relative.slice(18)}` : ['product-workspace/', 'mobile-douyin/'].some(prefix => relative.startsWith(prefix)) ? `resources/${relative}` : null);
        if (!mapped) throw new Error(`缺少受信 base 来源，未下载任何组件：${relative}`);
        bytes = git(repository, ['show', `${result.catalog.sourceCommit}:${mapped}`], null); source = `git:${result.catalog.sourceCommit}:${mapped}`;
      }
    }
    if ((sha(bytes) !== entry.sha256 || bytes.length !== entry.bytes) && target === 'win32-x64') {
      const windowsBytes = Buffer.from(Buffer.from(bytes).toString('utf8').replace(/(?<!\r)\n/g, '\r\n'));
      if (sha(windowsBytes) === entry.sha256 && windowsBytes.length === entry.bytes) { bytes = windowsBytes; source += ':catalog-verified-crlf'; }
    }
    if (sha(bytes) !== entry.sha256 || bytes.length !== entry.bytes) throw new Error(`固定 base 恢复未命中 catalog 摘要，未下载任何组件：${relative}`);
    await fs.writeFile(output, bytes, { flag: 'wx', mode: entry.mode }); await fs.chmod(output, entry.mode);
    restoredFrom[relative] = source.startsWith('git:') ? source : 'verified-local-base';
  }
  await copyCatalogBase({ catalogFile: path.join(destination, 'catalog.json'), destination: work, target, verifyOnly: true });
  return { catalogFile: path.join(destination, 'catalog.json'), restoredFrom };
}

export async function releaseDesktop(options) {
  const rssSamples = [process.memoryUsage().rss], timer = setInterval(() => rssSamples.push(process.memoryUsage().rss), 500);
  let volumeSampler;
  try { volumeSampler = await sampleVolumeUsage(root); return await measuredRelease(options, rssSamples, volumeSampler); }
  finally { clearInterval(timer); if (volumeSampler) await volumeSampler.stop(); }
}
async function measuredRelease(options, rssSamples, volumeSampler) {
  if (process.platform !== 'darwin') throw new Error('当前统一发行入口须在 macOS 运行；Windows 目标可交叉打包');
  const commit = options['source-commit'] ?? git(root, ['rev-parse', 'HEAD']).trim();
  const catalog = await readComponentCatalog(options['component-catalog'], { target: options.target });
  assertBaseCompatible(root, catalog.catalog.sourceCommit, commit, catalog.catalog.baseSourceCommit);
  const output = options.output;
  if (await fs.realpath(path.dirname(output)) !== path.dirname(output) || output === root || output.startsWith(path.join(root, '.tmp') + path.sep) || output.startsWith('/Applications/') || (options['base-app'] && (output === options['base-app'] || output.startsWith(options['base-app'] + path.sep)))) throw new Error('最终输出须在已有真实父目录中，且与源码、日用应用和临时区分开');
  const keyOptions = { commit, target: options.target, channel: options.channel, catalog: catalog.sha256, signing: process.env.WORKBENCH_MAC_SIGNING_IDENTITY ?? '', format: 'share-zip-v1' };
  const started = performance.now(), measurements = [], inputKey = await inputFingerprint(root, keyOptions);
  const previous = await validReceipt(output, inputKey);
  if (previous) {
    if (options.clean && previous.cleanup !== 'owned-temporary-tree-removed') {
      const owned = await reacquireOwnedRun(path.join(root, '.tmp/protection'), previous.runOwner);
      try { await acceptAndClean({ receipt: previous, output, run: owned, validationFile: options['validation-file'], volume: root }); }
      finally { if (owned.lock.fd !== -1) await owned.lock.close(); }
    }
    return { ...previous, reused: true, reuseValidationMs: Math.round(performance.now() - started) };
  }
  try { await fs.lstat(output); throw new Error('输出已存在但没有匹配且完整的发行回执；保留原件，请使用新的 --output'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const run = await createOwnedRun(path.join(root, '.tmp/protection')), work = path.join(run.directory, 'work'), sourceRoot = path.join(work, 'source');
  await fs.mkdir(work);
  const available = async () => { const value = await fs.statfs(root); return value.bavail * value.bsize; };
  const freeBefore = await available();
  try {
    let step = performance.now();
    await freezeSource(root, commit, sourceRoot);
    await verifyFrozenSource(root, { sourceRoot, sourceCommit: commit });
    const base = await restoreBase({ repository: root, catalogFile: options['component-catalog'], target: options.target, baseApp: options['base-app'], work });
    measurements.push({ name: 'freeze-and-base', durationMs: Math.round(performance.now() - step), rssScope: 'in-process', rssBytesAtEnd: process.memoryUsage().rss });
    const [platform, arch] = options.target.split('-');
    const args = [platform, arch, '--light', ...(platform === 'darwin' ? ['--protected'] : []), `--channel=${options.channel}`, `--run-id=${path.basename(run.directory)}`, `--source-root=${sourceRoot}`, `--source-commit=${commit}`, `--component-catalog=${base.catalogFile}`];
    await runStage('build', ['scripts/build-desktop.mjs', ...args], { root, measurements, owner: run });
    const packageStdout = await runStage('package-without-zip', ['scripts/package-desktop.mjs', ...args, '--no-archive'], { root, measurements, owner: run });
    const packaged = JSON.parse(packageStdout.trim().split('\n').at(-1));
    if (packaged.packagePaths.length !== 1 || packaged.archives.length !== 0) throw new Error('统一入口应只制作一个应用，且打包阶段不压缩 ZIP');
    const app = platform === 'darwin' ? path.join(packaged.packagePaths[0], `${options.channel === 'production' ? '工作台' : '工作台候选'}.app`) : packaged.packagePaths[0];
    step = performance.now();
    const share = await createShare(app, output, platform);
    measurements.push({ name: 'share-single-zip', durationMs: Math.round(performance.now() - step), rssScope: 'in-process', rssBytesAtEnd: process.memoryUsage().rss });
    await verifyFrozenSource(root, { sourceRoot, sourceCommit: commit });
    if (await inputFingerprint(root, keyOptions) !== inputKey) throw new Error('实际构建输入在本轮发生变化，产物未登记为可复用');
    if ((await digestFile(path.join(output, share.zip))).sha256 !== share.sha256) throw new Error('最终 ZIP 回读摘要不符');
    const archiveValidation = await verifyZipIntegrity(path.join(output, share.zip));
    if (!archiveValidation.passed) throw new Error('最终 ZIP 结构或 CRC 校验失败，保留构建层');
    const files = {};
    for (const name of (await fs.readdir(output)).sort()) files[name] = await hashFile(path.join(output, name));
    const receipt = { schema: 1, status: 'complete', inputKey, sourceCommit: commit, target: options.target, channel: options.channel, files,
      components: { catalogSha256: catalog.sha256, sourceCommit: catalog.catalog.sourceCommit, nativeComponentsRebuilt: false, nativeComponentsDownloaded: false, baseRecovery: base.restoredFrom },
      runDirectory: run.directory, runOwner: run.owner, measurements, archiveValidation, parentRss: { sampleIntervalMs: 500, samples: rssSamples.length, peakSampleBytes: Math.max(...rssSamples), scope: 'release entry process; brief synchronous peaks may be missed; child trees recorded per stage' }, totalMs: Math.round(performance.now() - started), disk: { temporaryAtCompletion: await diskUsage(run.directory), temporaryScope: 'end-of-build snapshot; not peak', volumeSampling: volumeSampler.data, freeBefore, freeAfterBuild: await available() }, cleanup: 'retained-awaiting-acceptance', runtimeValidation: 'not-run', upgradeValidation: 'not-run', reused: false };
    await volumeSampler.stop();
    const receiptFile = path.join(output, 'release-receipt.json');
    await fs.writeFile(receiptFile, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
    if (options.clean) {
      await acceptAndClean({ receipt, output, run, validationFile: options['validation-file'], volume: root });
    }
    return receipt;
  } catch (error) {
    await fs.writeFile(path.join(run.directory, 'release-failure.json'), JSON.stringify({ status: 'failed', message: error.message, measurements }, null, 2) + '\n');
    throw new Error(`${error.message}\n失败现场保留：${run.directory}`, { cause: error });
  } finally { if (run.lock.fd !== -1) await run.lock.close(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--help')) console.log('npm run release:desktop -- --target=darwin-arm64|win32-x64 --component-catalog=/绝对路径/catalog.json --output=/绝对路径/新发行目录 [--base-app=/Applications/工作台.app] [--channel=production] [--source-commit=完整commit] [--accept-and-clean] [--validation-file=/绝对路径/实际验收.json]\n固定组件不重制、不发布；同输入且最终ZIP与回执完整时复用。--accept-and-clean 表示接受本次已核验ZIP并授权永久清理自有临时层，不代表运行或升级验证通过；有实际验收文件时可另外登记。');
  else console.log(JSON.stringify(await releaseDesktop(releaseOptions(process.argv.slice(2)))));
}
