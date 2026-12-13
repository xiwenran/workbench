import { openAsBlob } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { inspectPublishingTask, type PublishingTask, type PublishingPreview, type PublicationEvidence, type PublishingSubmissionReceipt } from './browser-publishing.js';
import { PublishingSafetyStop } from './publishing-safety.js';
import type { ZhifaProductCard } from './zhifa-integration-types.js';

export interface PublishingYixiaoerOptions {
  credentials(): Promise<{ apiKey: string | null; teamId: string; clientId: string }>;
  fetch?: typeof fetch;
}
type PublishingConnection = Awaited<ReturnType<PublishingYixiaoerOptions['credentials']>>;
export interface YixiaoerProductQuery {
  accountName: string;
  keyword?: string;
  cursor?: string;
  productId?: string;
}
export class YixiaoerProductError extends Error {}
type ProductItem = { yixiaoerId: string; yixiaoerName: string; [key: string]: unknown };
const endpoint = 'https://www.yixiaoer.cn/api';
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
/** 只读文件头取得上传元数据，避免发布依赖视频组件的原生 Canvas。 */
export async function publishingImageDimensions(file: string) {
  const handle = await open(file, 'r');
  const read = async (offset: number, size: number) => { const buffer = Buffer.alloc(size); if ((await handle.read(buffer, 0, size, offset)).bytesRead !== size) throw new Error('图片文件头不完整'); return buffer; };
  const checked = (width: number, height: number) => { if (!width || !height || width > 30000 || height > 30000) throw new Error('图片尺寸无效'); return { width, height }; };
  try {
    const header = await read(0, 30);
    if (header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && header.toString('ascii', 12, 16) === 'IHDR') return checked(header.readUInt32BE(16), header.readUInt32BE(20));
    if (header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') {
      const kind = header.toString('ascii', 12, 16);
      if (kind === 'VP8X') { if (header[20]! & 2) throw new Error('图文发布暂不支持动态 WebP'); return checked(1 + header.readUIntLE(24, 3), 1 + header.readUIntLE(27, 3)); }
      if (kind === 'VP8L' && header[20] === 0x2f) { const bits = header.readUInt32LE(21); return checked(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)); }
      if (kind === 'VP8 ' && header.subarray(23, 26).equals(Buffer.from('9d012a', 'hex'))) return checked(header.readUInt16LE(26) & 0x3fff, header.readUInt16LE(28) & 0x3fff);
    }
    if (header[0] === 0xff && header[1] === 0xd8) {
      let offset = 2;
      for (let index = 0; index < 2048 && offset < 2_000_000; index++) {
        const marker = await read(offset, 4);
        if (marker[0] !== 0xff) break;
        if (marker[1] === 0xff) { offset++; continue; }
        const length = marker.readUInt16BE(2); if (length < 2) break;
        if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker[1]!)) {
          if (length < 7) break;
          const frame = await read(offset + 4, 5); return checked(frame.readUInt16BE(3), frame.readUInt16BE(1));
        }
        if ([0xda, 0xd9].includes(marker[1]!)) break;
        offset += 2 + length;
      }
    }
    throw new Error('图片格式或尺寸无法核对');
  } finally { await handle.close(); }
}
/** 蚁小二官方开放接口渠道。提交仅发送一次，与浏览器渠道共用业务账本。 */
export class YixiaoerPublishingAdapter {
  private fetcher: typeof fetch;
  constructor(private options: PublishingYixiaoerOptions) { this.fetcher = options.fetch || fetch; }
  close() {}
  private async call(route: string, body?: unknown, connection?: PublishingConnection) {
    const credentials = connection ?? await this.options.credentials();
    if (!credentials.apiKey?.trim() || !identifier(credentials.teamId)) throw new Error('请先在设置中连接蚁小二并配置团队');
    let response: Response;
    try {
      response = await this.fetcher(endpoint + route, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: credentials.apiKey, 'Content-Type': 'application/json', 'x-client': 'openclaw' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'error', signal: AbortSignal.timeout(90_000) });
    } catch {
      throw new Error(body === undefined ? '蚁小二查询超时或连接中断' : '蚁小二请求超时或连接中断，提交结果须核验，禁止自动重发');
    }
    if (!response.ok) { await response.body?.cancel(); throw new Error('蚁小二未成功响应，请检查授权和服务状态'); }
    if (!response.body) throw new Error('蚁小二响应为空');
    const reader = response.body.getReader(), chunks: Uint8Array[] = []; let bytes = 0;
    try {
      for (;;) { const part = await reader.read(); if (part.done) break; bytes += part.value.length; if (bytes > 2_000_000) throw new Error('蚁小二响应超过大小限制'); chunks.push(part.value); }
    } finally { await reader.cancel(); }
    let data;
    try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('蚁小二响应格式无效'); }
    if (!data || typeof data !== 'object' || (typeof data.statusCode === 'number' && data.statusCode !== 0)) throw new Error('蚁小二业务请求未成功');
    return data.data === undefined ? data : data.data;
  }
  private async connectedAccount(selection: { id: string } | { name: string }, connection: PublishingConnection) {
    const teamPage = await this.call('/teams', undefined, connection);
    const teams = Array.isArray(teamPage) ? teamPage : teamPage?.data;
    if (!Array.isArray(teams) || !teams.some(team => team?.id === connection.teamId)) throw new Error('蚁小二当前授权未包含指定团队');
    const ids = new Set<string>();
    const matches: Record<string, any>[] = [];
    for (let page = 1; page <= 20; page++) {
      const result = await this.call(`/v2/platform/accounts?page=${page}&size=100&platform=${encodeURIComponent('小红书')}`, undefined, connection);
      const rows = Array.isArray(result) ? result : result?.data;
      if (!Array.isArray(rows)) throw new Error('蚁小二账号清单结构未知');
      for (const row of rows) {
        if (!row || !identifier(row.id) || ids.has(row.id)) throw new Error('蚁小二账号清单重复或不完整');
        ids.add(row.id);
        if ('id' in selection ? row.id === selection.id : row.platformName === '小红书' && row.platformAccountName === selection.name) matches.push(row);
      }
      const total = result.totalSize;
      if (Number.isSafeInteger(total) && (ids.size > total || !rows.length && ids.size < total)) throw new Error('蚁小二账号清单未返回完整数据');
      if (Number.isSafeInteger(total) ? ids.size === total : rows.length < 100) {
        const found = matches[0];
        if (matches.length !== 1 || !found || found.platformName !== '小红书') {
          if ('name' in selection) throw new YixiaoerProductError('请填写唯一匹配的已连接小红书账号昵称');
          throw new PublishingSafetyStop('identity');
        }
        const status = found.status ?? found.loginStatus;
        if (status !== 1 || found.isFreeze === true || found.frozen === true || found.isOperate === false || found.operable === false || found.authenticated === false) throw new PublishingSafetyStop('restricted');
        if (found.teamId !== undefined && found.teamId !== connection.teamId) throw new PublishingSafetyStop('identity');
        return found;
      }
    }
    throw new Error('蚁小二账号清单达到读取上限，未视为完整清单');
  }
  async account(connectionId: string) {
    if (!identifier(connectionId)) throw new Error('蚁小二账号编号无效');
    const account = await this.connectedAccount({ id: connectionId }, await this.options.credentials());
    if (!identifier(account.platformAuthorId)) throw new PublishingSafetyStop('identity');
    return { id: account.platformAuthorId, name: String(account.platformAccountName || '') };
  }
  private async productPage(accountId: string, keyword: string, cursor: string, connection: PublishingConnection) {
    const query = new URLSearchParams();
    if (keyword.trim()) query.set('keyWord', keyword.trim());
    if (cursor) query.set('nextPage', cursor);
    const page = await this.call(`/platform-accounts/${accountId}/goods${query.size ? '?' + query : ''}`, undefined, connection);
    const list = Array.isArray(page) ? page : page?.list;
    if (!Array.isArray(list) || !list.every(item => identifier(item?.yixiaoerId) &&
      typeof item?.yixiaoerName === 'string' && item.yixiaoerName.trim() && item.yixiaoerName.length <= 500) ||
      new Set(list.map(item => item.yixiaoerId)).size !== list.length) throw new YixiaoerProductError('蚁小二商品列表格式无效');
    const nextPage = page?.nextPage ?? '';
    if (typeof nextPage !== 'string' || nextPage.length > 2000 || /[\x00-\x1f]/.test(nextPage)) throw new YixiaoerProductError('蚁小二商品分页信息无效');
    return { items: list as ProductItem[], nextPage };
  }
  private async productEntitlement(accountId: string, connection: PublishingConnection) {
    const data = await this.call(`/platform-accounts/${accountId}/entitlements`, undefined, connection);
    return typeof data?.shopping_cart === 'boolean' ? data.shopping_cart as boolean : null;
  }
  async resolveProductCard({ accountName, skuId, keyword = '', expectedAccountId }: { accountName: string; skuId?: string; keyword?: string; expectedAccountId?: string }): Promise<{ card: ZhifaProductCard; item: ProductItem }> {
    if (skuId !== undefined ? !identifier(skuId) : typeof keyword !== 'string' || !keyword.trim() || keyword.length > 200 || /[\x00-\x1f]/.test(keyword)) {
      throw new YixiaoerProductError('请提供有效的商品规格 ID 或商品名称');
    }
    const connection = await this.options.credentials();
    const account = await this.connectedAccount({ name: accountName }, connection);
    const accountId = account.id as string;
    if (expectedAccountId && expectedAccountId !== accountId) throw new YixiaoerProductError('商品卡对应的发布账号已变化');
    const canAttach = await this.productEntitlement(accountId, connection);
    if (canAttach !== true) throw new YixiaoerProductError(canAttach === false ? '该小红书账号未开通商品挂载权限' : '无法核实该账号的商品挂载权限');
    const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
    const name = skuId === undefined ? normalize(keyword) : '';
    if (skuId === undefined && !name) throw new YixiaoerProductError('请提供有效的商品名称');
    const matches: ProductItem[] = [];
    const seen = new Set<string>();
    let cursor = '';
    for (let i = 0; i < 30; i++) {
      const page = await this.productPage(accountId, skuId !== undefined ? '' : keyword, cursor, connection);
      for (const item of page.items) {
        if (seen.has(item.yixiaoerId)) throw new YixiaoerProductError('商品列表分页重复，请稍后重新预览');
        seen.add(item.yixiaoerId);
        if (skuId !== undefined ? item.yixiaoerId === skuId : normalize(item.yixiaoerName).includes(name)) matches.push(item);
      }
      if (skuId !== undefined && matches.length || !page.nextPage) {
        const exact = skuId === undefined ? matches.filter(item => normalize(item.yixiaoerName) === name) : matches;
        const candidates = exact.length ? exact : matches;
        if (candidates.length !== 1) throw new YixiaoerProductError(candidates.length ? '找到多个同名或相近商品，请确认要挂的商品' : '该账号的可挂商品中找不到指定商品');
        const item = candidates[0]!;
        return { card: { accountId, skuId: item.yixiaoerId, name: item.yixiaoerName }, item };
      }
      if (page.nextPage === cursor) throw new YixiaoerProductError('商品列表分页未推进，请稍后重新预览');
      cursor = page.nextPage;
    }
    throw new YixiaoerProductError('未读完商品列表，请缩小商品搜索范围');
  }
  async productOptions({ accountName, keyword = '', cursor = '', productId }: YixiaoerProductQuery) {
    if (typeof accountName !== 'string' || !accountName.trim() || accountName.length > 200 || /[\x00-\x1f]/.test(accountName)) {
      throw new YixiaoerProductError('小红书发布账号无效');
    }
    if (typeof keyword !== 'string' || keyword.length > 200 || /[\x00-\x1f]/.test(keyword) ||
        typeof cursor !== 'string' || cursor.length > 2000 || /[\x00-\x1f]/.test(cursor) ||
        (productId !== undefined && !identifier(productId))) {
      throw new YixiaoerProductError('商品搜索参数无效');
    }
    const connection = await this.options.credentials();
    const account = await this.connectedAccount({ name: accountName }, connection);
    const accountId = account.id as string;
    const [permission, goods] = await Promise.allSettled([
      this.productEntitlement(accountId, connection),
      this.productPage(accountId, keyword, cursor, connection),
    ]);
    const canAttach = permission.status === 'fulfilled' ? permission.value : null;
    const page = goods.status === 'fulfilled' ? goods.value : null;
    const items = page?.items;
    const view = (item: { yixiaoerId: string; yixiaoerName: string }) => ({ id: item.yixiaoerId, name: item.yixiaoerName });
    const target = { id: accountId, name: String(account.platformAccountName || '') };
    if (productId !== undefined) {
      if (canAttach !== true) throw new YixiaoerProductError(canAttach === false ? '该小红书账号未开通商品挂载权限' : '未能核实该账号的商品挂载权限');
      if (!items) throw new YixiaoerProductError('蚁小二商品列表读取失败，无法预览商品卡');
      const item = items.find(entry => entry.yixiaoerId === productId);
      if (!item) throw new YixiaoerProductError('所选商品不在该账号当前的商品查询结果中，请重新选择');
      // 按实际图文发布参数构造预览，只向调用方返回核对所需字段。
      const contentPublishForm = { shopping_cart: [item] };
      return {
        account: target,
        canAttach,
        preview: {
          platform: '小红书',
          publishType: 'imageText',
          accountForms: [{ platformAccountId: accountId, contentPublishForm: { shopping_cart: contentPublishForm.shopping_cart.map(view) } }],
        },
      };
    }
    return {
      account: target,
      canAttach,
      goods: items?.map(view) ?? null,
      nextPage: page?.nextPage ?? '',
    };
  }
  private async requireAccount(task: PublishingTask) { if ((await this.account(task.profileId)).id !== task.accountId) throw new PublishingSafetyStop('identity'); }
  async prepare(task: PublishingTask): Promise<PublishingPreview> {
    await this.requireAccount(task);
    const inspection = await inspectPublishingTask(task);
    const media: NonNullable<PublishingPreview['media']> = [];
    for (const image of inspection.images) {
      const ext = path.extname(image.path).toLowerCase(), format = ext === '.jpeg' ? 'jpg' : ext.slice(1);
      if (!['jpg', 'png', 'webp'].includes(format)) throw new Error('该图片格式暂不支持蚁小二上传');
      const dimensions = await publishingImageDimensions(image.path);
      const type = `image/${format === 'jpg' ? 'jpeg' : format}`;
      const query = new URLSearchParams({ fileName: `${randomUUID()}.${format}`, fileSize: String(image.bytes), contentType: type });
      const upload = await this.call('/storages/cloud-publish/upload-url?' + query);
      const source = upload.serviceUrl || upload.uploadUrl, key = upload.key || upload.fileKey;
      let url: URL;
      try { url = new URL(source); } catch { throw new Error('蚁小二未返回有效上传地址'); }
      if (url.protocol !== 'https:' || url.username || url.password || url.port || !/(^|\.)(aliyuncs\.com|myqcloud\.com)$/.test(url.hostname) || typeof key !== 'string' || !key || key.length > 1000) throw new Error('蚁小二上传来源不在允许范围内');
      let response: Response;
      try { response = await this.fetcher(url, { method: 'PUT', body: await openAsBlob(image.path, { type }), headers: { 'Content-Type': type, 'Content-Length': String(image.bytes) }, redirect: 'error', signal: AbortSignal.timeout(120_000) }); }
      catch { throw new Error('图片上传未完成，请核对原任务，避免重复上传'); }
      await response.body?.cancel();
      if (!response.ok) throw new Error('蚁小二图片上传未成功');
      media.push({ key, size: image.bytes, width: dimensions.width, height: dimensions.height, format });
    }
    const after = await inspectPublishingTask(task);
    if (after.digest !== inspection.digest) throw new Error('上传期间本地素材变化，已停止');
    return { accountId: task.accountId, title: task.title, content: task.content, imageCount: media.length, targetId: `yixiaoer:${task.profileId}`, imageKeys: inspection.images.map(image => image.sha256), media };
  }
  async inspect(task: PublishingTask, preview: PublishingPreview) {
    await this.requireAccount(task);
    if (preview.targetId !== `yixiaoer:${task.profileId}` || preview.media?.length !== task.images.length || preview.media.some(media => !media.key || !media.size || !media.width || !media.height)) throw new Error('蚁小二素材准备记录缺失或已变化');
    return preview;
  }
  async submit(task: PublishingTask, preview: PublishingPreview): Promise<PublishingSubmissionReceipt> {
    await this.inspect(task, preview);
    const { clientId } = await this.options.credentials();
    const description = task.content.split(/\r?\n/).map(line => `<p>${line.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</p>`).join('');
    const cover = preview.media![0]!;
    const result = await this.call('/taskSets/v2', {
      platforms: ['小红书'], publishType: 'imageText', publishChannel: clientId ? 'local' : 'cloud', clientId: clientId || null, coverKey: cover.key,
      publishArgs: { accountForms: [{ platformAccountId: task.profileId, coverKey: cover.key, cover, images: preview.media, mediaId: '', contentPublishForm: { formType: 'task', declaration: 2, title: task.title, description, images: preview.media, visibleType: 0 } }], platformForms: { '小红书': { formType: 'task' } }, content: description }
    });
    const taskId = typeof result === 'string' ? result : result?.taskSetId || result?.taskId || result?.id;
    if (!identifier(taskId)) throw new Error('蚁小二提交未取得任务编号，请核验，禁止重发');
    return { source: 'yixiaoer-create-response', taskId };
  }
  async verify(task: PublishingTask, _preview: PublishingPreview, receipt?: PublishingSubmissionReceipt): Promise<PublicationEvidence> {
    if (receipt?.source !== 'yixiaoer-create-response' || !identifier(receipt.taskId)) return { status: 'unknown', reason: '未取得本次蚁小二创建回执' };
    await this.requireAccount(task);
    const seen = new Set<string>();
    for (let page = 1; page <= 20; page++) {
      const result = await this.call(`/v2/taskSets?page=${page}&size=100`), rows = Array.isArray(result) ? result : result?.data;
      if (!Array.isArray(rows)) throw new Error('蚁小二任务清单结构未知');
      for (const row of rows) {
        const id = row?.id || row?.taskSetId;
        if (!identifier(id) || seen.has(id)) throw new Error('蚁小二任务分页重复或缺失编号');
        seen.add(id);
        if (id !== receipt.taskId) continue;
        if (row.taskSetStatus === 'allsuccessful') return { status: 'published', source: 'yixiaoer-task', taskId: id, accountId: task.accountId, providerStatus: 'allsuccessful' };
        if (row.taskSetStatus === 'allfailed') return { status: 'failed', reason: '蚁小二确认该任务发布失败，保留记录，人工核对后处理' };
        if (['pending', 'publishing'].includes(row.taskSetStatus)) return { status: 'pending', source: 'yixiaoer-task', taskId: id };
        return { status: 'unknown', reason: '蚁小二任务状态未知；只核验原任务，不重发' };
      }
      if (rows.length < 100 || (Number.isSafeInteger(result.totalSize) && seen.size === result.totalSize)) break;
    }
    return { status: 'unknown', reason: '本次读取范围未找到已登记任务，保留未知，禁止重发' };
  }
}
