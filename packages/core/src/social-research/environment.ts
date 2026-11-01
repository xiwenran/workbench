import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { createWriteStream, createReadStream } from 'node:fs';
import { DOMParser } from 'linkedom';
import JSZip from 'jszip';
import { nativeDevice, pythonExecutable, type NativePlatform } from './native.js';

const exec = promisify(execFile);
export const androidTerms = 'https://developer.android.com/studio/terms';
export interface EnvironmentProgress { status: 'idle' | 'running' | 'complete' | 'failed'; message: string; downloadedBytes?: number; totalBytes?: number; percent?: number }
interface Asset { url: string; size: number; checksum: string; algorithm: 'sha1' | 'sha256'; format: 'zip' | 'tar'; name: string }
export function environmentTarget(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin' && ['arm64', 'x64'].includes(arch)) return { os: 'mac', javaArch: arch === 'arm64' ? 'aarch64' : 'x64', pythonTarget: arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin', image: arch === 'arm64' ? 'arm64-v8a' : 'x86_64' };
  if (platform === 'win32' && arch === 'x64') return { os: 'windows', javaArch: 'x64', pythonTarget: 'x86_64-pc-windows-msvc', image: 'x86_64' };
  throw new Error('采集环境支持 Apple 芯片／Intel Mac 和 Windows x64；当前电脑暂不支持');
}
export function androidToolJavaArgs(toolsRoot: string, tool: 'sdkmanager' | 'avdmanager', dataRoot: string) {
  // AVD 沿用官方脚本；SDK 的兼容 Java 入口使用完整 classpath。参数数组不经过 shell。
  return [`-Djava.io.tmpdir=${path.join(dataRoot, 'tmp')}`, `-Djava.util.prefs.userRoot=${path.join(dataRoot, 'java-prefs')}`,
    `-Dcom.android.sdkmanager.toolsdir=${toolsRoot}`, '-cp', path.join(toolsRoot, 'lib', tool === 'sdkmanager' ? '*' : 'avdmanager-classpath.jar'),
    tool === 'sdkmanager' ? 'com.android.sdklib.tool.sdkmanager.SdkManagerCli' : 'com.android.sdklib.tool.AvdManagerCli'];
}
export async function configureNewAvd(file: string) {
  // avdmanager 的裸设备默认关闭 GPU；与桌面 AVD 常规设置一致，启用自动选择，并限制并发核心数。
  const values = { 'hw.gpu.enabled': 'yes', 'hw.gpu.mode': 'auto', 'hw.cpu.ncore': '2', 'hw.audioInput': 'no' };
  const lines = (await fs.readFile(file, 'utf8')).split(/\r?\n/).filter(line => line.trim() && !(line.split('=')[0]!.trim() in values));
  await fs.writeFile(file, [...lines, ...Object.entries(values).map(([key, value]) => `${key}=${value}`)].join('\n') + '\n');
}
function allowedDownload(url: string) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.username || u.password || !['dl.google.com', 'api.github.com', 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'api.adoptium.net'].includes(u.hostname)) throw new Error('组件下载来源不在官方清单中');
  return u.href;
}
async function remote(url: string) {
  const response = await fetch(allowedDownload(url), { headers: { 'User-Agent': 'content-workbench-runtime' }, signal: AbortSignal.timeout(60_000) });
  allowedDownload(response.url);
  if (!response.ok) throw new Error(`组件来源访问失败：HTTP ${response.status}`);
  return response;
}
export function archivePath(root: string, name: string) {
  const pieces = name.replace(/\\/g, '/').split('/');
  if (name.startsWith('/') || pieces.some(p => p === '..' || p.includes(':'))) throw new Error('压缩包包含越界路径');
  const file = path.resolve(root, ...pieces);
  if (file !== path.resolve(root) && !file.startsWith(path.resolve(root) + path.sep)) throw new Error('压缩包路径越界');
  return file;
}
export async function extractEnvironmentArchive(file: string, destination: string, format: Asset['format']) {
  await fs.mkdir(destination, { recursive: true });
  if (format === 'zip') {
    const zip = await JSZip.loadAsync(await fs.readFile(file));
    for (const entry of Object.values(zip.files)) {
      const target = archivePath(destination, (entry as any).unsafeOriginalName ?? entry.name);
      if (((Number(entry.unixPermissions) & 0o170000) === 0o120000)) throw new Error('ZIP 包含不支持的链接');
      if (entry.dir) await fs.mkdir(target, { recursive: true });
      else { await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, await entry.async('nodebuffer'), { mode: Number(entry.unixPermissions) & 0o111 ? 0o755 : 0o644 }); }
    }
  } else {
    const { stdout } = await exec('tar', ['-tf', file], { maxBuffer: 8 * 1024 * 1024 });
    for (const name of stdout.split(/\r?\n/).filter(Boolean)) archivePath(destination, name);
    await exec('tar', ['-xf', file, '-C', destination], { timeout: 180_000 });
  }
}
async function digest(file: string, algorithm: Asset['algorithm']) {
  const hash = createHash(algorithm); for await (const chunk of createReadStream(file)) hash.update(chunk); return hash.digest('hex');
}
export class ResearchEnvironmentManager {
  progress: EnvironmentProgress = { status: 'idle', message: '尚未开始安装' };
  private currentRoot: string;
  private active?: Promise<void>;
  private controller = new AbortController();
  private children = new Set<ReturnType<typeof spawn>>();
  readonly configFile: string;
  constructor(readonly appData: string, readonly adapterRoot: string) {
    this.configFile = path.join(appData, 'research-environment.json');
    this.currentRoot = path.join(appData, 'research-runtime');
  }
  get root() { return this.currentRoot; }
  async initialize() {
    try { const c = JSON.parse(await fs.readFile(this.configFile, 'utf8')); if (c.version !== 1 || !path.isAbsolute(c.root)) throw new Error('采集环境配置无效'); this.currentRoot = c.root; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      const legacy = path.join(os.homedir(), 'Library/Application Support/social-research-android');
      if (process.platform === 'darwin' && await this.exists(path.join(legacy, 'device.json'))) this.currentRoot = legacy;
    }
  }
  private async exists(file: string) { try { await fs.access(file); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; } }
  private async requiredFreeBytes() {
    const target = environmentTarget();
    const image = path.join(this.root, `sdk/system-images/android-35/google_apis/${target.image}/system.img`);
    const emulator = path.join(this.root, 'sdk/emulator', process.platform === 'win32' ? 'emulator.exe' : 'emulator');
    return await this.exists(image) && await this.exists(emulator) ? 4 * 1024 ** 3 : 12 * 1024 ** 3;
  }
  async status() {
    let supported = true; let reason = ''; try { environmentTarget(); } catch (e) { supported = false; reason = (e as Error).message; }
    const space = await fs.statfs(this.root).catch(e => { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fs.statfs(this.appData); throw e; });
    const free = Number(space.bavail) * Number(space.bsize);
    const configured = await this.exists(path.join(this.root, 'platform-runtimes.json')) || await this.exists(path.join(this.root, 'device.json'));
    const progress = { ...this.progress };
    if (progress.status === 'idle') {
      if (configured) progress.message = '已有环境已登记，可检查设备状态';
      else if (await this.exists(path.join(this.root, 'environment-owner.json'))) progress.message = '上次安装未完成，可重试采集环境';
    }
    return { root: this.root, supported, reason, platform: process.platform, arch: process.arch, freeBytes: free, configured,
      progress, termsUrl: androidTerms, minimumFreeBytes: supported ? await this.requiredFreeBytes() : 12 * 1024 ** 3,
      windowsNotice: 'Windows 需要已启用虚拟化及 Windows Hypervisor Platform；工作台不会修改系统设置。Windows 原生运行仍需实机验证。' };
  }
  private async persist() {
    await fs.mkdir(this.appData, { recursive: true }); const tmp = this.configFile + '.' + randomUUID();
    await fs.writeFile(tmp, JSON.stringify({ version: 1, root: this.root })); await fs.rename(tmp, this.configFile);
  }
  async select(root: string, useExisting = false) {
    if (this.active) throw new Error('安装正在进行，请等待完成');
    if (typeof root !== 'string' || !path.isAbsolute(root) || path.parse(root).root === root || path.resolve(root) === os.homedir()) throw new Error('请选择独立的采集环境文件夹');
    const resolved = await fs.realpath(root);
    if ((await fs.lstat(root)).isSymbolicLink()) throw new Error('采集环境根目录不能是符号链接');
    root = resolved;
    if (!useExisting && process.platform === 'darwin' && ![0x1a, 0x11].includes((await fs.statfs(root)).type))
      throw new Error('Mac 新安装环境需要 APFS 或 Mac OS 扩展格式；exFAT 外置盘不能直接保存运行组件，请选择本机或兼容磁盘。已有设备映像仍可复用');
    const entries = await fs.readdir(root);
    if (entries.length && !await this.exists(path.join(root, 'environment-owner.json')) && !useExisting) throw new Error('文件夹非空，请选择空文件夹，或使用已有采集环境');
    if (useExisting && !await this.exists(path.join(root, 'device.json')) && !await this.exists(path.join(root, 'platform-runtimes.json'))) throw new Error('这里没有可识别的采集环境');
    // 配置切换前拒绝仍在工作的旧设备，避免失去设备控制入口。
    if (this.root !== root && (await this.status()).configured) for (const platform of ['xhs', 'douyin'] as const) {
      const d = await nativeDevice('status', platform, { runtimeRoot: this.root, adapterRoot: this.adapterRoot });
      if (!['stopped', 'unavailable'].includes(d.state)) throw new Error('请先停止当前采集设备再切换目录');
    }
    this.currentRoot = root; await this.persist(); this.progress = { status: 'idle', message: useExisting ? '已连接已有环境，请检查设备状态' : '目录已保存，可安装采集环境' };
    return this.status();
  }
  async install(acceptLicenses: boolean) {
    if (acceptLicenses !== true) throw new Error('请先阅读并确认 Android SDK 许可');
    if (this.active) throw new Error('已有安装任务正在进行');
    environmentTarget();
    await fs.mkdir(this.root, { recursive: true });
    const entries = await fs.readdir(this.root);
    if (entries.length && !await this.exists(path.join(this.root, 'environment-owner.json'))) throw new Error('已有环境不会被覆盖，请选择新的空文件夹安装');
    const space = await fs.statfs(this.root);
    const required = await this.requiredFreeBytes();
    if (Number(space.bavail) * Number(space.bsize) < required) throw new Error(`本次安装至少需要 ${required / 1024 ** 3} GiB 可用空间，请选择容量充足的磁盘；已下载的组件会保留`);
    if ((await this.status()).configured) for (const platform of ['xhs', 'douyin'] as const) {
      const state = await nativeDevice('status', platform, { runtimeRoot: this.root, adapterRoot: this.adapterRoot });
      if (!['stopped', 'unavailable'].includes(state.state)) throw new Error('请先停止采集设备，再修复或重试安装环境');
    }
    await fs.writeFile(path.join(this.root, 'environment-owner.json'), JSON.stringify({ version: 1, application: 'content-workbench', acceptedAndroidTerms: androidTerms, acceptedAt: new Date().toISOString() }));
    await this.persist(); this.progress = { status: 'running', message: '准备下载采集组件' };
    this.active = this.prepare().then(() => { this.progress = { status: 'complete', message: '采集环境已准备，请启动设备并安装官方 App' }; }, e => {
      this.progress = { status: 'failed', message: this.controller.signal.aborted ? '安装已停止；保留已下载组件，下次可重试' : (e as Error).message };
    }).finally(() => { this.active = undefined; });
    return this.status();
  }
  private async download(asset: Asset) {
    const target = path.join(this.root, 'downloads', asset.name); await fs.mkdir(path.dirname(target), { recursive: true });
    if (await this.exists(target) && (await fs.stat(target)).size === asset.size && await digest(target, asset.algorithm) === asset.checksum) return target;
    this.progress = { status: 'running', message: `正在下载${asset.name}`, downloadedBytes: 0, totalBytes: asset.size };
    const response = await fetch(allowedDownload(asset.url), { signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(30 * 60_000)]) }); allowedDownload(response.url);
    if (!response.ok || !response.body) throw new Error(`下载失败：${asset.name}（HTTP ${response.status}），可重试`);
    const part = target + '.part'; let count = 0;
    const meter = new Transform({ transform: (chunk, _, done) => { count += chunk.length; this.progress.downloadedBytes = count;
      done(count > asset.size ? new Error('下载文件大小超出来源清单') : null, chunk); } });
    await pipeline(Readable.fromWeb(response.body as any), meter, createWriteStream(part), { signal: this.controller.signal });
    if (count !== asset.size || await digest(part, asset.algorithm) !== asset.checksum) throw new Error('组件校验失败，未运行下载文件；请重试');
    await fs.rename(part, target); return target;
  }
  private async component(name: string, resolve: () => Promise<Asset>): Promise<Asset> {
    const file = path.join(this.root, 'component-lock.json');
    const identity = `${process.platform}-${process.arch}`;
    let lock: { version: number; target: string; assets: Record<string, Asset> } = { version: 1, target: identity, assets: {} };
    if (await this.exists(file)) lock = JSON.parse(await fs.readFile(file, 'utf8'));
    if (lock.version !== 1 || lock.target !== identity || !lock.assets) throw new Error('组件锁定清单与电脑不匹配，请选择新的采集目录');
    const asset = lock.assets[name] ?? await resolve();
    allowedDownload(asset.url);
    if (asset.name !== name || !Number.isSafeInteger(asset.size) || asset.size <= 0 ||
        !['sha1', 'sha256'].includes(asset.algorithm) || !new RegExp(`^[a-f0-9]{${asset.algorithm === 'sha1' ? 40 : 64}}$`).test(asset.checksum)) throw new Error('组件锁定清单无效');
    lock.assets[name] = asset; await fs.writeFile(file, JSON.stringify(lock, null, 2));
    return asset;
  }
  private command(executable: string, args: string[], env: NodeJS.ProcessEnv, input = '') {
    if (this.controller.signal.aborted) return Promise.reject(new Error('安装已停止'));
    return new Promise<void>((resolve, reject) => {
      const child = spawn(executable, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); this.children.add(child);
      const log = createWriteStream(path.join(this.root, 'setup.log'), { flags: 'a' });
      log.on('error', e => { child.kill(); reject(new Error(`无法保存安装日志：${e.message}`)); });
      log.write(`\n[${new Date().toISOString()}] ${path.basename(executable)} ${JSON.stringify(args)}\n`);
      let tail = ''; const timer = setTimeout(() => { child.kill(); reject(new Error('组件准备超时，请查看磁盘、网络后重试')); }, 30 * 60_000);
      const collect = (v: Buffer) => {
        const value = v.toString(); tail = (tail + value).slice(-4000); log.write(v);
        if (args.includes('com.android.sdklib.tool.sdkmanager.SdkManagerCli')) {
          const matches = tail.match(/\b\d{1,3}%/g);
          const percent = matches?.length ? Number.parseInt(matches[matches.length - 1]!, 10) : NaN;
          if (percent >= 0 && percent <= 100) this.progress.percent = percent;
        }
      };
      child.stdout.on('data', collect); child.stderr.on('data', collect); child.stdin.on('error', () => {}); child.stdin.end(input);
      child.once('error', e => { clearTimeout(timer); log.end(); this.children.delete(child); reject(e); });
      child.once('close', code => { clearTimeout(timer); log.end(); this.children.delete(child); code === 0 ? resolve() : reject(new Error(`组件准备失败：${tail.replace(/https?:\/\/\S+/g, '[组件来源]').slice(-700)}`)); });
    });
  }
  private async prepare() {
    const target = environmentTarget();
    const pyAsset = await this.component('python.tar.gz', async () => {
    const release = await (await remote('https://api.github.com/repos/astral-sh/python-build-standalone/releases/latest')).json() as any;
    const py = release.assets?.find((a: any) => a.name.startsWith('cpython-3.12.') && a.name.includes(target.pythonTarget) && a.name.endsWith('-install_only_stripped.tar.gz'));
    if (!py || !/^sha256:[a-f0-9]{64}$/.test(py.digest)) throw new Error('Python 官方发布清单缺少目标版本或校验值，未安装');
    return { name: 'python.tar.gz', url: py.browser_download_url, size: py.size, checksum: py.digest.slice(7), algorithm: 'sha256', format: 'tar' };
    });
    const pyArchive = await this.download(pyAsset);
    await extractEnvironmentArchive(pyArchive, this.root, 'tar');
    const python = await pythonExecutable(this.root);
    const javaName = target.os === 'windows' ? 'java.zip' : 'java.tar.gz';
    const javaAsset = await this.component(javaName, async () => {
    const javaInfo = await (await remote(`https://api.adoptium.net/v3/assets/latest/21/hotspot?architecture=${target.javaArch}&image_type=jdk&os=${target.os}`)).json() as any;
    const java = javaInfo[0]?.binary?.package;
    if (!java || !/^[a-f0-9]{64}$/.test(java.checksum)) throw new Error('Java 官方发布清单不完整');
    return { name: javaName, url: java.link, size: java.size, checksum: java.checksum, algorithm: 'sha256', format: target.os === 'windows' ? 'zip' : 'tar' };
    });
    const javaArchive = await this.download(javaAsset);
    await extractEnvironmentArchive(javaArchive, path.join(this.root, 'java'), target.os === 'windows' ? 'zip' : 'tar');
    const javaDirs = await fs.readdir(path.join(this.root, 'java'));
    const javaHomes = javaDirs.filter(n => n.startsWith('jdk-'));
    if (javaHomes.length !== 1) throw new Error('Java 安装目录不明确');
    const javaHome = path.join(this.root, 'java', javaHomes[0]!, ...(target.os === 'mac' ? ['Contents', 'Home'] : []));
    const toolsAsset = await this.component('android-tools.zip', async () => {
    const xml = await (await remote('https://dl.google.com/android/repository/repository2-3.xml')).text();
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    const pkg = Array.from(doc.getElementsByTagName('remotePackage')).find(n => n.getAttribute('path') === 'cmdline-tools;latest');
    const archives: any[] = pkg ? Array.from(pkg.getElementsByTagName('archive')) : [];
    const command = archives.find(a => a.getElementsByTagName('host-os')[0]?.textContent === (target.os === 'mac' ? 'macosx' : 'windows') &&
      (!a.getElementsByTagName('host-arch')[0] || (process.arch === 'arm64' ? ['aarch64'] : ['x64', 'x86_64']).includes(a.getElementsByTagName('host-arch')[0]?.textContent)));
    const complete = command?.getElementsByTagName('complete')[0];
    const value = (name: string) => complete?.getElementsByTagName(name)[0]?.textContent?.trim() ?? '';
    if (!/^[a-f0-9]{40}$/.test(value('checksum')) || !/^[\w.-]+\.zip$/.test(value('url'))) throw new Error('Android 官方工具清单不完整');
    return { name: 'android-tools.zip', url: 'https://dl.google.com/android/repository/' + value('url'), size: Number(value('size')), checksum: value('checksum'), algorithm: 'sha1', format: 'zip' };
    });
    const tools = await this.download(toolsAsset);
    const toolsRoot = path.join(this.root, 'sdk/cmdline-tools/latest');
    // 下载包有 cmdline-tools 顶层，先展开到专属暂存目录再复制内容。
    const unpack = path.join(this.root, 'downloads/tools-unpacked'); await extractEnvironmentArchive(tools, unpack, 'zip');
    await fs.cp(path.join(unpack, 'cmdline-tools'), toolsRoot, { recursive: true });
    const sdk = path.join(this.root, 'sdk');
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'SSL_CERT_FILE'].includes(key)));
    const temporary = path.join(this.root, 'tmp');
    const env = { ...inherited, TMPDIR: temporary, TMP: temporary, TEMP: temporary, JAVA_HOME: javaHome, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk, ANDROID_USER_HOME: path.join(this.root, 'android-user'), ANDROID_AVD_HOME: path.join(this.root, 'avd'), ANDROID_EMULATOR_HOME: path.join(this.root, 'android-user'), ANDROID_ADB_SERVER_PORT: '5038', ANDROID_ADB_SERVER_HOST: '127.0.0.1', ADB_SERVER_SOCKET: 'tcp:127.0.0.1:5038', PATH: path.join(sdk, 'platform-tools') + path.delimiter + (process.env.PATH ?? '') };
    for (const folder of ['tmp', 'android-user', 'avd', 'profiles/xhs', 'profiles/douyin']) await fs.mkdir(path.join(this.root, folder), { recursive: true });
    const javaBin = path.join(javaHome, 'bin', target.os === 'windows' ? 'java.exe' : 'java');
    this.progress = { status: 'running', message: '检查安卓管理工具' };
    await this.command(javaBin, [...androidToolJavaArgs(toolsRoot, 'sdkmanager', this.root), '--sdk_root=' + sdk, '--version'], env);
    await this.command(javaBin, [...androidToolJavaArgs(toolsRoot, 'avdmanager', this.root), 'list', 'avd'], env);
    this.progress = { status: 'running', message: '准备安卓设备及系统镜像，首次下载耗时较长' };
    await this.command(javaBin, [...androidToolJavaArgs(toolsRoot, 'sdkmanager', this.root), '--sdk_root=' + sdk, 'platform-tools', 'emulator', 'build-tools;35.0.0', `system-images;android-35;google_apis;${target.image}`], env, 'y\n'.repeat(30));
    this.progress = { status: 'running', message: '安装设备读取组件' };
    await this.command(python, ['-m', 'pip', '--isolated', '--cache-dir', path.join(this.root, 'pip-cache'), 'install', '--disable-pip-version-check', '--index-url', 'https://pypi.org/simple', 'uiautomator2==3.5.0'], env);
    for (const [index, platform] of (['xhs', 'douyin'] as const).entries()) {
      this.progress = { status: 'running', message: `创建${platform === 'xhs' ? '小红书' : '抖音'}独立设备` };
      const profile = path.join(this.root, 'profiles', platform), name = `workbench-${platform}-35`, avd = path.join(this.root, 'avd', name + '.avd');
      if (!await this.exists(path.join(avd, 'config.ini'))) {
        await this.command(javaBin, [...androidToolJavaArgs(toolsRoot, 'avdmanager', this.root), 'create', 'avd', '--name', name, '--package', `system-images;android-35;google_apis;${target.image}`, '--device', 'pixel_7', '--path', avd], env, 'no\n');
        await configureNewAvd(path.join(avd, 'config.ini'));
      }
      await fs.writeFile(path.join(profile, 'runtime-env.json'), JSON.stringify(Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('ANDROID_') || ['JAVA_HOME', 'ADB_SERVER_SOCKET', 'PATH', 'TMPDIR', 'TMP', 'TEMP'].includes(key)))));
      const file = path.join(profile, 'device.json');
      const previous = await this.exists(file) ? JSON.parse(await fs.readFile(file, 'utf8')) : {};
      await fs.writeFile(file, JSON.stringify({ ...(previous.appPackage ? { appPackage: previous.appPackage } : {}), name, sdkRoot: sdk, python, emulatorPort: 5560 + index * 2, serial: `emulator-${5560 + index * 2}`, adbPort: 5038, personalAccounts: false, showWindow: true, ...(typeof previous.researchNetwork === 'boolean' ? { researchNetwork: previous.researchNetwork } : process.platform === 'darwin' ? { researchNetwork: true } : {}) }));
    }
    this.progress = { status: 'running', message: '检查虚拟化准备情况' };
    await this.command(path.join(sdk, 'emulator', target.os === 'windows' ? 'emulator.exe' : 'emulator'), ['-accel-check'], env);
    await fs.writeFile(path.join(this.root, 'platform-runtimes.json'), JSON.stringify({ version: 1, platforms: { xhs: 'profiles/xhs', douyin: 'profiles/douyin' } }));
  }
  async installApp(platform: NativePlatform, file: string) {
    if (this.active) throw new Error('请先等待环境安装完成');
    if (!path.isAbsolute(file) || !file.toLowerCase().endsWith('.apk') || !(await fs.stat(file)).isFile()) throw new Error('请选择下载好的官方 APK 文件');
    const device = await nativeDevice('status', platform, { runtimeRoot: this.root, adapterRoot: this.adapterRoot });
    if (device.state !== 'ready') throw new Error('请先启动对应平台的设备');
    const python = await pythonExecutable(this.root);
    try {
      const result = await exec(python, [path.join(this.adapterRoot, 'runtime.py'), 'install-app', '--runtime', this.root, '--platform', platform, '--apk', file], { timeout: 360_000, signal: this.controller.signal });
      return JSON.parse(result.stdout);
    } catch (e) {
      let message = 'App 安装未完成，请检查设备状态后重试';
      try { message = JSON.parse(String((e as { stdout?: string }).stdout)).error || message; } catch { /* 无结构化回执时报告安装未完成 */ }
      throw new Error(message);
    }
  }
  dispose() { this.controller.abort(); for (const child of this.children) child.kill(); }
}
