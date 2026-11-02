import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import { publicUrl } from './http.js';
import { readResearchPublic as readPublic } from './research-request.js';

export type NativePlatform = 'xhs' | 'douyin';
export interface NativeOptions { runtimeRoot: string; adapterRoot: string; signal?: AbortSignal }
const exec = promisify(execFile);

export async function pythonExecutable(root: string) {
  const candidates = process.platform === 'win32' ? ['python/python.exe', 'python/Scripts/python.exe'] : ['python/bin/python3', 'python/bin/python'];
  for (const name of candidates) { const file = path.join(root, name); try { await access(file); return file; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; } }
  throw new Error('采集运行组件尚未安装，请打开设置中的内容雷达');
}

export async function resolveAccountUrl(platform: NativePlatform, input: string) {
  const match = input.match(/https:\/\/[^\s<>"「」]+/);
  if (!match) throw new Error('请提供账号主页链接');
  let url = publicUrl(match[0].replace(/[。，！？；、）)]+$/u, ''));
  const short = platform === 'xhs' ? ['xhslink.cn', 'xhslink.com'] : ['v.douyin.com'];
  if (short.includes(url.hostname)) url = new URL((await readPublic(url.href)).url);
  const valid = platform === 'xhs'
    ? ['www.xiaohongshu.com', 'xiaohongshu.com'].includes(url.hostname) && /^\/user\/profile\/[a-fA-F0-9]{24}\/?$/.test(url.pathname)
    : ['www.douyin.com', 'www.iesdouyin.com'].includes(url.hostname) && /^\/(?:share\/)?user\/MS4wLjAB[A-Za-z0-9_-]+\/?$/.test(url.pathname);
  if (!valid) throw new Error('该链接不是所选平台的账号主页');
  if (platform === 'douyin') {
    const id = url.pathname.split('/').filter(Boolean).at(-1)!;
    const supplied = url.searchParams.getAll('sec_uid');
    if (supplied.some(value => value !== id)) throw new Error('主页链接中的账号标识不一致');
    return `https://www.iesdouyin.com/share/user/${id}?sec_uid=${id}`;
  }
  return url.origin + url.pathname.replace(/\/$/, '');
}

export async function nativeAvailable(options: NativeOptions): Promise<boolean> {
  try {
    await Promise.all([pythonExecutable(options.runtimeRoot),
      access(path.join(options.adapterRoot, 'runtime.py')), access(path.join(options.adapterRoot, 'collect_profile.py'))]);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as Error).message.includes('尚未安装')) return false;
    throw error;
  }
}

type DeviceAction = 'status' | 'start' | 'stop';
type RuntimeAction = 'status' | 'launch' | 'stop';
interface DeviceResult { state: string; error?: string; networkIsolation?: string; networkState?: string }
type DeviceRunner = (action: RuntimeAction, timeout: number, signal?: AbortSignal) => Promise<DeviceResult>;

export function nativeDeviceStatus(raw: DeviceResult): DeviceResult {
  return raw.networkIsolation === 'research-proxy-only' && raw.state === 'ready' && raw.networkState !== 'verified'
    ? { ...raw, state: 'network_pending' } : raw;
}

// launch 在同一设备租约内完成初始化与验证，失败清理由持有租约的运行进程负责。
export async function runNativeDeviceAction(action: DeviceAction, run: DeviceRunner, signal?: AbortSignal): Promise<DeviceResult> {
  try {
    signal?.throwIfAborted();
    const result = await run(action === 'start' ? 'launch' : action, action === 'start' ? 720_000 : 45_000, signal);
    signal?.throwIfAborted();
    if (action !== 'start') return nativeDeviceStatus(result);
    if (result.networkIsolation === 'research-proxy-only' &&
        (result.state !== 'ready' || result.networkState !== 'verified' || result.error))
      throw new Error(result.error || '研究网络验证未通过');
    return result;
  } catch (error) {
    if (signal?.aborted) throw new Error(action === 'start' ? '设备启动已取消' : '设备操作已取消');
    throw error;
  }
}

export async function nativeDevice(action: DeviceAction, platform: NativePlatform, options: NativeOptions) {
  if (!['status', 'start', 'stop'].includes(action) || !['xhs', 'douyin'].includes(platform)) throw new Error('设备操作无效');
  if (!await nativeAvailable(options)) return { state: 'unavailable' };
  const python = await pythonExecutable(options.runtimeRoot);
  const run: DeviceRunner = async (operation, timeout, signal) => {
    try {
      const { stdout } = await exec(python, [path.join(options.adapterRoot, 'runtime.py'), operation,
        '--runtime', options.runtimeRoot, '--platform', platform], {
        timeout, maxBuffer: 1024 * 1024, signal, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
      });
      return JSON.parse(stdout) as DeviceResult;
    } catch (error) {
      const failure = error as { stdout?: string; code?: string; killed?: boolean };
      if (signal?.aborted || failure.code === 'ABORT_ERR') throw new Error('设备操作已取消');
      if (String(failure.stdout).includes('设备正被另一个任务')) throw new Error('设备正被另一个采集任务使用，请稍后再试');
      let detail = '';
      try { detail = String(JSON.parse(String(failure.stdout)).error ?? ''); } catch { /* 子进程没有结构化回执 */ }
      if (detail) throw new Error(`设备操作失败：${detail.slice(0, 300)}`);
      if (failure.killed || failure.code === 'ETIMEDOUT') throw new Error('设备操作超时');
      throw new Error('账号读取设备操作失败，请检查外置盘与运行环境');
    }
  };
  return runNativeDeviceAction(action, run, options.signal);
}

export async function collectNativeProfile(platform: NativePlatform, input: string, output: string,
  options: NativeOptions & { limit?: number; maxPages?: number }) {
  if (!['xhs', 'douyin'].includes(platform) || ![1, 2, 3].includes(options.limit ?? 2) ||
      ![1, 2, 3].includes(options.maxPages ?? 1)) throw new Error('账号读取范围无效');
  const match = input.match(/https:\/\/[^\s<>"「」]+/);
  if (!match) throw new Error('请提供账号主页链接');
  let target = publicUrl(match[0].replace(/[。，！？；、）)]+$/u, '')).href;
  const url = new URL(target);
  if (platform === 'xhs' && ['xhslink.cn', 'xhslink.com'].includes(url.hostname)) target = (await readPublic(target)).url;
  if (platform === 'douyin') target = await resolveAccountUrl(platform, target);
  const args = [path.join(options.adapterRoot, 'collect_profile.py'), platform, target, '--output', output,
    '--runtime', options.runtimeRoot, '--limit', String(options.limit ?? 2), '--max-pages', String(options.maxPages ?? 1)];
  let report: { status: string; directory: string; runId: string; itemsRead: number; warnings: string[] };
  try {
    const { stdout } = await exec(await pythonExecutable(options.runtimeRoot), args,
      { timeout: 600_000, maxBuffer: 2 * 1024 * 1024, signal: options.signal,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    report = JSON.parse(stdout);
  } catch (error) {
    let result;
    try { result = JSON.parse(String((error as { stdout?: string }).stdout)); } catch { /* no structured receipt */ }
    if (result?.status === 'blocked' && result.directory) report = result;
    else throw new Error(options.signal?.aborted ? '采集已停止' :
      String(result?.error).includes('设备正被另一个任务') ? '设备正被另一个采集任务使用，请稍后再试' :
        '账号读取未完成，请检查设备状态和主页链接');
  }
  const directory = path.resolve(report.directory);
  if (!directory.startsWith(path.resolve(output) + path.sep)) throw new Error('采集回执目录不属于本次任务');
  const file = path.join(directory, 'observation.json');
  const record = JSON.parse(await readFile(file, 'utf8'));
  if (record.runId !== report.runId || record.source !== `native-${platform}` || !Array.isArray(record.data?.items))
    throw new Error('采集回执归属不一致');
  if (platform === 'douyin') {
    for (const item of record.data.items) {
      const links = item.shareText?.match(/https:\/\/[^\s]+/g) || [];
      if (links.length !== 1) continue;
      try {
        const inputUrl = new URL(links[0]);
        if (!['v.douyin.com', 'www.douyin.com', 'www.iesdouyin.com'].includes(inputUrl.hostname)) continue;
        const resolved = new URL((await readPublic(inputUrl.href)).url);
        const id = resolved.pathname.match(/^\/(?:share\/)?(?:note|video)\/(\d+)\/?$/)?.[1];
        if (!['www.douyin.com', 'www.iesdouyin.com'].includes(resolved.hostname) || !id) {
          item.linkStatus = 'no_work_id'; continue;
        }
        Object.assign(item, { id, url: resolved.origin + resolved.pathname, identity: 'official_copy_link', linkStatus: 'resolved' });
      } catch { item.linkStatus = 'resolution_failed'; }
    }
    record.data.uniqueIdentifiedWorks = new Set(record.data.items.map((item: { id?: string }) => item.id).filter(Boolean)).size;
    record.data.unidentifiedItems = record.data.items.filter((item: { id?: string }) => !item.id).length;
    await writeFile(file, JSON.stringify(record, null, 2));
  }
  return { report, record };
}
