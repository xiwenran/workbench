import { createHash } from 'node:crypto';

export const METRIC_KEYS = ['views', 'impressions', 'likes', 'comments', 'shares', 'saves', 'followersGained', 'profileClicks', 'linkClicks', 'avgWatchSeconds'] as const;
export type MetricKey = typeof METRIC_KEYS[number];
export interface MetricValue { value: number | null; raw: string | null; exact: boolean; status: 'available' | 'not_provided' }
export type Metrics = Record<MetricKey, MetricValue>;
export type FeedbackMapping = Partial<Record<MetricKey | 'postId' | 'title' | 'url' | 'publishedAt', string>>;
export interface FeedbackImportInput {
  fileName: string; text: string; format: 'csv' | 'json'; mapping: FeedbackMapping;
  observedAt: string; basis: 'lifetime' | 'period'; periodStart?: string; periodEnd?: string;
}
export interface ImportedFeedbackRow { platformPostId: string; title: string; url: string | null; publishedAt: string | null; metrics: Metrics }
export interface ParsedFeedbackImport {
  fileName: string; digest: string; observedAt: string; basis: 'lifetime' | 'period';
  periodStart: string | null; periodEnd: string | null; rows: ImportedFeedbackRow[]; columns: string[]; mapping: FeedbackMapping;
}
export function feedbackDigest(value: Pick<ParsedFeedbackImport, 'rows' | 'mapping' | 'observedAt' | 'basis' | 'periodStart' | 'periodEnd'>) {
  const mapping = Object.fromEntries(Object.entries(value.mapping).sort(([a],[b]) => a.localeCompare(b)));
  const rows = [...value.rows].sort((a,b) => a.platformPostId.localeCompare(b.platformPostId));
  return createHash('sha256').update(JSON.stringify({ rows, mapping, observedAt:value.observedAt, basis:value.basis, periodStart:value.periodStart, periodEnd:value.periodEnd })).digest('hex');
}
export function boundedText(value: unknown, label: string, max = 300): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) throw new Error(`${label}无效`);
  return value.trim();
}
export function timestamp(value: unknown, label: string): string {
  const s = boundedText(value, label, 80);
  const m=s.match(/^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/i);
  if(!m)throw new Error(`${label}需要带时区的完整时间`);
  const year=Number(m[1]),month=Number(m[2]),day=Number(m[3]),days=[31,year%4===0&&(year%100!==0||year%400===0)?29:28,31,30,31,30,31,31,30,31,30,31];
  if(year<1||month<1||month>12||day<1||day>days[month-1]!||Number(m[4])>23||Number(m[5])>59||Number(m[6])>59||!Number.isFinite(Date.parse(s)))throw new Error(`${label}需要有效日期和带时区的完整时间`);
  return new Date(s).toISOString();
}
function csv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], field = '', quoted = false, closed = false;
  const finishField = () => { row.push(field); field = ''; closed = false; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') { quoted = false; closed = true; }
      else field += c;
    } else if (c === ',' || c === '\n' || c === '\r') {
      finishField();
      if (c !== ',') { if (row.some(v => v.trim())) rows.push(row); row = []; if (c === '\r' && text[i + 1] === '\n') i++; }
    } else if (c === '"' && !field && !closed) quoted = true;
    else { if (closed || c === '"') throw new Error('CSV 引号格式无效'); field += c; }
    if (rows.length > 1001 || row.length > 100 || field.length > 20_000) throw new Error('导入内容超过单次限制');
  }
  if (quoted) throw new Error('CSV 引号未闭合');
  finishField(); if (row.some(v => v.trim())) rows.push(row);
  return rows;
}
export function inspectFeedbackTable(input: { text: string; format: 'csv' | 'json' }) {
  if (typeof input.text !== 'string' || Buffer.byteLength(input.text, 'utf8') > 2_000_000) throw new Error('请选择不超过 2 MB 的数据文件');
  const text = input.text.replace(/^\uFEFF/, ''); let columns: string[], rows: Record<string, unknown>[];
  if (input.format === 'csv') {
    const table = csv(text); if (table.length < 2) throw new Error('CSV 需要表头和至少一行作品数据');
    columns = table[0]!.map(x => x.trim());
    if (columns.some(x => !x || x.length > 120) || new Set(columns).size !== columns.length) throw new Error('表头为空或重复');
    rows = table.slice(1).map((r, i) => { if (r.length !== columns.length) throw new Error(`第 ${i + 2} 行列数与表头不一致`); return Object.fromEntries(columns.map((c, n) => [c, r[n]])); });
  } else if (input.format === 'json') {
    let value: unknown; try { value = JSON.parse(text); } catch { throw new Error('JSON 文件格式无效'); }
    if (!Array.isArray(value) || value.some(r => !r || typeof r !== 'object' || Array.isArray(r))) throw new Error('JSON 需要是作品对象数组，请先从来源结果中选出作品列表');
    rows = value; columns = [...new Set(rows.flatMap(Object.keys))];
  } else throw new Error('只支持 CSV 或 JSON 数据文件');
  if (!rows.length || rows.length > 1000 || columns.length > 100) throw new Error('每次导入需要 1～1000 篇作品，最多 100 列');
  const aliases: Record<string, string[]> = {
    postId: ['作品编号', '笔记ID', '笔记id', '作品ID', 'postId', 'post_id', 'Post id', 'Tweet id', 'id', 'contentData.id'], title: ['标题', 'title', 'Post text', 'Tweet text', 'text', 'contentData.title'],
    url: ['作品链接', '笔记链接', '链接', 'url', 'Permalink', 'Tweet permalink', 'contentData.pageUrl'], publishedAt: ['发布时间', 'published_at'],
    views: ['阅读量', '播放量', 'views', 'contentData.read', 'contentData.play'], impressions: ['曝光量', 'Impressions', 'impressions'], likes: ['点赞', '点赞量', 'Likes', 'likes', 'contentData.great'],
    comments: ['评论', '评论量', 'Replies', 'comments', 'contentData.comment'], shares: ['分享', '分享量', 'shares', 'contentData.share'], saves: ['收藏', '收藏量', 'Bookmarks', 'saves', 'contentData.collect'],
    followersGained: ['涨粉', 'followers_gained'], profileClicks: ['主页点击', 'profile_clicks'], linkClicks: ['链接点击', 'link_clicks'], avgWatchSeconds: ['平均观看秒数', 'avg_watch_seconds']
  };
  const suggestedMapping: FeedbackMapping = {};
  for (const [key, names] of Object.entries(aliases)) { const found = columns.filter(c => names.includes(c)); if (found.length === 1) suggestedMapping[key as keyof FeedbackMapping] = found[0]; }
  return { columns, rows, suggestedMapping };
}
function cell(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) throw new Error('数字精度无效，作品编号请保存为文本');
  if (typeof value !== 'string' && typeof value !== 'number') throw new Error('映射列需要是文字或数字');
  return String(value).trim();
}
export function metricValue(value: unknown): MetricValue {
  const raw = cell(value);
  if (!raw || ['--', '-', 'N/A', 'null', '未取得', '暂无'].includes(raw)) return { value: null, raw: raw || null, exact: true, status: 'not_provided' };
  const clean = raw.replace(/,/g, '');
  const match = clean.match(/^(\d+(?:\.\d+)?)(万|亿|[kKmM])?$/);
  if (!match) throw new Error(`指标需要非负数字或空值：${raw.slice(0,30)}`);
  const multiplier: Record<string, number> = { '万': 10_000, '亿': 100_000_000, k: 1000, K: 1000, m: 1_000_000, M: 1_000_000 };
  const number = Number(match[1]) * (multiplier[match[2] || ''] || 1);
  if (!Number.isFinite(number) || number > Number.MAX_SAFE_INTEGER) throw new Error('指标数值超过精确范围');
  return { value: number, raw, exact: !match[2], status: 'available' };
}
export function parseFeedbackImport(input: FeedbackImportInput): ParsedFeedbackImport {
  const fileName = boundedText(input.fileName, '文件名', 150);
  if (/[\\/]/.test(fileName)) throw new Error('文件名不能包含路径');
  const table = inspectFeedbackTable(input), mapping = input.mapping;
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) throw new Error('请确认字段对应关系');
  const keys = ['postId', 'title', 'url', 'publishedAt', ...METRIC_KEYS];
  const selected: string[] = [];
  for (const [key, column] of Object.entries(mapping)) {
    if (!keys.includes(key) || typeof column !== 'string' || !table.columns.includes(column)) throw new Error('映射列不存在');
    selected.push(column);
  }
  if (new Set(selected).size !== selected.length) throw new Error('同一列不能映射到多个指标');
  if (!mapping.postId && !mapping.url) throw new Error('至少选择作品编号或作品链接列');
  if (!METRIC_KEYS.some(key => mapping[key])) throw new Error('至少选择一项指标列');
  const observedAt = timestamp(input.observedAt, '数据采集时间');
  if (!['lifetime', 'period'].includes(input.basis)) throw new Error('请选择累计或期间数据');
  const periodStart = input.basis === 'period' ? timestamp(input.periodStart, '统计开始时间') : null;
  const periodEnd = input.basis === 'period' ? timestamp(input.periodEnd, '统计结束时间') : null;
  if (periodStart && periodEnd && (periodStart >= periodEnd || periodEnd > observedAt)) throw new Error('统计期间需要早于采集时间且开始早于结束');
  const seen = new Set<string>();
  const rows = table.rows.map((row, index) => {
    const get = (key: keyof FeedbackMapping) => mapping[key] ? cell(row[mapping[key]!]) : '';
    const url = get('url') || null;
    let linkedId = '';
    if (url) { try { linkedId = new URL(url).pathname.split('/').filter(Boolean).at(-1) || ''; } catch { throw new Error('作品链接格式无效'); } }
    const id = get('postId') || linkedId;
    if (!id || id.length > 200 || !/^[\w-]+$/.test(id)) throw new Error(`第 ${index + 1} 篇作品编号无效`);
    if (seen.has(id)) throw new Error(`文件中作品编号重复：${id}`); seen.add(id);
    const metrics = Object.fromEntries(METRIC_KEYS.map(key => [key, metricValue(mapping[key] ? row[mapping[key]!] : null)])) as Metrics;
    return { platformPostId: id, title: get('title').slice(0,500) || `作品 ${id}`, url,
      publishedAt: get('publishedAt') ? timestamp(get('publishedAt'), '发布时间') : null, metrics };
  });
  const digest = feedbackDigest({ rows,mapping,observedAt,basis:input.basis,periodStart,periodEnd });
  return { fileName, digest, observedAt, basis: input.basis, periodStart, periodEnd, rows, columns: table.columns, mapping };
}
