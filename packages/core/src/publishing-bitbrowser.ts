import fs from 'node:fs/promises';
import path from 'node:path';
import {homedir} from 'node:os';
import {execFile} from 'node:child_process';

const profilePattern = /^[A-Za-z0-9_-]{1,128}$/;
const inspectProcess = (file: string, args: string[]) => new Promise<string>((resolve, reject) => {
  execFile(file, args, {encoding: 'utf8', timeout: 10_000, maxBuffer: 2 * 1024 * 1024}, (error, stdout) => error ? reject(error) : resolve(stdout));
});
/** API 漏报时只读复用同一 Mac 窗口；已发现原进程但连接异常时停止。 */
export async function findExistingMacBitBrowserWindow(profileId: string, runtime: {platform?: NodeJS.Platform; home?: string; exec?: typeof inspectProcess} = {}) {
  if (!profilePattern.test(profileId)) throw new Error('浏览器环境编号无效');
  if ((runtime.platform ?? process.platform) !== 'darwin') return undefined;
  const home = runtime.home ?? homedir(), exec = runtime.exec ?? inspectProcess;
  const base = path.join(home, 'Library/Application Support/BitBrowser');
  const root = path.join(base, 'BrowserCache', profileId);
  try {
    const rows = (await exec('/bin/ps', ['-axo', 'pid=,comm='])).trim().split('\n').filter(Boolean);
    const matches: {pid: string; args: string}[] = [];
    for (const row of rows) {
      const match = row.trim().match(/^(\d+)\s+(.+)$/);
      if (!match) throw new Error();
      if (!match[2]!.endsWith('/BitBrowser')) continue;
      const args = (await exec('/bin/ps', ['-p', match[1]!, '-o', 'args='])).trim();
      const directory = args.match(/(?:^| )--user-data-dir=(.*?)(?= --[A-Za-z-]|$)/)?.[1]?.replace(/^"(.*)"$/, '$1');
      if (directory !== root) {
        if (directory && path.basename(directory) === profileId) throw new Error();
        continue;
      }
      if (!match[2]!.startsWith(path.join(base, 'Chrome-bin') + path.sep) || !match[2]!.endsWith('/BitBrowser.app/Contents/MacOS/BitBrowser')) throw new Error();
      matches.push({pid: match[1]!, args});
    }
    if (!matches.length) return undefined;
    if (matches.length !== 1 || await fs.realpath(root) !== root) throw new Error();
    const file = path.join(root, 'DevToolsActivePort');
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 1024) throw new Error();
    const raw = await fs.readFile(file, 'utf8');
    const lines = raw.trim().split('\n');
    if (lines.length !== 2 || !/^\d{1,5}$/.test(lines[0]!) || Number(lines[0]) < 1 || Number(lines[0]) > 65535 || !/^\/devtools\/browser\/[A-Za-z0-9-]+$/.test(lines[1]!)) throw new Error();
    const current = matches[0]!;
    const listener = await exec('/usr/sbin/lsof', ['-nP', '-a', '-p', current.pid, '-iTCP:' + lines[0], '-sTCP:LISTEN', '-F', 'pn']);
    const fields = listener.trim().split('\n');
    if (fields.filter(value => value.startsWith('p')).join() !== 'p' + current.pid || !fields.some(value => value === 'n127.0.0.1:' + lines[0] || value === 'n[::1]:' + lines[0])) throw new Error();
    if ((await exec('/bin/ps', ['-p', current.pid, '-o', 'args='])).trim() !== current.args || await fs.realpath(file) !== file || await fs.readFile(file, 'utf8') !== raw) throw new Error();
    return {port: lines[0]!, targetPath: lines[1]!};
  } catch { throw new Error('比特原窗口进程或调试连接未能核对，请检查原窗口；未重新启动'); }
}

export interface BitBrowserOptions { address?: string; apiKey?: string; fetch?: typeof fetch }
export function localEndpoint(input: string, protocol: 'http:' | 'ws:') {
  let url: URL;
  try { url = new URL(input); } catch { throw new Error('浏览器接口须为本机地址'); }
  if (url.protocol !== protocol || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || !url.port || url.username || url.password || url.search || url.hash || (protocol === 'http:' && url.pathname !== '/')) throw new Error('浏览器接口仅接受带端口的本机地址');
  return url;
}
export class BitBrowserClient {
  private address: URL;
  private request: typeof fetch;
  private started = new Map<string, { address: string; release?: Promise<void> }>();
  constructor(private options: BitBrowserOptions = {}) {
    this.address = localEndpoint(options.address || 'http://127.0.0.1:54345', 'http:');
    this.request = options.fetch || fetch;
  }
  private async call(endpoint: string, body: object = {}, timeoutMs = 30_000) {
    let response: Response;
    try { response = await this.request(new URL(endpoint, this.address), {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(this.options.apiKey ? { 'x-api-key': this.options.apiKey } : {}) },
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    }); } catch { throw new Error('比特接口连接失败或超时，请核对应用和本地接口设置'); }
    if (!response.ok) throw new Error(`比特接口未成功响应（HTTP ${response.status}），请检查本地接口授权`);
    let data;
    try { data = await response.json(); } catch { throw new Error('比特接口未返回有效 JSON'); }
    if (data?.success !== true) {
      if (endpoint === '/browser/open' && (data?.msg === '打开窗口失败，请尝试降低接口请求频率重试' || data?.message === '打开窗口失败，请尝试降低接口请求频率重试')) throw new Error('比特拒绝启动窗口并提示降低请求频率，请手动打开指定窗口后复用连接，不重复启动');
      throw new Error('比特接口拒绝请求，请在比特应用内检查具体原因');
    }
    return data.data;
  }
  async health() { await this.call('/health'); return { reachable: true }; }
  async profiles() {
    const profiles: { id: string; name: string; seq: number }[] = [];
    const ids = new Set<string>();
    for (let page = 0; page < 100; page++) {
      const result = await this.call('/browser/list', { page, pageSize: 100 });
      if (!Array.isArray(result?.list) || !Number.isSafeInteger(result.totalNum) || result.totalNum < 0) throw new Error('比特窗口列表结构未知');
      for (const row of result.list) {
        if (typeof row.id !== 'string' || !row.id || ids.has(row.id) || typeof row.name !== 'string' || !Number.isSafeInteger(row.seq)) throw new Error('比特窗口列表重复或字段缺失');
        ids.add(row.id); profiles.push({ id: row.id, name: row.name, seq: row.seq });
      }
      if (profiles.length === result.totalNum) return profiles;
      if (!result.list.length || profiles.length > result.totalNum) throw new Error('比特窗口分页与总数不符');
    }
    throw new Error('比特窗口列表超过读取上限，未取得完整列表');
  }
  private async ports() {
    const ports = await this.call('/browser/ports');
    if (!ports || typeof ports !== 'object' || Array.isArray(ports)) throw new Error('比特已打开窗口端口结构未知');
    return ports;
  }
  private async connection(value: unknown) {
      const port = String(value);
      if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('比特返回的窗口端口无效');
      let response: Response, data;
      try {
        response = await this.request(`http://127.0.0.1:${port}/json/version`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000) });
        if (!response.ok) throw new Error();
        data = await response.json();
      } catch { throw new Error('指定比特窗口的调试连接未就绪，请检查窗口状态'); }
      const address = localEndpoint(data?.webSocketDebuggerUrl, 'ws:');
      if (Number(address.port) !== Number(port)) throw new Error('比特窗口与调试端口不一致，已停止');
      return address.toString();
  }
  protected existingWindow(profileId: string) { return findExistingMacBitBrowserWindow(profileId); }
  private async reuseOriginalWindow(profileId: string) {
    const original = await this.existingWindow(profileId);
    if (!original) return undefined;
    const address = await this.connection(original.port);
    if (new URL(address).pathname !== original.targetPath) throw new Error('比特原窗口调试地址不一致，未重新启动');
    return address;
  }
  async open(profileId: string) {
    if (!profilePattern.test(profileId)) throw new Error('浏览器环境编号无效');
    let ports = await this.ports();
    if (Object.hasOwn(ports, profileId)) return this.connection(ports[profileId]);
    const alive = await this.call('/browser/pids/alive',{ids:[profileId]});
    if (!alive || typeof alive !== 'object' || Array.isArray(alive)) throw new Error('比特存活窗口进程结构未知，未启动');
    if (Object.hasOwn(alive,profileId) && (!Number.isSafeInteger(alive[profileId]) || alive[profileId]<1)) throw new Error('比特存活窗口进程无效，未启动');
    const original = await this.reuseOriginalWindow(profileId);
    if (original) return original;
    if (Object.hasOwn(alive,profileId)) {
      for (let i=0;i<4;i++) {
        ports=await this.ports();
        if (Object.hasOwn(ports,profileId)) return this.connection(ports[profileId]);
        if(i<3)await new Promise(resolve=>setTimeout(resolve,250));
      }
      throw new Error('指定比特窗口进程已运行但连接端口未就绪，请检查原窗口，不重复启动');
    }
    let data;
    try { data = await this.call('/browser/open', { id: profileId }, 120_000); }
    catch(error) {
      // 启动响应失败也可能是其他调用已启动同一窗口，只补查端口，不重发启动。
      ports=await this.ports();
      if(Object.hasOwn(ports,profileId))return this.connection(ports[profileId]);
      throw error;
    }
    if (typeof data?.ws !== 'string') throw new Error('比特未返回浏览器连接地址');
    const address = localEndpoint(data.ws, 'ws:').toString();
    this.started.set(profileId, { address });
    return address;
  }
  /** 只释放本实例明确启动、且调试身份仍一致的环境；复用窗口不归本实例关闭。 */
  async release(profileId: string) {
    if (!profilePattern.test(profileId)) throw new Error('浏览器环境编号无效');
    const started = this.started.get(profileId);
    if (!started) return;
    // 缓存整个关闭尝试，超时或响应未知时重复 release 也不重发关闭。
    started.release ??= this.releaseStarted(profileId, started.address);
    return started.release;
  }
  private async releaseStarted(profileId: string, address: string) {
    const ports = await this.ports();
    if (!Object.hasOwn(ports, profileId)) {
      const alive = await this.call('/browser/pids/alive', { ids: [profileId] });
      if (alive && typeof alive === 'object' && !Array.isArray(alive) && !Object.hasOwn(alive, profileId) && !await this.existingWindow(profileId)) return;
      throw new Error('本次启动的比特环境归属无法确认，未关闭环境');
    }
    if (await this.connection(ports[profileId]) !== address) throw new Error('本次启动的比特环境归属无法确认，未关闭环境');
    // 官方 Local API：POST /browser/close，按唯一环境 id 关闭。
    // https://doc.bitbrowser.net/zh/api-jie-kou-wen-dang/liu-lan-qi-jie-kou
    try { await this.call('/browser/close', { id: profileId }); }
    catch { throw new Error('比特环境关闭结果未知，未重复关闭，请检查窗口状态'); }
    for (let attempt = 0; attempt < 21; attempt++) {
      const alive = await this.call('/browser/pids/alive', { ids: [profileId] });
      if (!alive || typeof alive !== 'object' || Array.isArray(alive)) throw new Error('比特环境关闭后进程状态未知，请检查窗口状态');
      if (!Object.hasOwn(alive, profileId) && !Object.hasOwn(await this.ports(), profileId) && !await this.existingWindow(profileId)) return;
      if (attempt < 20) await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error('比特环境尚未确认关闭，未重复关闭，请检查窗口状态');
  }
}
