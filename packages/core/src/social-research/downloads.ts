import http from 'node:http';
import https from 'node:https';
import { constants, createWriteStream } from 'node:fs';
import { copyFile, unlink, statfs } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { publicUrl, resolvePublicAddress } from './http.js';

export const maxVideoBytes = 64 * 1024 ** 2;
export interface DownloadFile { name: string; mime: string; bytes: number; sha256: string }
export interface DownloadResult {
  index: number; title: string; url: string;
  status: 'pending' | 'downloading' | 'downloaded' | 'partial' | 'duplicate' | 'failed';
  platform?: 'xhs' | 'douyin'; kind?: 'video' | 'images'; noteId?: string; files: DownloadFile[]; expectedFiles?: number; error?: string;
}
export function downloadLinks(input: string): string[] {
  const links = input.match(/https?:\/\/[^\s<>"「」]+/g) ?? [];
  if (!links.length || links.length > 10) throw new Error('每批请提供 1 至 10 条作品分享链接');
  return links.map(link => {
    const url = publicUrl(link.replace(/[。，！？；、）)]+$/u, ''));
    if (!['xiaohongshu.com', 'www.xiaohongshu.com', 'xhslink.cn', 'xhslink.com', 'v.douyin.com', 'www.douyin.com', 'www.iesdouyin.com'].includes(url.hostname))
      throw new Error('批量下载目前仅支持小红书和抖音分享链接');
    return url.href;
  });
}
export function mediaUrl(input: string, kind: 'video' | 'image') {
  const url = publicUrl(input);
  const domains = kind === 'video' ? ['xhscdn.com', 'douyinvod.com', 'amemv.com'] : ['xhscdn.com', 'douyinpic.com', 'byteimg.com', 'ibyteimg.com', 'pstatp.com'];
  const officialPlay = kind === 'video' && ['www.iesdouyin.com', 'aweme.snssdk.com'].includes(url.hostname) && /^\/aweme\/v1\/play\/?$/.test(url.pathname);
  if (!officialPlay && !domains.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain)))
    throw new Error('媒体来源尚未支持，未开始下载');
  return url;
}
export class MediaMeter extends Transform {
  bytes = 0;
  private header = Buffer.alloc(0);
  private hash = createHash('sha256');
  constructor(private kind: 'video' | 'image', private maximum = kind === 'video' ? maxVideoBytes : 20 * 1024 ** 2) { super(); }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null, data?: Buffer) => void) {
    if (this.bytes + chunk.length > this.maximum) return callback(new Error('媒体文件超过单文件大小限制'));
    this.bytes += chunk.length;
    if (this.header.length < 16) this.header = Buffer.concat([this.header, chunk.subarray(0, 16 - this.header.length)]);
    this.hash.update(chunk); callback(null, chunk);
  }
  result(expected?: number) {
    const h = this.header;
    let extension = '', mime = '';
    if (this.kind === 'video' && h.toString('ascii', 4, 8) === 'ftyp') { extension = 'mp4'; mime = 'video/mp4'; }
    if (this.kind === 'image') {
      if (h.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) { extension = 'jpg'; mime = 'image/jpeg'; }
      else if (h.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) { extension = 'png'; mime = 'image/png'; }
      else if (h.toString('ascii', 0, 4) === 'RIFF' && h.toString('ascii', 8, 12) === 'WEBP') { extension = 'webp'; mime = 'image/webp'; }
      else if (h.toString('ascii', 4, 8) === 'ftyp' && ['avif', 'avis'].includes(h.toString('ascii', 8, 12))) { extension = 'avif'; mime = 'image/avif'; }
    }
    if (this.bytes < 12 || !extension) throw new Error('下载内容与预期媒体类型不一致');
    if (expected !== undefined && this.bytes !== expected) throw new Error('媒体未完整下载，文件大小与响应声明不一致');
    return { bytes: this.bytes, sha256: this.hash.digest('hex'), extension, mime };
  }
}
/** 公共媒体流：逐跳核对官方域名及 DNS，固定连接 IP，不携带 Cookie，不自动重试。 */
export async function downloadMedia(input: string, destination: string, kind: 'video' | 'image', signal?: AbortSignal) {
  const maximum = kind === 'video' ? maxVideoBytes : 20 * 1024 ** 2;
  const space = await statfs(path.dirname(destination));
  const required = maximum * 2 + 128 * 1024 ** 2;
  if (Number(space.bavail) * Number(space.bsize) < required)
    throw new Error(`项目磁盘空间不足，请至少保留 ${required / 1024 ** 2} MiB 可用空间`);
  let url = mediaUrl(input, kind);
  for (let hop = 0; hop <= 3; hop++) {
    signal?.throwIfAborted();
    const address = await resolvePublicAddress(url);
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const request = (url.protocol === 'https:' ? https : http).get(url, { agent: false, signal,
        lookup: (_host, options, callback) => options.all ? callback(null, [address]) : callback(null, address.address, address.family),
        headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Encoding': 'identity', Accept: kind === 'video' ? 'video/mp4' : 'image/*' }
      }, resolve);
      const timer = setTimeout(() => request.destroy(new Error('媒体下载超时，未自动重试')), 90_000);
      request.on('close', () => clearTimeout(timer)); request.on('error', reject);
    });
    const status = response.statusCode ?? 0;
    if ([301, 302, 303, 307, 308].includes(status)) {
      response.destroy();
      if (!response.headers.location) throw new Error('视频重定向缺少目标');
      url = mediaUrl(new URL(response.headers.location, url).href, kind); continue;
    }
    if (status !== 200 || !String(response.headers['content-type'] ?? '').startsWith(kind === 'video' ? 'video/' : 'image/') ||
        response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
      response.destroy(); throw new Error(`来源未返回可下载媒体（HTTP ${status}），请重新分享原始链接`);
    }
    const size = response.headers['content-length'];
    const expected = size !== undefined ? Number(size) : undefined;
    if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 12 || expected > maximum)) {
      response.destroy(); throw new Error('媒体大小无效或超过单文件限制');
    }
    const meter = new MediaMeter(kind);
    await pipeline(response, meter, createWriteStream(destination + '.part', { flags: 'wx', mode: 0o600 }), { signal });
    const result = meter.result(expected);
    const final = destination + '.' + result.extension;
    // 仅清理本次独占创建的临时文件；正式文件以排他复制创建，保留任何同名已有文件。
    await copyFile(destination + '.part', final, constants.COPYFILE_EXCL);
    await unlink(destination + '.part');
    return { name: path.basename(final), mime: result.mime, bytes: result.bytes, sha256: result.sha256 };
  }
  throw new Error('视频重定向过多，未自动重试');
}
