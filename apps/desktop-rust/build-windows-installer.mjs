import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentFile = fileURLToPath(import.meta.url);
const desktopDir = path.dirname(currentFile);
const repoRoot = path.resolve(desktopDir, '../..');
const defaultScript = path.join(desktopDir, 'installer/windows/workbench.nsi');
const defaultIcon = path.join(repoRoot, 'web/public/branding/app-icon.ico');

export function parseArgs(argv) {
  const options = {
    source: '',
    out: '',
    version: '',
    channel: '',
    makensis: '',
    icon: defaultIcon,
    script: defaultScript,
    receipt: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      throw new Error(`未知参数：${token}`);
    }
    const key = token.slice(2);
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) {
      throw new Error(`参数缺少取值：--${key}`);
    }
    i += 1;
    if (!(key in options)) {
      throw new Error(`不支持的参数：--${key}`);
    }
    options[key] = value;
  }
  if (!options.source) {
    throw new Error('缺少 --source <已组装的 Windows 目录>');
  }
  return options;
}

export function normalizeViVersion(version) {
  const match = String(version ?? '').match(/(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) {
    throw new Error(`版本号格式无效，需包含 x.y.z：${version}`);
  }
  return `${match[1]}.${match[2]}.${match[3]}.${match[4] ?? '0'}`;
}

export function resolveChannelMeta(channel, tauriConfig) {
  if (channel === 'production') {
    return {
      channel: 'production',
      appName: '工作台',
      appId: 'com.xili.contentworkbench',
      installDirName: 'ContentWorkbench',
      fileSlug: 'ContentWorkbench',
    };
  }
  if (channel === 'candidate') {
    return {
      channel: 'candidate',
      appName: tauriConfig.productName || '工作台 Tauri 候选',
      appId: tauriConfig.identifier || 'com.xili.contentworkbench.tauri-candidate',
      installDirName: 'ContentWorkbenchCandidate',
      fileSlug: 'ContentWorkbench-Candidate',
    };
  }
  throw new Error(`无效的安装通道：${channel}（仅支持 production 或 candidate）`);
}

export function buildMakensisArgs({
  scriptPath,
  sourceDir,
  outFile,
  iconPath,
  version,
  channelMeta,
}) {
  const viVersion = normalizeViVersion(version);
  return [
    '-INPUTCHARSET', 'UTF8',
    '-V3',
    `-DAPP_NAME=${channelMeta.appName}`,
    `-DAPP_VERSION=${version}`,
    `-DAPP_VI_VERSION=${viVersion}`,
    `-DAPP_ID=${channelMeta.appId}`,
    `-DAPP_CHANNEL=${channelMeta.channel}`,
    `-DINSTALL_DIR_NAME=${channelMeta.installDirName}`,
    `-DSOURCE_DIR=${sourceDir}`,
    `-DOUT_FILE=${outFile}`,
    `-DAPP_ICON=${iconPath}`,
    scriptPath,
  ];
}

export async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function resolveMakensisBinary(explicitPath) {
  if (explicitPath) return explicitPath;
  if (process.env.MAKENSIS_BIN) return process.env.MAKENSIS_BIN;
  if (process.platform === 'win32') {
    const candidates = [
      'C:\\Program Files (x86)\\NSIS\\makensis.exe',
      'C:\\Program Files\\NSIS\\makensis.exe',
    ];
    for (const candidate of candidates) {
      const stat = await lstat(candidate).catch(() => null);
      if (stat?.isFile()) return candidate;
    }
  }
  return 'makensis';
}

export async function buildWindowsInstaller(rawOptions, deps = {}) {
  const execFn = deps.execFileSync ?? execFileSync;
  const tauriConfig = JSON.parse(await readFile(path.join(desktopDir, 'tauri.conf.json'), 'utf8'));
  const sourceDir = await realpath(rawOptions.source);
  const exePath = path.join(sourceDir, 'workbench-desktop.exe');
  const candidateJsonPath = path.join(sourceDir, 'resources/candidate.json');

  const exeStat = await lstat(exePath).catch(() => null);
  if (!exeStat?.isFile()) {
    throw new Error(`随包目录缺少 workbench-desktop.exe：${sourceDir}`);
  }
  const candidateMeta = JSON.parse(await readFile(candidateJsonPath, 'utf8'));
  if (candidateMeta.target !== 'win32-x64') {
    throw new Error(`仅支持 win32-x64 目录，当前为：${candidateMeta.target}`);
  }

  const channel = rawOptions.channel || candidateMeta.channel || 'candidate';
  if (candidateMeta.channel && candidateMeta.channel !== channel) {
    throw new Error(`目录通道（${candidateMeta.channel}）与指定通道（${channel}）不一致`);
  }
  const channelMeta = resolveChannelMeta(channel, tauriConfig);
  const version = rawOptions.version || tauriConfig.version;
  const iconPath = await realpath(rawOptions.icon || defaultIcon);
  const scriptPath = await realpath(rawOptions.script || defaultScript);

  const defaultOutName = `${channelMeta.fileSlug}-${version}-win32-x64-setup.exe`;
  const outFile = path.resolve(rawOptions.out || path.join(path.dirname(sourceDir), defaultOutName));
  await mkdir(path.dirname(outFile), { recursive: true });

  const makensis = await resolveMakensisBinary(rawOptions.makensis);
  const args = buildMakensisArgs({
    scriptPath,
    sourceDir,
    outFile,
    iconPath,
    version,
    channelMeta,
  });

  execFn(makensis, args, { stdio: 'inherit' });

  const outStat = await lstat(outFile).catch(() => null);
  if (!outStat?.isFile() || outStat.size === 0) {
    throw new Error(`未生成有效的安装程序：${outFile}`);
  }
  const sha256 = await sha256File(outFile);
  const receipt = {
    installer: outFile,
    fileName: path.basename(outFile),
    bytes: outStat.size,
    sha256,
    version,
    bundleVersion: candidateMeta.version,
    target: candidateMeta.target,
    channel: channelMeta.channel,
    appName: channelMeta.appName,
    appId: channelMeta.appId,
    codex: candidateMeta.codex,
    frontend: candidateMeta.frontend,
    signing: 'unsigned',
  };
  if (rawOptions.receipt) {
    const receiptPath = path.resolve(rawOptions.receipt);
    await mkdir(path.dirname(receiptPath), { recursive: true });
    await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
  }
  return receipt;
}

if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  const options = parseArgs(process.argv.slice(2));
  const receipt = await buildWindowsInstaller(options);
  console.log(JSON.stringify(receipt, null, 2));
}
