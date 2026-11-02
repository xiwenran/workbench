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
  async open(profileId: string) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(profileId)) throw new Error('浏览器环境编号无效');
    let ports = await this.ports();
    if (Object.hasOwn(ports, profileId)) return this.connection(ports[profileId]);
    const alive = await this.call('/browser/pids/alive',{ids:[profileId]});
    if (!alive || typeof alive !== 'object' || Array.isArray(alive)) throw new Error('比特存活窗口进程结构未知，未启动');
    if (Object.hasOwn(alive,profileId)) {
      if (!Number.isSafeInteger(alive[profileId]) || alive[profileId]<1) throw new Error('比特存活窗口进程无效，未启动');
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
    return localEndpoint(data.ws, 'ws:').toString();
  }
}
