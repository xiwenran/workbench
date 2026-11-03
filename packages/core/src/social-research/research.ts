import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseHTML } from 'linkedom';
import { Readability } from '@mozilla/readability';
import { publicUrl, type HttpDocument } from './http.js';
import { readResearchPublic } from './research-request.js';
import { parseXhsProduct, parseXhsProfile, parseXhsNote } from './xhs.js';

type Scope = 'cumulative' | 'rolling_30d';
export interface Metric {
  raw: string | null;
  value: number | null;
  precision: 'exact' | 'rounded' | 'lower_bound' | 'unknown';
  scope: Scope;
}
export function metric(raw: string | null, scope: Scope): Metric {
  if (!['cumulative', 'rolling_30d'].includes(scope)) throw new Error('未知统计口径');
  const match = raw?.trim().replace(/,/g, '').match(/^(\d+(?:\.\d+)?)\s*(万|亿)?\s*(\+)?$/);
  if (!match) return { raw, value: null, precision: 'unknown', scope };
  const value = Number(match[1]) * (match[2] === '万' ? 10000 : match[2] === '亿' ? 100000000 : 1);
  if (!Number.isSafeInteger(value)) return { raw, value: null, precision: 'unknown', scope };
  return { raw, value, precision: match[3] ? 'lower_bound' : match[2] ? 'rounded' : 'exact', scope };
}

interface MetricSnapshot { source: string; target: string; sku: string; observedAt: string; metric: Metric }
export function compareMetrics(before: MetricSnapshot, after: MetricSnapshot): {
  status: 'incomparable' | 'unknown' | 'approximate' | 'decrease' | 'changed' | 'unchanged';
  delta?: number; explanation: string;
} {
  const t0 = Date.parse(before.observedAt), t1 = Date.parse(after.observedAt);
  if (before.source !== after.source || before.target !== after.target || before.sku !== after.sku ||
    before.metric.scope !== after.metric.scope || !Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0)
    return { status: 'incomparable', explanation: '目标、来源、规格、统计口径或时间顺序不同，不能计算差值' };
  if (before.metric.value === null || after.metric.value === null)
    return { status: 'unknown', explanation: '缺少可比较的指标' };
  if (before.metric.precision !== 'exact' || after.metric.precision !== 'exact')
    return { status: 'approximate', explanation: '展示数据为近似值或下界，仅保留原始展示变化' };
  const delta = after.metric.value - before.metric.value;
  if (delta < 0 && after.metric.scope === 'cumulative')
    return { status: 'decrease', explanation: '累计展示值下降，需核对平台修正或口径变化，不计负销量' };
  return { status: delta === 0 ? 'unchanged' : 'changed', delta,
    explanation: after.metric.scope === 'rolling_30d' ? '平台滚动 30 天展示值变化，不代表本次新增订单' : '两次采集间的累计展示值变化，不代表真实成交订单' };
}

function inputUrl(input: string): string {
  const match = input.trim().match(/https?:\/\/[^\s<>"「」]+/);
  if (!match) throw new Error('请提供公开网页或商品分享链接');
  return publicUrl(match[0].replace(/[。，！？；、）)]+$/u, '')).href;
}
const xhsHosts = new Set(['xiaohongshu.com', 'www.xiaohongshu.com', 'mall.xiaohongshu.com']);
export function productTarget(input: string): { id: string; url: string } | null {
  const url = new URL(inputUrl(input));
  if (!xhsHosts.has(url.hostname)) return null;
  const fromPath = url.pathname.match(/\/(?:goods-detail|goods|product|products)\/([A-Za-z0-9_-]+)\/?$/)?.[1];
  const ids = new Set([fromPath, ...['item_id', 'sku_id', 'goods_id', 'product_id'].flatMap(k => url.searchParams.getAll(k))].filter(Boolean));
  if (ids.size > 1) throw new Error('商品标识存在歧义，请提供单一商品详情链接');
  const id = [...ids][0];
  if (!id) return null;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('商品标识无效');
  return { id, url: `https://www.xiaohongshu.com/goods-detail/${id}` };
}
function displayUrl(input: string): string {
  const url = new URL(input);
  url.search = '';
  url.hash = '';
  return url.href;
}

export interface Observation {
  version: 1; runId: string; observedAt: string; status: 'ok' | 'partial' | 'blocked';
  kind: 'webpage' | 'product_probe' | 'product' | 'profile' | 'note' | 'comments'; source: string; target: string;
  data: Record<string, any>; warnings: string[];
  evidence: Array<{ url: string; sha256: string; body: string }>;
}
function evidence(doc: HttpDocument) {
  return { url: displayUrl(doc.url), sha256: createHash('sha256').update(doc.body).digest('hex'), body: doc.body };
}
function socialHost(host: string) {
  return ['xiaohongshu.com', 'xhslink.com', 'xhslink.cn', 'douyin.com', 'iesdouyin.com', 'x.com', 'twitter.com'].some(d => host === d || host.endsWith(`.${d}`));
}
export async function collect(input: string, read: (url: string) => Promise<HttpDocument> = readResearchPublic): Promise<Observation> {
  const url = inputUrl(input);
  let product = productTarget(url);
  let doc: HttpDocument | undefined;
  const collected: Observation['evidence'] = [];
  if (!product) {
    doc = await read(url);
    product = productTarget(doc.url);
    collected.push(evidence(doc));
  }
  const base = { version: 1 as const, runId: randomUUID(), observedAt: new Date().toISOString() };
  if (product) {
    const response = await read(`https://mall.xiaohongshu.com/api/store/jpd/edith/detail/h5/toc?version=0.0.5&item_id=${encodeURIComponent(product.id)}`);
    let raw: any;
    try { raw = JSON.parse(response.body); } catch { throw new Error('商品接口未返回有效 JSON'); }
    const { sections, product: normalized } = parseXhsProduct(raw, product.id);
    collected.push(evidence(response));
    return { ...base, observedAt: new Date().toISOString(), status: 'partial', kind: normalized ? 'product' : 'product_probe', source: 'xhs-public-h5',
      target: product.url, data: { productId: product.id, sections, ...(normalized ? { product: normalized } : {}) },
      warnings: ['已售字段仅为平台展示口径，未确认 SKU/SPU 统计范围；店铺销量单列，近 30 天销量未取得。到手价不代表所有账号实际结算价。'], evidence: collected };
  }
  if (!doc) throw new Error('没有网页响应');
  const note = parseXhsNote(doc.body, doc.url);
  if (note) return { ...base, observedAt: new Date().toISOString(), status: 'partial', kind: 'note',
    source: 'xhs-original-share', target: displayUrl(doc.url), data: note,
    warnings: ['按原始分享链接读取正文、媒体地址与页面评论；媒体地址可能过期，未自动下载或转写视频，未识别图片文字，未验证评论翻页或全部回复。'], evidence: collected };
  const profile = parseXhsProfile(doc.body, doc.url);
  if (profile) return { ...base, observedAt: new Date().toISOString(), status: 'partial', kind: 'profile',
    source: 'xhs-public-profile', target: displayUrl(doc.url), data: profile,
    warnings: ['仅公开首屏样本，未验证翻页、排序与发布时间；列表条目可能使用前端随机编号，未确认真实 ID 的条目不能生成链接或用于新增作品判断。'],
    evidence: collected };
  if (socialHost(new URL(doc.url).hostname)) throw new Error('此社交页面需要专用解析器，当前不能将登录页或页面摘要视为作品采集结果');
  if (!/text\/html|application\/xhtml\+xml/.test(doc.contentType)) throw new Error('当前网页读取仅支持 HTML 内容');
  const { document } = parseHTML(doc.body);
  const readable = new Readability(document.cloneNode(true) as unknown as Document).parse();
  for (const el of document.querySelectorAll('script,style,noscript,nav,header,footer')) el.remove();
  const text = (readable?.textContent || document.querySelector('main,article')?.textContent || document.body?.textContent || '').trim();
  if (!text || /^(log in|sign in|登录|请登录|验证码|access denied|just a moment)[.!。\s]*$/i.test(text)) throw new Error('网页未返回可读取正文');
  return { ...base, observedAt: new Date().toISOString(), status: 'ok', kind: 'webpage', source: 'public-html', target: displayUrl(doc.url),
    data: { title: readable?.title || document.title || '', text, textSha256: createHash('sha256').update(text).digest('hex') },
    warnings: ['只代表读取到页面文本，未核验页面中的事实；不代表账号完整列表或关键词搜索。'], evidence: collected };
}

/** 每次运行单独目录；最后写 observation.json 作为完整记录，失败不更新历史成功记录。 */
export async function saveObservation(root: string, observation: Observation): Promise<string> {
  if (!/^[0-9a-f-]{36}$/.test(observation.runId)) throw new Error('运行编号无效');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = path.join(root, observation.runId);
  await mkdir(directory, { mode: 0o700 });
  for (const [i, item] of observation.evidence.entries())
    await writeFile(path.join(directory, `source-${i}.txt`), item.body, { flag: 'wx', mode: 0o600 });
  const record = { ...observation, evidence: observation.evidence.map(({ body: _body, ...item }, i) => ({ ...item, file: `source-${i}.txt` })) };
  await writeFile(path.join(directory, 'observation.json'), JSON.stringify(record, null, 2), { flag: 'wx', mode: 0o600 });
  return directory;
}
