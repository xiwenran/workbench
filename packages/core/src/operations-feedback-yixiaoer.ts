import { parsePlatformTrend, platformTrendRange, type PlatformTrendInput } from './operations-feedback-platform-trend.js';
const ENDPOINT = 'https://www.yixiaoer.cn/api/contents/overviews';
const MAX_BYTES = 2_000_000;
const platformNames = { xhs: '小红书', douyin: '抖音' } as const;
type Scalar = string | number | boolean | null;
type Credentials = { teamId: string; clientId: string; apiKey: string | null };
type Input = { platform: 'xhs' | 'douyin'; platformAccountId: string; signal?: AbortSignal };
type FlatRow = Record<string, Scalar>;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function beijingPublished(value: unknown): string | null {
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value))return null;
  const local=value.replace(' ','T'),time=Date.parse(local+'+08:00');
  if(!Number.isFinite(time)||new Date(time+8*3_600_000).toISOString().slice(0,19)!==local)return null;
  return new Date(time).toISOString();
}
function providerUpdated(value:unknown):string|null {
  const numeric=typeof value==='number'?value:typeof value==='string'&&/^\d{13}$/.test(value)?Number(value):null;
  if(numeric!==null&&Number.isSafeInteger(numeric)&&numeric>=1_000_000_000_000&&numeric<10_000_000_000_000)return new Date(numeric).toISOString();
  if(typeof value==='string'&&/^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/.test(value)&&Number.isFinite(Date.parse(value)))return new Date(value).toISOString();
  return null;
}

function flatten(row: Record<string, unknown>): FlatRow {
  const result: FlatRow = Object.create(null);
  function visit(value: unknown, key: string, depth: number) {
    if (depth > 20 || !key || key.length > 300) throw new Error('蚁小二作品字段结构超过支持范围，请改用文件导入');
    if (record(value)) {
      for (const [name, child] of Object.entries(value)) visit(child, key ? `${key}.${name}` : name, depth + 1);
      return;
    }
    const scalar = Array.isArray(value) ? JSON.stringify(value) : value;
    if ((scalar !== null && !['string', 'number', 'boolean'].includes(typeof scalar)) || (typeof scalar === 'number' && !Number.isFinite(scalar))) throw new Error('蚁小二作品包含不支持的字段结构，请改用文件导入');
    if (Object.hasOwn(result, key)) throw new Error('蚁小二作品字段路径冲突，请改用文件导入');
    result[key] = scalar as Scalar;
  }
  for (const [key, value] of Object.entries(row)) visit(value, key, 0);
  return result;
}

async function responseJSON(response: Response): Promise<unknown> {
  if (!response.ok) { await response.body?.cancel().catch(() => undefined); throw new Error('蚁小二查询未成功，请检查现有设置中的授权与账号状态'); }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BYTES) { await response.body?.cancel().catch(() => undefined); throw new Error('蚁小二响应超过 2 MB，请缩小查询范围'); }
  if (!response.body) throw new Error('蚁小二返回了空响应，请稍后重试');
  const reader = response.body.getReader();
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > MAX_BYTES) { await reader.cancel().catch(() => undefined); throw new Error('蚁小二响应超过 2 MB，请缩小查询范围'); }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  const joined = new Uint8Array(bytes); let offset = 0;
  for (const part of chunks) { joined.set(part, offset); offset += part.byteLength; }
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(joined)); }
  catch { throw new Error('蚁小二返回的数据无法读取，请稍后重试'); }
  return parsed;
}

export class YixiaoerFeedbackClient {
  private readonly fetcher: typeof fetch;
  constructor(private readonly options: { credentials: () => Promise<Credentials>; fetch?: typeof fetch }) {
    this.fetcher = options.fetch ?? globalThis.fetch;
  }
  async fetchIncrements(input: PlatformTrendInput) {
    const range=platformTrendRange(input);
    if(input.accountName!==undefined&&(typeof input.accountName!=='string'||input.accountName.length>80))throw new Error('账号名称无效');
    let raw:unknown;
    try {
      const connection=await this.options.credentials();
      if(!connection?.apiKey?.trim())throw new Error('missing');
      const url=new URL('https://www.yixiaoer.cn/api/overview/incremental');
      url.searchParams.set('platform',platformNames[input.platform]);
      url.searchParams.set('startTime',String(range.startTime));url.searchParams.set('endTime',String(range.endTime));
      if(input.accountName)url.searchParams.set('name',input.accountName);
      raw=await responseJSON(await this.fetcher(url,{method:'GET',headers:{Authorization:connection.apiKey,'x-client':'web','x-platform':'windows','x-version':'2.7.3'},redirect:'error',signal:AbortSignal.timeout(30_000)}));
    } catch {throw new Error('平台历史读取失败，请检查蚁小二连接与账号状态');}
    if(!record(raw)||(typeof raw.statusCode==='number'&&raw.statusCode!==0))throw new Error('平台历史查询未成功');
    return parsePlatformTrend(raw.data,input);
  }
  async fetchContents(input: Input): Promise<{ text: string; observedAt: string; fileName: string; coverage: string; updatesByPostId:Record<string,string|null> }> {
    if (!Object.hasOwn(platformNames, input.platform) || typeof input.platformAccountId !== 'string' || !input.platformAccountId.trim() || input.platformAccountId.length > 200 || /[\x00-\x1f\x7f]/.test(input.platformAccountId)) throw new Error('请选择有效的已登记平台账号');
    let credentials: Credentials;
    try { credentials = await this.options.credentials(); }
    catch { throw new Error('请前往现有设置 → 知发，配置蚁小二连接'); }
    if (!credentials || typeof credentials.teamId !== 'string' || !credentials.teamId.trim() || typeof credentials.apiKey !== 'string' || !credentials.apiKey.trim() || /[\r\n]/.test(credentials.apiKey)) throw new Error('请前往现有设置 → 知发，配置蚁小二连接');
    const observedAt = new Date().toISOString();
    const rows: FlatRow[] = [], columns = new Set<string>(), pages = new Set<string>(),updatesByPostId:Record<string,string|null>=Object.create(null);
    for (let page = 1; page <= 10; page++) {
      if (input.signal?.aborted) throw new Error('蚁小二查询已取消');
      const url = new URL(ENDPOINT);
      url.searchParams.set('platform', platformNames[input.platform]);
      url.searchParams.set('platformAccountId', input.platformAccountId);
      url.searchParams.set('page', String(page)); url.searchParams.set('size', '100');
      let raw: unknown;
      try {
        const signal = AbortSignal.any([...(input.signal ? [input.signal] : []), AbortSignal.timeout(30_000)]);
        const response = await this.fetcher(url, { method: 'GET', headers: { Authorization: credentials.apiKey, 'Content-Type': 'application/json', 'x-client': 'openclaw' }, redirect: 'error', signal });
        raw = await responseJSON(response);
      } catch (error) {
        if (input.signal?.aborted) throw new Error('蚁小二查询已取消');
        // Only locally defined messages can escape; remote errors may contain credentials.
        if (error instanceof Error && ['蚁小二响应超过 2 MB，请缩小查询范围', '蚁小二返回了空响应，请稍后重试', '蚁小二返回的数据无法读取，请稍后重试', '蚁小二查询未成功，请检查现有设置中的授权与账号状态'].includes(error.message)) throw new Error(error.message);
        throw new Error('蚁小二查询未完成，请检查网络和现有连接设置后重试');
      }
      if (input.signal?.aborted) throw new Error('蚁小二查询已取消');
      // Official client.go assertBusinessOK rejects numeric nonzero statusCode only.
      if (!record(raw) || (typeof raw.statusCode === 'number' && raw.statusCode !== 0)) throw new Error('蚁小二返回的作品数据结构尚未支持，请改用文件导入');
      const data = Array.isArray(raw.data) ? raw.data : record(raw.data) && Array.isArray(raw.data.data) ? raw.data.data : null;
      if (!data) throw new Error('蚁小二返回的作品数据结构尚未支持，请改用文件导入');
      if (data.length > 100) throw new Error('蚁小二单页作品数量超过支持范围，请改用文件导入');
      const current: FlatRow[] = [];
      for (const value of data) {
        if (!record(value) || value.platformAccountId !== input.platformAccountId) throw new Error('蚁小二作品账号归属无法确认，已停止读取');
        const flat = flatten(value);
        const published=beijingPublished(flat['contentData.date']);
        if(published&&!Object.hasOwn(flat,'published_at'))flat.published_at=published;
        const postId=flat['contentData.id'];if(typeof postId==='string')updatesByPostId[postId]=providerUpdated(flat.updatedAt);
        for (const key of Object.keys(flat)) columns.add(key);
        if (columns.size > 100) throw new Error('蚁小二作品字段超过 100 列，请改用文件导入');
        current.push(flat);
      }
      if (current.length) {
        const signature = JSON.stringify(current.map(row => JSON.stringify(Object.keys(row).sort().map(key => [key, row[key]]))).sort());
        if (pages.has(signature)) throw new Error('蚁小二返回重复分页，已停止读取，请稍后重试');
        pages.add(signature); rows.push(...current);
      }
      if (rows.length > 1000) throw new Error('蚁小二作品超过单次 1000 条范围，请改用文件导入');
      if (data.length < 100) {
        const text = JSON.stringify(rows);
        if (new TextEncoder().encode(text).byteLength > MAX_BYTES) throw new Error('蚁小二导入内容超过 2 MB，请改用文件导入');
        return { text, observedAt, fileName: `蚁小二-${platformNames[input.platform]}-作品数据.json`,updatesByPostId, coverage: `本次读取 ${page} 页、${rows.length} 篇作品，仅代表接口当前保留范围。无时区的发布时间按北京时间解释并保留原文；来源更新时间独立保存，未知时保持缺失。` };
      }
    }
    throw new Error('蚁小二已读取 10 个满页，达到单次范围上限，未保存部分结果；请改用文件导入');
  }
}
