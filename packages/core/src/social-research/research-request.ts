import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';
import { publicUrl, readPublic, type HttpDocument } from './http.js';

type RequestKind = 'page' | 'image' | 'video';
const pageHosts = new Set(['xiaohongshu.com', 'www.xiaohongshu.com', 'mall.xiaohongshu.com',
  'xhslink.cn', 'xhslink.com', 'v.douyin.com', 'www.douyin.com', 'www.iesdouyin.com']);

export function mediaUrl(input: string, kind: 'video' | 'image') {
  const url = publicUrl(input);
  const domains = kind === 'video' ? ['xhscdn.com', 'douyinvod.com', 'amemv.com', 'zjcdn.com'] : ['xhscdn.com', 'douyinpic.com', 'byteimg.com', 'ibyteimg.com', 'pstatp.com'];
  const officialPlay = kind === 'video' && (['www.iesdouyin.com', 'aweme.snssdk.com'].includes(url.hostname) && /^\/aweme\/v1\/play(?:wm)?\/?$/.test(url.pathname) ||
    url.hostname === 'www.douyin.com' && /^\/aweme\/v1\/play\/?$/.test(url.pathname));
  if (!officialPlay && !domains.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain)))
    throw new Error('媒体来源尚未支持，未开始下载');
  return url;
}

export function researchUrl(input: string, kind: RequestKind): URL {
  const url = kind === 'page' ? publicUrl(input) : mediaUrl(input, kind);
  if (kind !== 'page' && url.protocol === 'http:') url.protocol = 'https:';
  if (url.protocol !== 'https:' || url.port || kind === 'page' && !pageHosts.has(url.hostname))
    throw new Error('研究请求仅支持已登记官方来源的 HTTPS 标准端口');
  return url;
}

/** 复用研究手机的固定本机 CONNECT 入口；不读取环境代理或 Cookie，不回退直连。 */
export async function researchRequest(input: string, kind: RequestKind, signal?: AbortSignal): Promise<http.IncomingMessage> {
  return request(input, kind, signal);
}

interface AnonymousVisitor { url: string; value: string }
async function request(input: string, kind: RequestKind, signal?: AbortSignal, visitor?: AnonymousVisitor): Promise<http.IncomingMessage> {
  const url = researchUrl(input, kind);
  signal?.throwIfAborted();
  const timeout = kind === 'page' ? 20_000 : 90_000;
  const agent = new https.Agent({ keepAlive: false });
  let tunnel: http.ClientRequest | undefined, secure: tls.TLSSocket | undefined;
  agent.createConnection = (_options, callback) => {
    if (!callback) throw new Error('研究连接缺少完成回调');
    let completed = false;
    const done = (error: Error | null, socket?: Duplex) => {
      if (completed) return;
      completed = true;
      callback(error, socket!);
    };
    tunnel = http.request({ host: '127.0.0.1', port: 17897, method: 'CONNECT',
      path: url.hostname + ':443', agent: false, signal, headers: { Host: url.hostname + ':443' } });
    tunnel.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200 || head.length) {
        socket.destroy(); done(new Error('研究代理未建立连接，未回退直连')); return;
      }
      secure = tls.connect({ socket, servername: url.hostname, rejectUnauthorized: true, ALPNProtocols: ['http/1.1'] });
      secure.once('secureConnect', () => done(null, secure));
      secure.once('error', error => done(error));
    });
    tunnel.once('error', error => done(error));
    tunnel.end();
    return undefined;
  };
  return new Promise((resolve, reject) => {
    let received: http.IncomingMessage | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const request = https.get(url, { agent, signal, headers: {
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      'Accept-Encoding': 'identity', Accept: kind === 'page' ? 'text/html,application/json;q=0.9,*/*;q=0.5' : kind === 'video' ? 'video/mp4' : 'image/*',
      ...(kind === 'page' && visitor?.url === url.href ? { Cookie: 'ttwid=' + visitor.value } : {})
    } }, response => {
      received = response;
      if (kind !== 'page') {
        // 媒体已开始传输后按无进度时间判断，持续下载不受首包时限截断。
        clearTimeout(timer);
        response.setTimeout(timeout, () => response.destroy(new Error('媒体传输超过 90 秒无进度，已停止；未自动重试')));
        const totalLimit = kind === 'video' ? 120 : 15;
        timer = setTimeout(() => response.destroy(new Error(`媒体下载超过 ${kind === 'video' ? '2 小时' : '15 分钟'}，已停止；未自动重试`)), totalLimit * 60_000);
      }
      response.once('close', () => { clearTimeout(timer); agent.destroy(); });
      resolve(response);
    });
    timer = setTimeout(() => request.destroy(new Error('研究请求超时，未回退直连')), timeout);
    request.once('close', () => { if (!received) clearTimeout(timer); });
    request.once('error', error => {
      tunnel?.destroy(); secure?.destroy(); agent.destroy(); reject(error);
    });
  });
}

export async function readResearchPublic(input: string, remaining = 4): Promise<HttpDocument> {
  return readResearchPage(input, remaining);
}

function newAnonymousVisitor(response: http.IncomingMessage, url: URL): AnonymousVisitor | undefined {
  if (url.hostname !== 'www.iesdouyin.com' || !/^\/share\/(?:video|note|slides)\/\d{10,25}\/?$/.test(url.pathname)) return;
  for (const header of response.headers['set-cookie'] ?? []) {
    const parts = header.split(';').map(part => part.trim());
    const match = /^ttwid=([A-Za-z0-9%._~|+=/-]{1,4096})$/.exec(parts[0] ?? '');
    if (!match) continue;
    const domain = parts.find(p => /^domain=/i.test(p))?.slice(7).toLowerCase().replace(/^\./, '');
    if (domain && !['iesdouyin.com', 'www.iesdouyin.com'].includes(domain)) continue;
    const path = parts.find(p => /^path=/i.test(p))?.slice(5);
    if (path && !url.pathname.startsWith(path.endsWith('/') ? path : path + '/') && url.pathname !== path) continue;
    const age = parts.find(p => /^max-age=/i.test(p))?.slice(8);
    const expires = parts.find(p => /^expires=/i.test(p))?.slice(8);
    if (age !== undefined && (!/^\d+$/.test(age) || Number(age) <= 0) ||
      age === undefined && expires !== undefined && !(Date.parse(expires) > Date.now())) continue;
    return { url: url.href, value: match[1]! };
  }
}

async function readResearchPage(input: string, remaining: number, visitor?: AnonymousVisitor): Promise<HttpDocument> {
  if (!Number.isInteger(remaining) || remaining < 0 || remaining > 4) throw new Error('重定向范围无效');
  let url = publicUrl(input);
  if (!pageHosts.has(url.hostname)) {
    const host = url.hostname.replace(/\.$/, '');
    if (['xiaohongshu.com', 'xhslink.cn', 'xhslink.com', 'douyin.com', 'iesdouyin.com'].some(domain => host === domain || host.endsWith('.' + domain)))
      throw new Error('该平台域名尚未登记为研究来源，未回退直连');
    return readPublic(input, readResearchPublic, remaining);
  }
  for (let hop = 0; hop <= remaining; hop++) {
    const response = await request(url.href, 'page', undefined, hop === 0 ? visitor : undefined);
    if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
      response.destroy();
      if (!response.headers.location) throw new Error('重定向缺少目标地址');
      if (hop === remaining) break;
      url = researchUrl(new URL(response.headers.location, url).href, 'page'); continue;
    }
    if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) >= 300) {
      response.destroy(); throw new Error(`来源 HTTP ${response.statusCode}，本次采集失败`);
    }
    if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
      response.destroy(); throw new Error('来源忽略了非压缩响应请求');
    }
    const chunks: Buffer[] = []; let bytes = 0;
    try {
      for await (const chunk of response) {
        bytes += chunk.length;
        if (bytes > 3 * 1024 * 1024) throw new Error('响应超过 3 MiB 限制');
        chunks.push(Buffer.from(chunk));
      }
    } finally { response.destroy(); }
    const result: HttpDocument = { url: url.href, body: Buffer.concat(chunks).toString('utf8'), contentType: String(response.headers['content-type'] ?? '') };
    const offered = !visitor ? newAnonymousVisitor(response, url) : undefined;
    if (offered) {
      let used = false;
      result.withAnonymousVisitor = () => {
        if (used) throw new Error('本次匿名访客续读已使用，请重新解析分享链接');
        used = true;
        return readResearchPage(offered.url, remaining - hop, offered);
      };
    }
    return result;
  }
  throw new Error('重定向超过 4 次');
}
