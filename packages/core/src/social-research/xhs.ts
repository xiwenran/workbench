import { parseHTML } from 'linkedom';

const sectionKeys = ['descriptionH5', 'priceH5', 'sellerH5', 'carouselH5', 'graphicDetailsV4', 'selectedH5'] as const;
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const string = (v: unknown): string | null => typeof v === 'string' && v.length > 0 ? v : null;
const number = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
function imageUrls(section: any): string[] {
  if (!Array.isArray(section?.images)) return [];
  return section.images.flatMap((image: any) => {
    if (typeof image?.url !== 'string') return [];
    try {
      const url = new URL(image.url.startsWith('//') ? `https:${image.url}` : image.url);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? [url.href] : [];
    } catch { return []; }
  });
}

export function parseXhsProduct(raw: unknown, requestedId: string) {
  if (!object(raw) || raw.success === false || (raw.error_code !== undefined && raw.error_code !== 0) || !object(raw.data))
    throw new Error('商品接口未返回成功的商品数据');
  const data = raw.data;
  const containers = [data, ...(Array.isArray(data.template_data) ? data.template_data.filter(object) : [])];
  const sections: Record<string, any> = {};
  for (const key of sectionKeys) {
    const matches = containers.filter(c => object(c[key]));
    if (matches.length > 1 && matches.some(c => JSON.stringify(c[key]) !== JSON.stringify(matches[0]![key])))
      throw new Error('商品接口包含冲突字段，需核对页面版本');
    if (matches.length) sections[key] = matches[0]![key];
  }
  if (!Object.keys(sections).length) throw new Error('商品接口未返回已识别字段，不能视为采集成功');
  const description = sections.descriptionH5;
  const skuId = string(description?.skuId);
  if (skuId && skuId !== requestedId) throw new Error('返回商品标识与请求不一致');
  if (!skuId || !string(description?.name)) return { sections, product: null };
  const price = sections.priceH5;
  const seller = sections.sellerH5;
  return {
    sections,
    product: {
      skuId, title: description.name, selectedSpecification: string(sections.selectedH5?.text),
      prices: {
        highlighted: { value: number(price?.highlightPrice), label: '页面突出展示价格', sourceField: 'priceH5.highlightPrice' },
        deal: { value: number(price?.dealPrice?.price), label: string(price?.dealPrice?.priceText), sourceField: 'priceH5.dealPrice' }
      },
      // 「已售」只标为平台展示口径，尚无证据证明它是当前 SKU 或全 SPU 的精确累计订单。
      sales: { raw: string(price?.itemAnalysisDataText), scope: 'platform_displayed', sourceField: 'priceH5.itemAnalysisDataText' },
      rolling30DaySales: null,
      seller: { id: string(seller?.id), name: string(seller?.name), followersRaw: string(seller?.fansAmount),
        salesRaw: string(seller?.salesVolume), scoreRaw: string(seller?.sellerScore) },
      stockStatusRaw: sections.carouselH5?.stockStatus ?? null,
      carouselImages: imageUrls(sections.carouselH5), detailImages: imageUrls(sections.graphicDetailsV4)
    }
  };
}

export function parseXhsProfile(html: string, url: string) {
  const target = new URL(url);
  if (!['www.xiaohongshu.com', 'xiaohongshu.com'].includes(target.hostname)) return null;
  const userId = target.pathname.match(/^\/user\/profile\/([a-zA-Z0-9_-]+)\/?$/)?.[1];
  if (!userId) return null;
  const state = initialState(html);
  const profile = state?.profile, info = profile?.userInfo;
  if (!object(info) || !string(info.nickname)) throw new Error('小红书主页未返回账号资料');
  if (!Array.isArray(profile.noteData)) throw new Error('小红书主页未返回笔记列表结构');
  const notes = profile.noteData.map((note: any) => {
    if (!object(note) || !string(note.id) || !/^[a-zA-Z0-9_-]+$/.test(note.id)) throw new Error('主页笔记缺少有效标识');
    // H5 源码在 noteId 缺失时会生成无横线 UUID；这种列表条目编号不能用于链接或增量去重。
    const verifiedShape = /^[0-9a-f]{24}$/i.test(note.id);
    return { id: verifiedShape ? note.id : null, sourceEntryId: note.id,
      identityStatus: verifiedShape ? 'source_note_id_candidate' : 'unverified_list_entry',
      title: string(note.title), type: string(note.type), sticky: note.sticky ?? null,
      likesRaw: note.likes ?? null, commentsRaw: note.comments ?? null, collectsRaw: note.collects ?? null,
      publishedAt: null, url: null, linkStatus: 'original_share_link_required' };
  });
  return {
    userId, nickname: info.nickname, description: string(info.desc),
    followersRaw: string(info.fans), followsRaw: string(info.follows), likesAndCollectsRaw: string(info.likeAndCollect),
    notes, coverage: 'public_page_sample', hasMore: null
  };
}

function initialState(html: string): any {
  const { document } = parseHTML(html);
  const script = Array.from(document.querySelectorAll('script')).map(node => node.textContent || '')
    .find(text => /^\s*window\.__INITIAL_STATE__\s*=/.test(text));
  if (!script) throw new Error('小红书主页没有公开状态数据');
  // 仅把 JSON 值位置的 undefined 变成 null，字符串保持原样。JSON.parse 拒绝函数或其他脚本。
  const serialized = script.replace(/^\s*window\.__INITIAL_STATE__\s*=/, '').trim().replace(/;$/, '');
  const json = serialized.replace(/"(?:\\.|[^"\\])*"|\bundefined\b/g, token => token === 'undefined' ? 'null' : token);
  let state: any;
  try { state = JSON.parse(json); } catch { throw new Error('小红书主页状态格式变化，未执行页面脚本'); }
  return state;
}

function timestamp(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
export function parseXhsNote(html: string, url: string) {
  const target = new URL(url);
  if (!['www.xiaohongshu.com', 'xiaohongshu.com'].includes(target.hostname)) return null;
  const id = target.pathname.match(/^\/(?:discovery\/item|explore)\/([a-zA-Z0-9_-]+)\/?$/)?.[1];
  if (!id) return null;
  const state = initialState(html);
  const data = state?.noteData?.data, note = data?.noteData, commentData = data?.commentData;
  if (!object(note) || note.noteId !== id || typeof note.desc !== 'string') throw new Error('笔记正文缺失或笔记标识不一致');
  const comment = (row: any, allowReplies: boolean): any => {
    if (!object(row) || !string(row.id) || typeof row.content !== 'string') throw new Error('评论结构变化，不能跳过无效条目');
    if (row.noteId && row.noteId !== id) throw new Error('评论与笔记不属于同一对象');
    return { id: row.id, text: row.content, author: string(row.user?.nickname), authorId: string(row.user?.userId),
      publishedAt: timestamp(row.time), likesRaw: row.likeCount ?? null,
      repliesCount: number(row.subCommentCount),
      replies: allowReplies && Array.isArray(row.subComments) ? row.subComments.map((r: any) => comment(r, false)) : null };
  };
  const streams = object(note.video?.media?.stream) ? note.video.media.stream : {};
  const videoStreams = Object.values(streams).flatMap(rows => Array.isArray(rows) ? rows : [])
    .filter(object).flatMap(row => {
      const urls = imageUrls({ images: [{ url: row.masterUrl }] });
      return urls.map(url => ({ url, codec: string(row.videoCodec), width: number(row.width),
        height: number(row.height), durationMs: number(row.duration), sizeBytes: number(row.size) }));
    });
  return { id, title: string(note.title), text: note.desc, publishedAt: timestamp(note.time),
    author: { id: string(note.user?.userId), name: string(note.user?.nickName) },
    mediaType: string(note.type),
    video: note.type === 'video' ? { durationSeconds: number(note.video?.capa?.duration),
      streams: videoStreams, downloadStatus: 'not_downloaded' } : null,
    updatedAt: timestamp(note.lastUpdateTime), images: imageUrls({ images: note.imageList }),
    likesRaw: note.interactInfo?.likedCount ?? null, collectsRaw: note.interactInfo?.collectedCount ?? null,
    commentsCountRaw: note.interactInfo?.commentCount ?? null,
    comments: Array.isArray(commentData?.comments) ? commentData.comments.map((r: any) => comment(r, true)) : null,
    commentsHasMore: typeof commentData?.hasMore === 'boolean' ? commentData.hasMore : null,
    commentsCursor: typeof commentData?.cursor === 'string' ? commentData.cursor : null,
    commentsTotal: number(commentData?.commentCount),
    coverage: 'original_share_page', contentScope: 'published_caption_and_media_urls' };
}
