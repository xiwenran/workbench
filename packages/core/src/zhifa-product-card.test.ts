import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ZhifaIntegrationService, type ZhifaRuntime, type ZhifaRuntimeConfig, XHS_PRODUCT_CARD_FIELD } from './zhifa-integration.js';
import { YixiaoerProductError, YixiaoerPublishingAdapter } from './publishing-yixiaoer.js';
import type { ZhifaProductCardSelection } from './zhifa-integration-types.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Xs8AAAAASUVORK5CYII=', 'base64');

export async function exerciseProductCardImport({
  accountName = '测试发布账号', accountId = 'fixture-account', skuId = 'fixture-sku',
  realProducts, selection = { keyword: '英语应用文' },
}: {
  accountName?: string; accountId?: string; skuId?: string; selection?: ZhifaProductCardSelection;
  realProducts?: Pick<YixiaoerPublishingAdapter, 'productOptions' | 'resolveProductCard'>;
} = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'workbench-card-e2e-')));
  const noteDirectory = path.join(root, 'notes/英语应用文/样例');
  await mkdir(noteDirectory, { recursive: true });
  const image = path.join(noteDirectory, '1.png');
  await writeFile(image, png);
  const { createZhifaRuntime } = await import(new URL('../../../vendor/zhifa/integration-runtime.mjs', import.meta.url).href);
  const fakeItem = { yixiaoerId: skuId, yixiaoerName: '英语应用文写作资料', price: 1990, raw: { platform: 'fixture' } };
  let revoked = false, renamed = false;
  let expectedItem: unknown;
  const adapter = realProducts ?? new YixiaoerPublishingAdapter({
    credentials: async () => ({ apiKey: 'fixture-key', teamId: 'fixture-team', clientId: '' }),
    fetch: async (input, options) => {
      assert.equal(options?.method, 'GET');
      const url = new URL(String(input));
      const values: Record<string, unknown> = {
        '/api/teams': [{ id: 'fixture-team' }],
        '/api/v2/platform/accounts': { data: [{ id: accountId, status: 1, platformName: '小红书', platformAccountName: accountName }], totalSize: 1 },
        [`/api/platform-accounts/${accountId}/entitlements`]: { shopping_cart: true },
        [`/api/platform-accounts/${accountId}/goods`]: { list: [fakeItem] },
      };
      assert.ok(Object.hasOwn(values, url.pathname));
      return Response.json({ statusCode: 0, data: values[url.pathname] });
    },
  });
  let runtime!: ZhifaRuntime;
  let remote: { record_id: string; fields: Record<string, unknown>; last_modified_time: number } | undefined;
  const outbound: any[] = [];
  let fieldWrites = 0;
  const config: ZhifaRuntimeConfig = {
    feishu: { appId: 'fixture-app', appSecret: 'fixture-secret', appToken: 'fixture-base', tableId: 'fixture-table', tables: { xiaohongshu: { appToken: null, tableId: '' }, douyin: { appToken: null, tableId: '' } } },
    yixiaoer: { teamId: 'fixture-team', clientId: '', apiKey: 'fixture-key' },
    schedule: { periods: [], isMasterPublisher: true }, defaultMusic: null,
  };
  const service = new ZhifaIntegrationService({
    dataRoot: root, getProjectRoot: async () => root, getRuntimeConfig: async () => config,
    yixiaoerProducts: {
      productOptions: input => adapter.productOptions(input),
      async resolveProductCard(input) {
        if (revoked) throw new YixiaoerProductError('模拟商品权限变化');
        const verified = await adapter.resolveProductCard(input);
        expectedItem = verified.item;
        return renamed ? { ...verified, card: { ...verified.card, name: '模拟新商品名' } } : verified;
      },
    },
    runtimeFactory: args => {
      runtime = createZhifaRuntime({ ...args, axiosAdapter: async (request: { url: string; method: string; data?: string }) => {
        const payload = typeof request.data === 'string' ? JSON.parse(request.data) : request.data;
        let data: unknown;
        if (request.url.includes('tenant_access_token')) data = { tenant_access_token: 'fixture-access', expire: 3600 };
        else if (request.url.endsWith('/fields')) data = { code: 0, data: { items: ['导入指纹', '小红书发布状态', XHS_PRODUCT_CARD_FIELD].map(field_name => ({ field_name })), has_more: false } };
        else if (request.url.endsWith('/records/search')) data = { code: 0, data: { items: remote ? [remote] : [], has_more: false } };
        else if (request.url.endsWith('/records') && request.method === 'post') {
          fieldWrites++;
          remote = { record_id: 'rec-card-fixture', fields: payload.fields, last_modified_time: 1 };
          data = { code: 0, data: { record: remote } };
        } else if (request.url === '/teams') data = { data: [{ id: 'fixture-team', name: '模拟团队' }] };
        else if (request.url === '/v2/platform/accounts') data = { data: { data: [{ id: accountId, status: 1, platformAccountName: accountName, platformName: '小红书' }], totalSize: 1 } };
        else if (request.url === '/v2/taskSets') data = { data: { data: [], totalSize: 0 } };
        else if (request.url === '/storages/cloud-publish/upload-url') data = { data: { serviceUrl: 'https://fixture.invalid/image', key: 'fixture-image' } };
        else if (request.url === 'https://fixture.invalid/image' && request.method === 'put') data = {};
        else if (request.url === '/taskSets/v2' && request.method === 'post') { outbound.push(payload); data = { data: { id: 'fixture-publish-task' } }; }
        else throw new Error(`模拟服务拒绝未登记的路径 ${request.method} ${request.url}`);
        return { data, status: 200, statusText: 'OK', headers: {}, config: request };
      } });
      runtime.feishu.uploadLocalImagesToFeishu = async files => files.map(() => ({ fileToken: 'fixture-file' }));
      return runtime;
    },
  });
  const project = 'isolated-product-preview';
  try {
    const source = await service.registerSource(project, 'notes');
    const scanned = await service.scan(project, [source.sourceId]);
    const note = scanned.topics[0]!.notes[0]!;
    const future = new Date(Date.now() + 2 * 86_400_000 + 8 * 3_600_000).toISOString().slice(0, 10);
    await service.saveWorkspaceState(project, 0, { schemaVersion: 1, sourceIds: [source.sourceId], activeTopic: '', selectedNoteKey: '',
      accounts: [{ label: accountName, platform: 'xiaohongshu', storeGroup: '模拟店铺' }], windows: [{ start: '09:00', end: '18:00' }],
      intervalMin: 30, startDate: future, assignments: {}, topicOverrides: {}, noteDrafts: {} });
    const preview = await service.previewImport(project, [{ sourceId: source.sourceId, noteKey: note.noteKey, platform: 'xiaohongshu', accountName,
      scheduledAt: `${future}T12:00+08:00`, title: '英语应用文图文验收', body: '隔离验收文案', productCard: selection }]);
    assert.equal(preview.summary.ready, 1, JSON.stringify(preview.records));
    const card = preview.records[0]!.productCard!;
    assert.equal(card.skuId, skuId);
    assert.equal(card.accountId, accountId);
    assert.equal(preview.records[0]!.accountName, accountName);
    assert.equal(fieldWrites, 0);
    assert.ok(preview.approvalFingerprint);
    await assert.rejects(service.confirmImport(project, preview.previewId), /明确确认/);
    assert.equal(fieldWrites, 0);
    const { jobId } = await service.confirmImport(project, preview.previewId, preview.approvalFingerprint);
    let job = await service.importJob(project, jobId);
    for (let i = 0; i < 100 && job.state === 'running'; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      job = await service.importJob(project, jobId);
    }
    assert.equal(job.results[0]?.status, 'created', JSON.stringify(job));
    assert.equal(fieldWrites, 1);
    assert.equal(remote?.fields[XHS_PRODUCT_CARD_FIELD], skuId);
    assert.equal(remote?.fields['小红书发布状态'], '待处理');
    assert.equal(outbound.length, 0);
    const active = remote!;
    active.fields['小红书发布状态'] = '待发布';
    active.fields['发布时间'] = Date.now() - 60_000;
    active.last_modified_time++;
    runtime.authorize('xiaohongshu', [accountName], { [accountName]: accountId });
    await runtime.publisher.ensureLogin(config.yixiaoer);
    const scheduler = runtime.getScheduler() as any;
    scheduler.activePlatforms = ['xiaohongshu'];
    scheduler.loadCurrentPendingRecord = async () => runtime.feishu.parseRecord(active);
    scheduler.feishu.downloadAllAttachments = async () => [image];
    scheduler.syncAttemptResult = async () => {};
    const attempt = () => scheduler.processSingleRecord(runtime.feishu.parseRecord(active), { revalidate: true, generation: scheduler.workGeneration });
    active.fields[XHS_PRODUCT_CARD_FIELD] = '';
    assert.equal((await attempt()).deferred, 1);
    active.fields[XHS_PRODUCT_CARD_FIELD] = 'fixture-other-sku';
    assert.equal((await attempt()).deferred, 1);
    active.fields[XHS_PRODUCT_CARD_FIELD] = skuId;
    revoked = true;
    assert.equal((await attempt()).deferred, 1);
    revoked = false;
    renamed = true;
    assert.equal((await attempt()).deferred, 1);
    renamed = false;
    assert.equal(outbound.length, 0);
    assert.equal((await attempt()).submitted, 1);
    assert.equal(outbound.length, 1);
    const form = outbound[0].publishArgs.accountForms[0];
    assert.equal(form.platformAccountId, accountId);
    assert.deepEqual(form.contentPublishForm.shopping_cart, [expectedItem]);
    assert.equal(form.contentPublishForm.shopping_cart[0].yixiaoerId, skuId);
    await attempt();
    assert.equal(outbound.length, 1);
    return { accountName, product: card.name, storedSku: skuId, simulatedFeishuCreates: fieldWrites, simulatedYixiaoerSubmits: outbound.length };
  } finally { service.dispose(); }
}

test('原预览一起确认商品卡，模拟建档和到点提交；规格变化、失权或改名时停止', async () => { await exerciseProductCardImport(); });
