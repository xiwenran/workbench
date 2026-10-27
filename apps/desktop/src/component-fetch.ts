type Network = Pick<typeof import('electron').net, 'request' | 'fetch'>;

/** Electron fetch 的 manual 模式会取消重定向；HEAD 交还跳转信息，GET 仍使用 Chromium 下载。 */
export function createComponentFetch(network: Network): typeof globalThis.fetch {
  return async (input, init) => {
    if (!(typeof input === 'string' || input instanceof URL) || init?.body || init?.method && init.method !== 'GET') throw new Error('组件下载请求无效');
    const url = new URL(String(input));
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('组件下载来源无效');
    const signal = init?.signal;
    const result = await new Promise<{ status: number; location?: string }>((resolve, reject) => {
      if (signal?.aborted) { reject(new Error('组件下载已中止')); return; }
      const request = network.request({ url: url.href, method: 'HEAD', redirect: 'manual', credentials: 'omit', useSessionCookies: false, referrerPolicy: 'no-referrer' });
      let settled = false;
      const cleanup = () => signal?.removeEventListener('abort', abort);
      const complete = (value: { status: number; location?: string }) => {
        if (settled) return; settled = true; cleanup(); resolve(value); request.abort();
      };
      const fail = (error: Error) => { if (!settled) { settled = true; cleanup(); reject(error); } };
      const abort = () => { fail(new Error('组件下载已中止')); request.abort(); };
      request.on('redirect', (status, _method, location) => complete({ status, location }));
      request.on('response', response => complete({ status: response.statusCode }));
      request.on('error', fail);
      request.on('login', (_auth, callback) => callback());
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort(); else request.end();
    });
    if (result.location) return new Response(null, { status: result.status, headers: { location: result.location } });
    if (result.status < 200 || result.status >= 300) return new Response(null, { status: result.status });
    // HEAD 与 GET 之间如发生另一跳转，明确拒绝，仍由管理器控制下一跳与完整性校验。
    return network.fetch(url.href, { ...init, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', headers: undefined });
  };
}
