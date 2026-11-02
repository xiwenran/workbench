import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4]
] as const) blocked.addSubnet(address, prefix, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
blocked.addSubnet('2001::', 23, 'ipv6');
blocked.addSubnet('2001:db8::', 32, 'ipv6');
blocked.addSubnet('2002::', 16, 'ipv6');
blocked.addSubnet('3fff::', 20, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  return family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

export function publicUrl(input: string): URL {
  const url = new URL(input);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
    (url.port && !['80', '443'].includes(url.port)) ||
    host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
    (isIP(host) && !isPublicAddress(host))) throw new Error('仅允许不含认证信息的公网 HTTP/HTTPS 地址');
  url.hash = '';
  return url;
}

export interface HttpDocument {
  url: string; body: string; contentType: string;
  /** 仅由本次官方响应提供的一次匿名访客续读；不暴露标识值。 */
  withAnonymousVisitor?: () => Promise<HttpDocument>;
}

export async function resolvePublicAddress(url: URL) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await Promise.race([
    lookup(host, { all: true }),
    new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error('域名解析超时')), 10_000); timer.unref(); })
  ]);
  if (!addresses.length || addresses.some(a => !isPublicAddress(a.address))) throw new Error('目标域名包含非公网地址');
  return addresses[0]!;
}

/** DNS 解析结果校验后固定到连接，重定向逐跳重新检查；无 Cookie、无自动重试。 */
export async function readPublic(input: string,
  followRedirect?: (input: string, remaining: number) => Promise<HttpDocument>, remaining = 4): Promise<HttpDocument> {
  if (!Number.isInteger(remaining) || remaining < 0 || remaining > 4) throw new Error('重定向范围无效');
  let url = publicUrl(input);
  for (let hop = 0; hop <= remaining; hop++) {
    const address = await resolvePublicAddress(url);
    const response = await new Promise<{ status: number; location?: string; body: string; contentType: string }>((resolve, reject) => {
      const request = (url.protocol === 'https:' ? https : http).get(url, {
        agent: false,
        // 连接固定到已验证 IP；TLS 仍验证原始域名。
        lookup: (_hostname, options, callback) => options.all
          ? callback(null, [address])
          : callback(null, address.address, address.family),
        headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148', 'Accept-Encoding': 'identity', Accept: 'text/html,application/json;q=0.9,*/*;q=0.5' }
      }, res => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('error', reject);
        res.on('data', chunk => {
          size += chunk.length;
          if (size > 3 * 1024 * 1024) { request.destroy(new Error('响应超过 3 MiB 限制')); return; }
          chunks.push(Buffer.from(chunk));
        });
        res.on('end', () => {
          if (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') { reject(new Error('来源忽略了非压缩响应请求')); return; }
          resolve({ status: res.statusCode ?? 0, location: res.headers.location, body: Buffer.concat(chunks).toString('utf8'), contentType: String(res.headers['content-type'] ?? '') });
        });
      });
      const deadline = setTimeout(() => request.destroy(new Error('请求超时')), 20_000);
      request.on('close', () => clearTimeout(deadline));
      request.on('error', reject);
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (!response.location) throw new Error('重定向缺少目标地址');
      url = publicUrl(new URL(response.location, url).href);
      if (hop === remaining) break;
      if (followRedirect) return followRedirect(url.href, remaining - hop - 1);
      continue;
    }
    if (response.status < 200 || response.status >= 300) throw new Error(`来源 HTTP ${response.status}，本次采集失败`);
    return { url: url.href, body: response.body, contentType: response.contentType };
  }
  throw new Error('重定向超过 4 次');
}
