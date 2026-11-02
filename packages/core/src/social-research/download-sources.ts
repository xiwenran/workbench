import { createHash, randomUUID } from 'node:crypto';
import { parseHTML } from 'linkedom';
import { publicUrl, type HttpDocument } from './http.js';
import { readResearchPublic } from './research-request.js';
import { collect, type Observation } from './research.js';

class DouyinMediaUnavailable extends Error {}

export function parseDouyinMedia(html: string, target: string): Observation {
  const url = publicUrl(target);
  const id = url.pathname.match(/^\/(?:share\/)?(?:video|note|slides)\/(\d{10,25})\/?$/)?.[1];
  if (!['www.iesdouyin.com', 'www.douyin.com'].includes(url.hostname) || !id) throw new Error('请提供抖音作品分享链接');
  const { document } = parseHTML(html);
  const script = Array.from(document.querySelectorAll('script')).map(s => s.textContent ?? '').find(s => /^\s*window\._ROUTER_DATA\s*=/.test(s));
  if (!script) throw new Error('抖音公开页面未返回作品数据，不能将页面摘要当作可下载内容');
  let state: any;
  try { state = JSON.parse(script.replace(/^\s*window\._ROUTER_DATA\s*=\s*/, '').trim().replace(/;$/, '')); }
  catch { throw new Error('抖音分享页数据格式变化，未执行页面脚本'); }
  const responses = ['video_(id)/page', 'note_(id)/page'].map(key => state?.loaderData?.[key]?.videoInfoRes).filter(Boolean);
  if (responses.some(response => response.status_code !== undefined && response.status_code !== 0)) throw new Error('抖音作品接口未返回成功状态');
  const entries = responses.flatMap(response => response.item_list ?? []);
  if (!entries.length) throw new DouyinMediaUnavailable('抖音暂未返回可下载的原始媒体，此项未完成');
  if (entries.length !== 1 || entries[0]?.aweme_id !== id) throw new Error('抖音返回的作品与请求不一致，已停止下载');
  const item = entries[0], images = item.images;
  const isImages = item.aweme_type === 68 || Array.isArray(images) && images.length > 0;
  const urls = (rows: any) => Array.isArray(rows) ? rows.filter((u): u is string => typeof u === 'string') : [];
  const imageUrls = isImages && Array.isArray(images) ? images.map(row => urls(row?.url_list)[0]).filter(Boolean) : [];
  if (isImages && (!Array.isArray(images) || images.length !== imageUrls.length || !images.length)) throw new Error('抖音图文的原图列表不完整，未使用封面代替');
  const play = urls(item.video?.play_addr?.url_list)[0];
  if (!isImages && !play) throw new Error('抖音分享页没有可用的视频地址');
  return { version: 1, runId: randomUUID(), observedAt: new Date().toISOString(), kind: 'note', status: 'partial',
    source: 'douyin-original-share', target: url.origin + url.pathname,
    data: { id, title: typeof item.desc === 'string' ? item.desc.slice(0, 120) : '抖音作品', text: typeof item.desc === 'string' ? item.desc : '',
      mediaType: isImages ? 'normal' : 'video', images: imageUrls, author: { name: item.author?.nickname ?? null },
      video: isImages ? null : { streams: [{ url: play, codec: 'unknown' }] } },
    warnings: ['只保存分享页公开返回的媒体，未读取完整评论或执行转写。'],
    evidence: [{ url: url.origin + url.pathname, body: html, sha256: createHash('sha256').update(html).digest('hex') }] };
}
export async function collectDownload(input: string, read: (url: string) => Promise<HttpDocument> = readResearchPublic) {
  const url = publicUrl((input.match(/https?:\/\/[^\s<>"「」]+/)?.[0] ?? input).replace(/[。，！？；、）)]+$/u, ''));
  if (!['v.douyin.com', 'www.douyin.com', 'www.iesdouyin.com'].includes(url.hostname)) return collect(input, read);
  let doc = await read(url.href);
  const final = publicUrl(doc.url);
  if (!['www.douyin.com', 'www.iesdouyin.com'].includes(final.hostname)) throw new Error('抖音分享链接未跳转到官方作品页面');
  const match = final.pathname.match(/^\/(?:share\/)?(?:video|note|slides)\/(\d{10,25})\/?$/);
  if (!match) throw new Error('请提供抖音视频或图文作品链接，账号主页不属于批量下载');
  const expectedId = url.pathname.match(/^\/(?:share\/)?(?:video|note|slides)\/(\d{10,25})\/?$/)?.[1] ?? match[1];
  if (match[1] !== expectedId) throw new Error('抖音跳转后的作品与请求不一致，已停止下载');
  const parseExpected = (page: HttpDocument) => {
    const result = parseDouyinMedia(page.body, page.url);
    if (result.data.id !== expectedId) throw new Error('抖音续读后的作品与请求不一致，已停止下载');
    return result;
  };
  if (final.hostname !== 'www.iesdouyin.com' || !final.pathname.startsWith('/share/'))
    doc = await read(`https://www.iesdouyin.com/share/${final.pathname.includes('/note/') ? 'note' : 'video'}/${match[1]}/`);
  try { return parseExpected(doc); }
  catch (error) {
    if (!(error instanceof DouyinMediaUnavailable) || !doc.withAnonymousVisitor) throw error;
    const guest = await doc.withAnonymousVisitor();
    const result = parseExpected(guest);
    result.data.accessMode = 'new_anonymous_visitor';
    result.warnings.push('本次使用平台新下发的匿名访客标识，仅在内存中续读一次；未读取个人登录态或浏览器 Cookie。');
    return result;
  }
}
