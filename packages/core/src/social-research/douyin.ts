import { createHash, randomUUID } from 'node:crypto';
import type { Observation } from './research.js';

/** 只接收匿名页面实际返回的响应；缺失发布时间、评论和计数保持未知。 */
export function douyinObservation(capture: any): Observation {
  if (capture?.version !== 1 || typeof capture.userId !== 'string' || !/^MS4wLjAB[A-Za-z0-9_-]+$/.test(capture.userId) ||
    !Array.isArray(capture.pages) || capture.pages.length < 1 || capture.pages.length > 2 ||
    !Number.isFinite(Date.parse(capture.observedAt))) throw new Error('抖音采集回执格式无效');
  const posts = new Map<string, any>();
  const evidence: Observation['evidence'] = [];
  let lastCursor: string | null = null;
  let paginationProgress: 'not_attempted' | 'advanced' | 'no_progress' = 'not_attempted';
  for (const [index, page] of capture.pages.entries()) {
    const data = page?.data;
    if (page?.userId !== capture.userId || data?.status_code !== 0 || !Array.isArray(data.aweme_list))
      throw new Error('抖音响应失败或账号归属不一致');
    if (index > 0 && String(page.requestCursor) !== lastCursor) throw new Error('抖音分页游标不连续');
    if (index === 0 && String(page.requestCursor) !== '0') throw new Error('抖音采集缺少首屏基线');
    const previousSize = posts.size;
    const previousCursor = lastCursor;
    for (const item of data.aweme_list) {
      if (typeof item?.aweme_id !== 'string' || !/^\d+$/.test(item.aweme_id)) throw new Error('抖音作品标识缺失');
      const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
      const time = typeof item.create_time === 'number' && item.create_time > 0 ? new Date(item.create_time * 1000) : null;
      posts.set(item.aweme_id, {
        id: item.aweme_id, text: typeof item.desc === 'string' ? item.desc : null,
        url: `https://www.douyin.com/video/${item.aweme_id}`,
        publishedAt: time && Number.isFinite(time.getTime()) ? time.toISOString() : null,
        likes: count(item.statistics?.digg_count), commentsCount: count(item.statistics?.comment_count),
        shares: count(item.statistics?.share_count), views: count(item.statistics?.play_count),
        comments: Array.isArray(item.comment_list) ? item.comment_list : null,
        commentsCoverage: Array.isArray(item.comment_list) ? 'response_sample_unverified' : 'unavailable'
      });
    }
    const body = JSON.stringify(data);
    evidence.push({ url: 'https://www.iesdouyin.com/web/api/v2/aweme/post/', body, sha256: createHash('sha256').update(body).digest('hex') });
    lastCursor = data.max_cursor === undefined ? null : String(data.max_cursor);
    if (index > 0) paginationProgress = posts.size > previousSize && lastCursor !== previousCursor ? 'advanced' : 'no_progress';
  }
  const last = capture.pages.at(-1).data;
  return { version: 1, runId: randomUUID(), observedAt: capture.observedAt, status: 'partial',
    kind: 'profile', source: 'douyin-anonymous-mobile', target: `https://www.iesdouyin.com/share/user/${capture.userId}`,
    data: { userId: capture.userId, posts: [...posts.values()], pagesFetched: capture.pages.length,
      hasMore: typeof last.has_more === 'boolean' ? last.has_more : null, nextCursor: lastCursor,
      coverage: 'bounded_public_page_sample', paginationStatus: capture.paginationStatus ?? 'not_attempted', paginationProgress },
    warnings: ['匿名手机页面有限样本，不代表完整账号历史；缺失发布时间和评论保持未知，未验证持续稳定性。',
      ...(paginationProgress === 'no_progress' ? ['第二页请求未取得新作品或新游标，不计翻页通过。'] : [])],
    evidence };
}
