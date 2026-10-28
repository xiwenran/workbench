import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { parseHTML } from 'linkedom';
import { operationsFeedbackApi as api } from '../lib/operations-feedback-api.js';
import { operationsFeedbackViewCache } from '../lib/operations-feedback-cache.js';
import type { FeedbackView, FeedbackPreview } from '../../../packages/core/src/operations-feedback.js';
import type { Metrics } from '../../../packages/core/src/operations-feedback-import.js';
import { METRIC_KEYS } from '../../../packages/core/src/operations-feedback-import.js';

const empty = (): FeedbackView => ({ accounts: [], publications: [], summaries: [], snapshotCount: 0, collectionPlans: [] });
const account = { id: 'account', name: '本人测试号', platform: 'xhs' as const, platformAccountId: 'owned', createdAt: '2026-10-23T00:00:00Z' };
const owned = (): FeedbackView => ({ ...empty(), accounts: [account] });
const metrics = Object.fromEntries(METRIC_KEYS.map(key => [key, { value: key === 'likes' ? 0 : null, raw: key === 'likes' ? '0' : null, exact: true, status: key === 'likes' ? 'available' : 'not_provided' }])) as Metrics;
const preview = (): FeedbackPreview => ({ token: 'preview-owned', accountId: account.id, expiresAt: '2026-10-24T00:00:00Z', duplicate: false, fileName: '反馈.csv', digest: 'fixture', observedAt: '2026-10-23T12:00:00Z', basis: 'lifetime', periodStart: null, periodEnd: null, columns: ['id', 'likes'], mapping: { postId: 'id', likes: 'likes' }, rows: [{ platformPostId: '100', title: '已发布作品', url: null, publishedAt: null, metrics }] });

async function mount(projectId = 'owned') {
  operationsFeedbackViewCache.clear();
  const { window } = parseHTML('<html><body></body></html>');
  window.document.oninput = null;
  Object.defineProperty(window, 'location', { configurable: true, value: { protocol: 'http:' } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLSelectElement: window.HTMLSelectElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator });
  const { OperationsFeedbackPanel } = await import('./OperationsFeedbackPanel.js');
  const { createRoot } = await import('react-dom/client');
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  // 与 SocialResearchModule 实际挂载一致：切换项目会卸载旧面板。
  const render = async (id: string) => act(async () => root.render(<OperationsFeedbackPanel key={id} projectId={id} />));
  await render(projectId);
  const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === text)!;
  const input = async (label: string, value: string) => {
    const field = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    field.type = field.getAttribute('type') || 'text';
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value); field.dispatchEvent(new window.Event('input', { bubbles: true })); });
  };
  const upload = async (name = '反馈.csv') => {
    const field = host.querySelector<HTMLInputElement>('input[aria-label="反馈数据文件"]')!;
    Object.defineProperty(field, 'files', { configurable: true, value: [{ name, size: 20, text: async () => name.endsWith('.json') ? '[{"id":"100","likes":0}]' : 'id,likes\n100,0' }] });
    await act(async () => field.dispatchEvent(new window.Event('change', { bubbles: true })));
  };
  return { host, root, render, button, input, upload };
}

test('自己的账号可登记，显示登记未自动连接，缺失与真实零分开且期间历史单列', async context => {
  let view = empty();
  context.mock.method(api, 'view', async () => view);
  const saves: unknown[] = [];
  context.mock.method(api, 'addAccount', async (project, input) => { saves.push({ project, input }); view = owned(); return account; });
  const ui = await mount();
  try {
    assert.equal(ui.button('保存账号').disabled, true);
    await ui.input('反馈账号名称', '本人测试号'); await ui.input('平台账号标识', 'owned');
    await act(async () => ui.host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    assert.deepEqual(saves, [{ project: 'owned', input: { platform: 'xhs', name: '本人测试号', platformAccountId: 'owned' } }]);
    assert.match(ui.host.textContent!, /账号已登记，尚未自动连接平台/);
    const current = { id: 'snapshot', publicationId: 'post', observedAt: '2026-10-23T00:00:00Z', importedAt: '2026-10-23T00:00:00Z', basis: 'lifetime' as const, periodStart: null, periodEnd: null, metrics, source: { kind: 'file' as const, fileName: '反馈.csv', digest: 'fixture' } };
    const period = { ...current, id: 'period', basis: 'period' as const, periodStart: '2026-10-01T00:00:00Z', periodEnd: '2026-10-22T00:00:00Z' };
    view = { ...owned(), publications: [{ id: 'post', accountId: account.id, platformPostId: '100', title: '已发布作品', url: null, publishedAt: null, topic: '', createdAt: current.importedAt, latest: current, history: [current, period] }], snapshotCount: 2 };
    await act(async () => ui.button('刷新').click());
    const cells = [...ui.host.querySelectorAll('[aria-label="作品反馈明细"] tbody td')].map(cell => cell.textContent);
    assert.deepEqual(cells.slice(1, 6), ['未取得', '未取得', '0', '未取得', '未取得']);
    await act(async () => ui.button('2 次记录').click());
    assert.equal(ui.host.querySelectorAll('.ops-feedback__history article').length, 2);
    assert.match(ui.host.querySelector('.ops-feedback__history')!.textContent!, /期间/);
    assert.match(ui.host.textContent!, /期间数据保存在单篇历史中，不计入累计总览/);
  } finally { await act(async () => ui.root.unmount()); }
});

test('CSV/JSON 先读取再预览，修改时间使确认失效，确认明确绑定当前项目', async context => {
  context.mock.method(api, 'view', async () => owned());
  const inspections: Array<{ project: string; input: { format: string; text: string } }> = [], confirmations: unknown[] = [];
  context.mock.method(api, 'inspect', async (project, input) => { inspections.push({ project, input }); return { columns: ['id', 'likes'], rowCount: 1, suggestedMapping: { postId: 'id', likes: 'likes' } }; });
  context.mock.method(api, 'preview', async () => preview());
  context.mock.method(api, 'confirm', async (project, token) => { confirmations.push({ project, token }); return { imported: 1, duplicate: false }; });
  const ui = await mount();
  try {
    assert.equal(ui.button('确认导入运营数据'), undefined);
    let day = 24;
    for (const name of ['反馈.csv', '反馈.json']) {
      await ui.upload(name);
      assert.match(ui.host.textContent!, /已读取 1 行/);
      assert.equal(confirmations.length, 0);
      await act(async () => ui.button('预览导入').click());
      assert.ok(ui.host.querySelector('[aria-label="导入预览"]'));
      await ui.input('反馈采集时间', `2026-10-${day++}T12:00:00+08:00`);
      assert.equal(ui.host.querySelector('[aria-label="导入预览"]'), null);
    }
    await act(async () => ui.button('预览导入').click());
    await act(async () => ui.button('确认导入运营数据').click());
    assert.deepEqual(confirmations, [{ project: 'owned', token: 'preview-owned' }]);
    assert.match(ui.host.textContent!, /已保存 1 条反馈/);
    assert.deepEqual(inspections.map(value => value.input.format), ['csv', 'json']);
  } finally { await act(async () => ui.root.unmount()); }
});

test('选择文件后实际检查请求符合路由字段合同', async context => {
  context.mock.method(api, 'view', async () => owned());
  const bodies: object[] = [];
  context.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ columns: ['id', 'likes'], rowCount: 1, suggestedMapping: { postId: 'id', likes: 'likes' } }), { status: 200 });
  });
  const ui = await mount();
  try {
    await ui.upload();
    assert.deepEqual(bodies, [{ text: 'id,likes\n100,0', format: 'csv' }]);
    assert.match(ui.host.textContent!, /已读取 1 行/);
  } finally { await act(async () => ui.root.unmount()); }
});

test('项目卸载重建后旧项目迟到的读取响应不会替换当前账号', async context => {
  let release!: (value: FeedbackView) => void;
  context.mock.method(api, 'view', (project: string): Promise<FeedbackView> => project === 'owned' ? new Promise(resolve => { release = resolve; }) : Promise.resolve({ ...empty(), accounts: [{ ...account, id: 'other-account', name: '另一个项目账号' }] }));
  const ui = await mount();
  try {
    await ui.render('other');
    await act(async () => release(owned()));
    assert.match(ui.host.textContent!, /另一个项目账号/);
    assert.doesNotMatch(ui.host.textContent!, /本人测试号/);
  } finally { await act(async () => ui.root.unmount()); }
});

test('项目卸载重建后丢弃旧项目迟到的导入预览', async context => {
  context.mock.method(api, 'view', async () => owned());
  context.mock.method(api, 'inspect', async () => ({ columns: ['id', 'likes'], rowCount: 1, suggestedMapping: { postId: 'id', likes: 'likes' } }));
  let release!: (value: FeedbackPreview) => void;
  context.mock.method(api, 'preview', (): Promise<FeedbackPreview> => new Promise(resolve => { release = resolve; }));
  const ui = await mount();
  try {
    await ui.upload();
    await act(async () => ui.button('预览导入').click());
    await ui.render('other');
    await act(async () => release(preview()));
    assert.equal(ui.host.querySelector('[aria-label="导入预览"]'), null);
    assert.equal(ui.button('确认导入运营数据'), undefined);
    assert.equal(ui.button('预览导入'), undefined);
  } finally { await act(async () => ui.root.unmount()); }
});

test('蚁小二取数使用独立映射，明确确认累计口径后才预览，保存后刷新计划', async context => {
  let reads = 0, bound = false;
  const plan = { accountId: account.id, enabled: false, intervalHours: 24 as const, mapping: { postId: 'id' }, nextRunAt: null, lastAttemptAt: null, lastSuccessAt: null, state: 'idle' as const, message: '已确认字段' };
  context.mock.method(api, 'view', async () => { reads++; return { ...owned(), collectionPlans: bound ? [plan] : [] }; });
  const calls: unknown[] = [];
  context.mock.method(api, 'fetchYixiaoer', async (project, accountId) => { calls.push({ project, accountId }); return { token: 'remote-token', columns: ['remote-id','remote-likes'], suggestedMapping: { postId: 'remote-id', likes: 'remote-likes' }, rowCount: 3, sampleRows: [], coverage: '最近 30 天可取得的作品', observedAt: '2026-10-23T12:00:00Z' }; });
  context.mock.method(api, 'previewYixiaoer', async (project, token, mapping) => { calls.push({ project, token, mapping }); return preview(); });
  context.mock.method(api, 'confirm', async () => { bound = true; return { imported: 1, duplicate: false }; });
  const ui = await mount();
  try {
    assert.equal(ui.button('保存回收设置').disabled, true);
    await act(async () => ui.button('取得当前账号数据').click());
    assert.match(ui.host.textContent!, /已取得 3 行 · 最近 30 天/);
    assert.equal(ui.button('预览蚁小二数据').disabled, true);
    assert.equal(ui.button('预览导入'), undefined);
    const checkbox = ui.host.querySelector<HTMLInputElement>('[aria-label="这些字段是作品累计指标"]')!;
    await act(async () => { checkbox.checked = true; checkbox.dispatchEvent(new Event('click', { bubbles: true })); });
    assert.equal(ui.button('预览蚁小二数据').disabled, false);
    await act(async () => ui.button('预览蚁小二数据').click());
    assert.match(ui.host.querySelector('[aria-label="导入预览"]')!.textContent!, /蚁小二回收/);
    await act(async () => ui.button('确认导入运营数据').click());
    assert.deepEqual(calls, [{ project: 'owned', accountId: 'account' }, { project: 'owned', token: 'remote-token', mapping: { postId: 'remote-id', likes: 'remote-likes' } }]);
    assert.ok(reads >= 2);
    assert.equal(ui.button('保存回收设置').disabled, false);
    assert.match(ui.host.textContent!, /后台不会发布内容/);
  } finally { await act(async () => ui.root.unmount()); }
});

test('定时回收默认关闭且为24小时，保存和立即回收绑定当前账号并显示实际状态', async context => {
  const plan = { accountId: account.id, enabled: false, intervalHours: 24 as const, mapping: { postId: 'id' }, nextRunAt: null, lastAttemptAt: '2026-10-24T00:00:00Z', lastSuccessAt: null, state: 'failed' as const, message: '请重新登录' };
  context.mock.method(api, 'view', async () => ({ ...owned(), collectionPlans: [plan] }));
  const calls: unknown[] = [];
  context.mock.method(api, 'schedule', async (project, input) => { calls.push({ project, input }); return plan; });
  context.mock.method(api, 'collect', async (project, accountId) => { calls.push({ project, accountId }); return { imported: 2, duplicate: false }; });
  const ui = await mount();
  try {
    assert.equal(ui.host.querySelector<HTMLInputElement>('[aria-label="启用定时回收"]')!.checked, false);
    assert.match(ui.host.querySelector('[aria-label="定时回收间隔"]')!.textContent!, /每 24 小时/);
    assert.match(ui.host.textContent!, /回收失败.*请重新登录/);
    await act(async () => ui.button('保存回收设置').click());
    await act(async () => ui.button('立即回收一次').click());
    assert.deepEqual(calls, [{ project: 'owned', input: { accountId: 'account', enabled: false, intervalHours: 24 } }, { project: 'owned', accountId: 'account' }]);
    assert.match(ui.host.textContent!, /本次已回收 2 条反馈/);
  } finally { await act(async () => ui.root.unmount()); }
});

test('蚁小二API请求带累计确认与明确账号，计划设置遵守请求合同', async context => {
  const requests: unknown[] = [];
  context.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => { requests.push({ url, body: JSON.parse(String(init?.body)) }); return new Response('{}', { status: 200 }); });
  await api.fetchYixiaoer('project/one', 'owned-account');
  await api.previewYixiaoer('project/one', 'fetched-token', { postId: 'id' });
  await api.schedule('project/one', { accountId: 'owned-account', enabled: true, intervalHours: 12 });
  await api.collect('project/one', 'owned-account');
  const base = '/api/operations-feedback/projects/project%2Fone';
  assert.deepEqual(requests, [
    { url: base+'/yixiaoer/fetch', body: { accountId: 'owned-account' } },
    { url: base+'/yixiaoer/preview', body: { token: 'fetched-token', mapping: { postId: 'id' }, basis: 'lifetime', confirmedCumulative: true } },
    { url: base+'/schedule', body: { accountId: 'owned-account', enabled: true, intervalHours: 12 } },
    { url: base+'/collect', body: { accountId: 'owned-account' } }
  ]);
});

test('X账号不开放蚁小二回收，旧项目迟到的取数不会写入新项目', async context => {
  context.mock.method(api, 'view', async project => project === 'owned' ? owned() : { ...empty(), accounts: [{ ...account, id: 'x-account', platform: 'x' as const }] });
  let release!: (value: Awaited<ReturnType<typeof api.fetchYixiaoer>>) => void;
  context.mock.method(api, 'fetchYixiaoer', () => new Promise(resolve => { release = resolve; }));
  const ui = await mount();
  try {
    await act(async () => ui.button('取得当前账号数据').click());
    await ui.render('other');
    await act(async () => release({ token: 'old', columns: ['id'], suggestedMapping: { postId: 'id' }, rowCount: 99, sampleRows: [], coverage: '旧项目数据', observedAt: '2026-10-23T00:00:00Z' }));
    assert.equal(ui.button('取得当前账号数据'), undefined);
    assert.doesNotMatch(ui.host.textContent!, /旧项目数据|已取得 99/);
    assert.match(ui.host.textContent!, /请先选择小红书或抖音账号/);
  } finally { await act(async () => ui.root.unmount()); }
});

test('小红书比特取数复用映射和累计确认，切来源立即清空预览且不自动采集', async context => {
  context.mock.method(api, 'view', async () => owned());
  const calls: unknown[] = [];
  context.mock.method(api, 'fetchBitbrowser', async (project: string, id: string) => { calls.push(['fetch',project,id]); return { source: 'bitbrowser' as const, token: 'bit-token', columns: ['note','like'], suggestedMapping: { postId: 'note', likes: 'like' }, rowCount: 2, sampleRows: [], coverage: '本人账号可见作品', observedAt: '2026-10-28T00:00:00Z' }; });
  context.mock.method(api, 'previewBitbrowser', async (project: string, token: string, mapping: Parameters<typeof api.previewBitbrowser>[2]) => { calls.push(['preview',project,token,mapping]); return { ...preview(), source: 'bitbrowser' as const }; });
  context.mock.method(api, 'fetchYixiaoer', async () => { throw new Error('没有点击蚁小二取数'); });
  const ui = await mount();
  try {
    await selectAnalytics(ui,'取数来源','bitbrowser'); assert.deepEqual(calls, []);
    assert.match(ui.host.textContent!, /设置 → 发布账号/);
    await act(async () => ui.button('取得当前账号数据').click());
    assert.equal(ui.button('预览比特浏览器数据').disabled, true);
    const checkbox = ui.host.querySelector<HTMLInputElement>('[aria-label="这些字段是作品累计指标"]')!;
    await act(async () => { checkbox.checked = true; checkbox.dispatchEvent(new Event('click', { bubbles: true })); });
    await act(async () => ui.button('预览比特浏览器数据').click());
    assert.match(ui.host.querySelector('[aria-label="导入预览"]')!.textContent!, /比特浏览器回收/);
    await selectAnalytics(ui,'取数来源','yixiaoer');
    assert.equal(ui.host.querySelector('[aria-label="导入预览"]'), null); assert.equal(ui.button('确认导入运营数据'), undefined);
    assert.deepEqual(calls, [['fetch','owned','account'],['preview','owned','bit-token',{postId:'note',likes:'like'}]]);
  } finally { await act(async () => ui.root.unmount()); }
});

test('返回错误来源的比特预览拒绝展示，迟到的旧来源批次不串入新选择', async context => {
  context.mock.method(api, 'view', async () => owned());
  const batch = { source: 'bitbrowser' as const, token: 'bit-token', columns: ['id'], suggestedMapping: { postId: 'id' }, rowCount: 4, sampleRows: [], coverage: '比特批次', observedAt: '2026-10-28T00:00:00Z' };
  let release!: (value: typeof batch) => void, slow = false;
  context.mock.method(api, 'fetchBitbrowser', async () => slow ? new Promise<typeof batch>(resolve => { release = resolve; }) : batch);
  context.mock.method(api, 'previewBitbrowser', async () => ({ ...preview(), source: 'yixiaoer' }) as unknown as Awaited<ReturnType<typeof api.previewBitbrowser>>);
  const ui = await mount();
  try {
    await selectAnalytics(ui,'取数来源','bitbrowser'); await act(async () => ui.button('取得当前账号数据').click());
    const checkbox = ui.host.querySelector<HTMLInputElement>('[aria-label="这些字段是作品累计指标"]')!;
    await act(async () => { checkbox.checked = true; checkbox.dispatchEvent(new Event('click', { bubbles: true })); });
    await act(async () => ui.button('预览比特浏览器数据').click());
    assert.match(ui.host.textContent!, /预览来源与当前取数来源不符/); assert.equal(ui.host.querySelector('[aria-label="导入预览"]'), null);
    slow = true; await act(async () => ui.button('取得当前账号数据').click());
    await selectAnalytics(ui,'取数来源','yixiaoer'); await act(async () => release(batch));
    assert.doesNotMatch(ui.host.textContent!, /已取得 4 行/); assert.equal(ui.button('预览比特浏览器数据'), undefined);
  } finally { await act(async () => ui.root.unmount()); }
});

test('切回项目即显本地缓存，后台读取慢或失败时保留旧数据且不等待平台趋势', async context => {
  let reject!: (error: Error) => void, slow = false, platformReads = 0;
  context.mock.method(api,'view',async (project: string) => project === 'owned' ? slow ? new Promise<FeedbackView>((_resolve, fail) => { reject = fail; }) : owned() : { ...empty(), accounts: [{ ...account, id: 'other', name: '其他账号' }] });
  context.mock.method(api,'platformTrend',async () => { platformReads++; throw new Error('平台历史不应自动读取'); });
  const ui = await mount();
  try {
    await ui.render('other'); slow = true; await ui.render('owned');
    assert.match(ui.host.textContent!, /本人测试号/); assert.match(ui.host.textContent!, /先显示上次本地数据/); assert.equal(platformReads, 0);
    await act(async () => reject(new Error('本地繁忙')));
    assert.match(ui.host.textContent!, /仍显示上次本地数据：本地繁忙/); assert.match(ui.host.textContent!, /本人测试号/); assert.equal(ui.button('刷新').disabled, false);
  } finally { await act(async () => ui.root.unmount()); }
});

test('首次无缓存读取超时结束loading并可重试，不永久停留在正在读取', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] }); let reads = 0;
  context.mock.method(api,'view',() => ++reads === 1 ? new Promise<FeedbackView>(() => {}) : Promise.resolve(owned()));
  const ui = await mount('timeout-project');
  try {
    assert.match(ui.host.textContent!, /正在读取运营数据/);
    await act(async () => context.mock.timers.tick(10_001));
    assert.doesNotMatch(ui.host.textContent!, /正在读取运营数据/); assert.match(ui.host.textContent!, /超时/); assert.equal(ui.button('刷新').disabled, false);
    await act(async () => ui.button('刷新').click()); assert.match(ui.host.textContent!, /本人测试号/);
  } finally { await act(async () => ui.root.unmount()); context.mock.timers.reset(); }
});

test('比特API请求不携带账号配置，只发送当前账号与累计确认', async context => {
  const requests: unknown[] = [];
  context.mock.method(globalThis,'fetch',async (url: unknown,init?: RequestInit) => { requests.push({url,body:JSON.parse(String(init?.body))}); return new Response('{}'); });
  await api.fetchBitbrowser('project/one','owned'); await api.previewBitbrowser('project/one','bit-token',{postId:'note'});
  assert.deepEqual(requests,[{url:'/api/operations-feedback/projects/project%2Fone/bitbrowser/fetch',body:{accountId:'owned'}},{url:'/api/operations-feedback/projects/project%2Fone/bitbrowser/preview',body:{token:'bit-token',mapping:{postId:'note'},basis:'lifetime',confirmedCumulative:true}}]);
});

test('本地view请求8秒后主动取消并返回可重试的明确超时', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] }); let signal: AbortSignal | null | undefined;
  context.mock.method(globalThis,'fetch',async (_url: unknown,init?: RequestInit) => { signal = init?.signal; return new Promise<Response>(() => {}); });
  try {
    const rejected = assert.rejects(api.view('isolated-timeout'), /读取超时，请重试/);
    context.mock.timers.tick(8_001); await rejected; assert.equal(signal?.aborted, true);
  } finally { context.mock.timers.reset(); }
});

test('取数来源 A→B→A 后旧A批次永久失效，不覆盖更快的新A批次', async context => {
  context.mock.method(api,'view',async () => owned());
  const batch = (token: string, rows: number) => ({ token, columns: ['id'], suggestedMapping: { postId: 'id' }, rowCount: rows, sampleRows: [], coverage: token, observedAt: '2026-10-28T00:00:00Z' });
  let release!: (value: ReturnType<typeof batch>) => void, reads = 0;
  context.mock.method(api,'fetchYixiaoer',() => ++reads === 1 ? new Promise<ReturnType<typeof batch>>(resolve => { release = resolve; }) : Promise.resolve(batch('新A批次',2)));
  const ui = await mount();
  try {
    await act(async () => ui.button('取得当前账号数据').click());
    await selectAnalytics(ui,'取数来源','bitbrowser'); await selectAnalytics(ui,'取数来源','yixiaoer');
    await act(async () => ui.button('取得当前账号数据').click());
    assert.match(ui.host.textContent!, /已取得 2 行.*新A批次/);
    await act(async () => release(batch('旧A批次',99)));
    assert.match(ui.host.textContent!, /已取得 2 行.*新A批次/); assert.doesNotMatch(ui.host.textContent!, /旧A批次|已取得 99/);
  } finally { await act(async () => ui.root.unmount()); }
});

test('预览来源 A→B→A 后旧预览不会替换当前新预览', async context => {
  context.mock.method(api,'view',async () => owned());
  context.mock.method(api,'fetchYixiaoer',async () => ({ token:'batch',columns:['id'],suggestedMapping:{postId:'id'},rowCount:1,sampleRows:[],coverage:'测试范围',observedAt:'2026-10-28T00:00:00Z' }));
  let release!: (value: FeedbackPreview) => void, reads = 0;
  const currentPreview = { ...preview(), token:'new-preview', rows:[{...preview().rows[0]!,title:'新A预览作品'}] };
  context.mock.method(api,'previewYixiaoer',() => ++reads === 1 ? new Promise<FeedbackPreview>(resolve => { release = resolve; }) : Promise.resolve(currentPreview));
  const ui = await mount();
  const fetchAndCheck = async () => {
    await act(async () => ui.button('取得当前账号数据').click());
    const checkbox=ui.host.querySelector<HTMLInputElement>('[aria-label="这些字段是作品累计指标"]')!;
    await act(async () => { checkbox.checked=true; checkbox.dispatchEvent(new Event('click',{bubbles:true})); });
  };
  try {
    await fetchAndCheck(); await act(async () => ui.button('预览蚁小二数据').click());
    await selectAnalytics(ui,'取数来源','bitbrowser'); await selectAnalytics(ui,'取数来源','yixiaoer');
    await fetchAndCheck(); await act(async () => ui.button('预览蚁小二数据').click());
    assert.match(ui.host.querySelector('[aria-label="导入预览"]')!.textContent!, /新A预览作品/);
    await act(async () => release({ ...preview(),token:'old-preview',rows:[{...preview().rows[0]!,title:'旧A预览作品'}] }));
    assert.match(ui.host.querySelector('[aria-label="导入预览"]')!.textContent!, /新A预览作品/); assert.doesNotMatch(ui.host.textContent!, /旧A预览作品/);
  } finally { await act(async () => ui.root.unmount()); }
});

test('确认导入 A→B→A 的迟到旧结果不能清空新预览、覆盖通知或额外刷新', async context => {
  let viewReads=0,previewReads=0;
  context.mock.method(api,'view',async () => { viewReads++; return owned(); });
  context.mock.method(api,'fetchYixiaoer',async () => ({ token:'batch',columns:['id'],suggestedMapping:{postId:'id'},rowCount:1,sampleRows:[],coverage:'测试范围',observedAt:'2026-10-28T00:00:00Z' }));
  context.mock.method(api,'previewYixiaoer',async () => ({...preview(),token:++previewReads===1?'old-preview':'new-preview'}));
  let release!: (value:{imported:number;duplicate:boolean})=>void;const tokens:string[]=[];
  context.mock.method(api,'confirm',async (_project:string,token:string) => { tokens.push(token); return token==='old-preview'?new Promise<{imported:number;duplicate:boolean}>(resolve=>{release=resolve;}):{imported:1,duplicate:false}; });
  const ui=await mount();
  const prepare=async()=>{await act(async()=>ui.button('取得当前账号数据').click());const check=ui.host.querySelector<HTMLInputElement>('[aria-label="这些字段是作品累计指标"]')!;await act(async()=>{check.checked=true;check.dispatchEvent(new Event('click',{bubbles:true}));});await act(async()=>ui.button('预览蚁小二数据').click());};
  try{
    await prepare();await act(async()=>ui.button('确认导入运营数据').click());
    await selectAnalytics(ui,'取数来源','bitbrowser');await selectAnalytics(ui,'取数来源','yixiaoer');await prepare();
    await act(async()=>release({imported:99,duplicate:false}));
    assert.ok(ui.host.querySelector('[aria-label="导入预览"]'));assert.doesNotMatch(ui.host.textContent!,/已保存 99/);assert.equal(viewReads,1);
    await act(async()=>ui.button('确认导入运营数据').click());
    assert.deepEqual(tokens,['old-preview','new-preview']);assert.match(ui.host.textContent!,/已保存 1 条反馈/);assert.equal(viewReads,2);
  }finally{await act(async()=>ui.root.unmount());}
});

test('新导入触发读取后，较晚的导入前本地view既不能覆盖页面也不能污染缓存',async context=>{
  let reads=0,release!:(value:FeedbackView)=>void;
  const fresh={...owned(),accounts:[{...account,name:'确认后新账号名'}]};
  context.mock.method(api,'view',()=>++reads===2?new Promise<FeedbackView>(resolve=>{release=resolve;}):Promise.resolve(reads===1?owned():fresh));
  context.mock.method(api,'fetchYixiaoer',async()=>({token:'batch',columns:['id'],suggestedMapping:{postId:'id'},rowCount:1,sampleRows:[],coverage:'测试范围',observedAt:'2026-10-28T00:00:00Z'}));
  context.mock.method(api,'previewYixiaoer',async()=>preview());context.mock.method(api,'confirm',async()=>({imported:1,duplicate:false}));
  const ui=await mount();
  try{
    await act(async()=>ui.button('取得当前账号数据').click());const check=ui.host.querySelector<HTMLInputElement>('[aria-label="这些字段是作品累计指标"]')!;
    await act(async()=>{check.checked=true;check.dispatchEvent(new Event('click',{bubbles:true}));});await act(async()=>ui.button('预览蚁小二数据').click());
    await act(async()=>ui.button('刷新').click());await act(async()=>ui.button('确认导入运营数据').click());
    assert.match(ui.host.textContent!,/确认后新账号名/);assert.equal(reads,3);
    await act(async()=>release({...owned(),accounts:[{...account,name:'导入前旧账号名'}]}));
    assert.match(ui.host.textContent!,/确认后新账号名/);assert.doesNotMatch(ui.host.textContent!,/导入前旧账号名/);
    assert.equal(operationsFeedbackViewCache.peek('owned')?.accounts[0]?.name,'确认后新账号名');
  }finally{await act(async()=>ui.root.unmount());}
});

test('旧确认在切换项目后成功仍使来源缓存失效，重读和重新打开可见新记录且不污染当前页',async context=>{
  let committed=false,reads=0,release!:(value:{imported:number;duplicate:boolean})=>void;
  const updated={...owned(),accounts:[{...account,name:'导入后来源项目新记录'}]};
  context.mock.method(api,'view',async(project:string)=>{if(project==='owned'){reads++;return committed?updated:owned();}return {...empty(),accounts:[{...account,id:'other',name:'当前乙项目账号'}]};});
  context.mock.method(api,'fetchYixiaoer',async()=>({token:'batch',columns:['id'],suggestedMapping:{postId:'id'},rowCount:1,sampleRows:[],coverage:'测试范围',observedAt:'2026-10-28T00:00:00Z'}));
  context.mock.method(api,'previewYixiaoer',async()=>preview());
  context.mock.method(api,'confirm',()=>new Promise<{imported:number;duplicate:boolean}>(resolve=>{release=resolve;}));
  const ui=await mount();
  try{
    await act(async()=>ui.button('取得当前账号数据').click());const check=ui.host.querySelector<HTMLInputElement>('[aria-label="这些字段是作品累计指标"]')!;
    await act(async()=>{check.checked=true;check.dispatchEvent(new Event('click',{bubbles:true}));});await act(async()=>ui.button('预览蚁小二数据').click());
    await act(async()=>ui.button('确认导入运营数据').click());await ui.render('other');
    committed=true;await act(async()=>release({imported:1,duplicate:false}));
    assert.match(ui.host.textContent!,/当前乙项目账号/);assert.doesNotMatch(ui.host.textContent!,/已保存 1 条反馈|导入后来源项目新记录/);assert.equal(reads,1);
    const refreshed=await operationsFeedbackViewCache.read('owned');assert.equal(refreshed.accounts[0]?.name,'导入后来源项目新记录');assert.equal(reads,2);
    await ui.render('owned');assert.match(ui.host.textContent!,/导入后来源项目新记录/);
  }finally{await act(async()=>ui.root.unmount());}
});

function analyticsFixture(): FeedbackView {
  const accounts = [account,{...account,id:'douyin',platform:'douyin' as const,name:'抖音测试号'},{...account,id:'x',platform:'x' as const,name:'X测试号'}];
  const snap = (id: string, publicationId: string, views: number|null, likes: number, observedAt: string, exact=true, basis: 'lifetime'|'period'='lifetime') => ({ id,publicationId,observedAt,importedAt:observedAt,basis,periodStart:basis==='period'?'2026-10-01T00:00:00Z':null,periodEnd:basis==='period'?'2026-10-02T00:00:00Z':null,metrics:{...metrics,views:{value:views,raw:views===null?null:String(views),exact,status:views===null?'not_provided' as const:'available' as const},likes:{value:likes,raw:String(likes),exact:true,status:'available' as const}},source:{kind:'file' as const,fileName:'已确认反馈.csv',digest:id} });
  const before=snap('a-before','a',100,2,'2026-10-22T00:00:00Z'),current=snap('a-now','a',200,10,'2026-10-23T00:00:00Z'),period=snap('a-period','a',20,1,'2026-10-23T01:00:00Z',true,'period');
  const make = (id: string, title: string, accountId: string, topic: string, publishedAt: string|null, latest: ReturnType<typeof snap>, history=[latest]) => ({id,accountId,platformPostId:id,title,url:null,publishedAt,topic,createdAt:'2026-10-20T00:00:00Z',latest,history});
  return {...empty(),accounts,publications:[
    make('a','AI检索案例','account','AI实操','2026-10-20T01:00:00Z',current,[before,current,period]),
    make('b','手写工作流','account','工作流','2026-10-21T12:00:00Z',snap('b-now','b',50,20,'2026-10-23T00:00:00Z',false)),
    make('unknown','未补充时间作品','account','',null,snap('u-now','unknown',null,5,'2026-10-23T00:00:00Z')),
    make('d','AI抖音案例','douyin','AI实操','2026-10-20T02:00:00Z',snap('d-now','d',80,3,'2026-10-23T00:00:00Z')),
    make('x-post','X浏览案例','x','工作流','2026-10-22T01:00:00Z',snap('x-now','x-post',60,4,'2026-10-23T00:00:00Z'))
  ],snapshotCount:7};
}
async function selectAnalytics(ui: Awaited<ReturnType<typeof mount>>, label: string, value: string) {
  await act(async()=>ui.host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());
  const option=document.querySelector<HTMLButtonElement>(`[role="dialog"][aria-label="选择${label}"] [role="option"][data-value="${value}"]`)!;
  assert.ok(option,`${label} option ${value}`);
  await act(async()=>option.click());
}
const analyticsTitles = (host: HTMLElement) => [...host.querySelectorAll('[aria-label="单篇统计列表"] tbody tr td:first-child button')].map(node=>node.textContent);

test('作品日期错误与修正不会卸载独立账号趋势或丢失已读取曲线',async context=>{
  context.mock.method(api,'view',async()=>analyticsFixture());let reads=0;
  context.mock.method(api,'platformTrend',async()=>{reads++;return {startDate:'2026-10-19',endDate:'2026-10-25',observedAt:'2026-10-26T00:00:00Z',accounts:[{id:'a',name:'甲'}],points:[{date:'2026-10-19',views:8,likes:0,saves:0,comments:0,followers:0,publications:0}]};});
  const ui=await mount();try{
    await act(async()=>ui.button('读取平台历史').click());
    const trend=ui.host.querySelector('[aria-label="平台账号趋势"]');
    assert.ok(ui.host.querySelector('[aria-label="浏览量平台日趋势"]'));
    await ui.input('统计发布起始日','2026-10-25');await ui.input('统计发布结束日','2026-10-20');
    assert.strictEqual(ui.host.querySelector('[aria-label="平台账号趋势"]'),trend);
    assert.ok(ui.host.querySelector('[aria-label="浏览量平台日趋势"]'));
    await ui.input('统计发布结束日','2026-10-26');
    assert.strictEqual(ui.host.querySelector('[aria-label="平台账号趋势"]'),trend);
    assert.ok(ui.host.querySelector('[aria-label="浏览量平台日趋势"]'));assert.equal(reads,1);
  }finally{await act(async()=>ui.root.unmount());}
});

test('看板按平台展示图表，账号筛选同步概况、排名与作品明细，标题搜索只影响明细', async context => {
  context.mock.method(api,'view',async()=>analyticsFixture());
  const ui=await mount();
  try {
    assert.equal(ui.host.querySelectorAll('[aria-label="运营看板"] [data-platform]').length, 3);
    await selectAnalytics(ui,'统计账号','douyin');
    const dashboard=ui.host.querySelector('[aria-label="运营看板"]')!;
    assert.equal(dashboard.querySelectorAll('[data-platform]').length,1);
    assert.match(dashboard.textContent!,/AI抖音案例/);
    assert.doesNotMatch(dashboard.textContent!,/AI检索案例/);
    assert.deepEqual(analyticsTitles(ui.host),['AI抖音案例']);
    await ui.input('统计标题关键字','不存在');
    assert.equal(analyticsTitles(ui.host).length,0);
    assert.match(dashboard.textContent!,/AI抖音案例/);
    assert.ok(dashboard.querySelector('[aria-label="发布数量趋势"]'));
    assert.ok(dashboard.querySelector('[aria-label="选题运营"]'));
    assert.ok(dashboard.querySelector('[aria-label="账号对比"]'));
    assert.match(dashboard.querySelector('[aria-label="表现趋势"]')!.textContent!,/历史数据不足/);
    assert.ok(dashboard.querySelector('[aria-label="内容表现散点图"]'));
  } finally { await act(async()=>ui.root.unmount()); }
});

test('统计默认按单篇浏览量倒序，指标切换、账号选题与标题筛选使用真实样本', async context=>{
  context.mock.method(api,'view',async()=>analyticsFixture());
  const ui=await mount();
  try {
    assert.deepEqual(analyticsTitles(ui.host),['AI检索案例','AI抖音案例','X浏览案例','手写工作流','未补充时间作品']);
    const coverage=ui.host.querySelector('[aria-label="指标覆盖统计"]')!.textContent!;
    assert.match(coverage,/浏览量/);assert.match(coverage,/播放量/);assert.match(coverage,/缺失 1 篇/);assert.match(coverage,/约 250/);
    await selectAnalytics(ui,'统计平台','xhs');
    assert.deepEqual(analyticsTitles(ui.host),['AI检索案例','手写工作流','未补充时间作品']);
    await selectAnalytics(ui,'统计指标','likes');
    assert.deepEqual(analyticsTitles(ui.host),['手写工作流','AI检索案例','未补充时间作品']);
    await selectAnalytics(ui,'统计排序','asc');
    assert.deepEqual(analyticsTitles(ui.host),['未补充时间作品','AI检索案例','手写工作流']);
    await selectAnalytics(ui,'统计选题','AI实操');
    assert.deepEqual(analyticsTitles(ui.host),['AI检索案例']);
    await selectAnalytics(ui,'统计选题','');
    await ui.input('统计标题关键字','手写');
    assert.deepEqual(analyticsTitles(ui.host),['手写工作流']);
    await ui.input('统计标题关键字','');
    await selectAnalytics(ui,'统计平台','all');
    await selectAnalytics(ui,'统计账号','douyin');
    assert.deepEqual(analyticsTitles(ui.host),['AI抖音案例']);
  } finally {await act(async()=>ui.root.unmount());}
});

test('统计提供选题、发布日期和时段分组，未知单列，非法日期不会崩溃或静默忽略', async context=>{
  context.mock.method(api,'view',async()=>analyticsFixture());
  const ui=await mount();
  try {
    await selectAnalytics(ui,'统计分组','topics');
    assert.match(ui.host.querySelector('[aria-label="分组统计表"]')!.textContent!,/未标记选题/);
    await selectAnalytics(ui,'统计分组','publishDates');
    assert.match(ui.host.querySelector('[aria-label="分组统计表"]')!.textContent!,/2026-10-20/);
    assert.match(ui.host.querySelector('[aria-label="分组统计表"]')!.textContent!,/未知/);
    await selectAnalytics(ui,'统计分组','publishHours');
    assert.match(ui.host.querySelector('[aria-label="分组统计表"]')!.textContent!,/09/);
    await ui.input('统计发布起始日','2026-10-22');
    await ui.input('统计发布结束日','2026-10-20');
    assert.equal(ui.host.querySelector('[aria-label="单篇统计列表"]'),null);
    assert.match(ui.host.querySelector('[aria-label="统计分析"]')!.textContent!,/开始|起始/);
    await ui.input('统计发布起始日','2026-10-20');
    assert.deepEqual(analyticsTitles(ui.host),['AI检索案例','AI抖音案例']);
    assert.match(ui.host.querySelector('[aria-label="统计分析"]')!.textContent!,/排除 1 篇发布时间未知/);
  } finally {await act(async()=>ui.root.unmount());}
});

test('单篇统计历史随指标切换，累计与期间分开，元信息北京时间提交并刷新', async context=>{
  let view=analyticsFixture(),reads=0;
  context.mock.method(api,'view',async()=>{reads++;return view;});
  const updates: unknown[]=[];
  context.mock.method(api,'updateMetadata',async(project,id,input)=>{updates.push({project,id,input});view={...view,publications:view.publications.map(p=>p.id===id?{...p,...input}:p)};return view.publications.find(p=>p.id===id)!;});
  const ui=await mount();
  try {
    await act(async()=>ui.button('AI检索案例').click());
    assert.match(ui.host.querySelector('[aria-label="单篇统计详情"]')!.textContent!,/最新累计：200 · 可比增长：\+100/);
    assert.equal(ui.host.querySelectorAll('[aria-label="累计历史序列"] tbody tr').length,2);
    await selectAnalytics(ui,'统计指标','likes');
    assert.match(ui.host.querySelector('[aria-label="单篇统计详情"]')!.textContent!,/最新累计：10 · 可比增长：\+8/);
    assert.match(ui.host.querySelector('[aria-label="单篇统计详情"]')!.textContent!,/期间历史/);
    await ui.input('编辑作品选题','');
    await ui.input('编辑作品发布时间','2026-10-24T09:30');
    await act(async()=>ui.host.querySelector('[aria-label="编辑作品信息"]')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
    assert.deepEqual(updates,[{project:'owned',id:'a',input:{topic:'',publishedAt:'2026-10-24T01:30:00.000Z'}}]);
    assert.ok(reads>=2);
    assert.match(ui.host.querySelector('[aria-label="单篇统计列表"]')!.textContent!,/未标记选题/);
  } finally {await act(async()=>ui.root.unmount());}
});

test('元信息API保留清空值且编码项目和作品编号',async context=>{
  let captured: unknown;
  context.mock.method(globalThis,'fetch',async(url:unknown,init?:RequestInit)=>{captured={url,method:init?.method,body:JSON.parse(String(init?.body))};return new Response('{}',{status:200});});
  await api.updateMetadata('project/one','post/one',{topic:'',publishedAt:null});
  assert.deepEqual(captured,{url:'/api/operations-feedback/projects/project%2Fone/publications/post%2Fone/metadata',method:'POST',body:{topic:'',publishedAt:null}});
});

test('旧项目迟到的作品信息保存不会刷新或污染新项目统计',async context=>{
  const reads:string[]=[];
  context.mock.method(api,'view',async(project:string)=>{reads.push(project);return project==='owned'?analyticsFixture():{...empty(),accounts:[{...account,id:'other',name:'新项目账号'}]};});
  let release!: (value: Awaited<ReturnType<typeof api.updateMetadata>>) => void;
  context.mock.method(api,'updateMetadata',()=>new Promise(resolve=>{release=resolve;}));
  const ui=await mount();
  try {
    await act(async()=>ui.button('AI检索案例').click());await ui.input('编辑作品选题','新选题');
    await act(async()=>ui.host.querySelector('[aria-label="编辑作品信息"]')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
    await ui.render('other');const before=reads.length;
    await act(async()=>release(analyticsFixture().publications[0]));
    assert.equal(reads.length,before);
    assert.match(ui.host.textContent!,/新项目账号/);
    assert.doesNotMatch(ui.host.querySelector('[aria-label="统计分析"]')!.textContent!,/AI检索案例|作品信息已保存|新选题/);
  } finally {await act(async()=>ui.root.unmount());}
});

test('271篇作品按30篇分页，翻页不遗漏，筛选和切指标回第一页，旧概览默认折叠',async context=>{
  const base=analyticsFixture(),template=base.publications[0];
  const publications=Array.from({length:271},(_,index)=>{
    const id=`bulk-${index+1}`,snapshot={...template.latest!,id:`snapshot-${index+1}`,publicationId:id,metrics:{...template.latest!.metrics,views:{value:index+1,raw:String(index+1),exact:true,status:'available' as const}}};
    return {...template,id,platformPostId:id,title:`批量作品${String(index+1).padStart(3,'0')}`,latest:snapshot,history:[snapshot]};
  });
  context.mock.method(api,'view',async()=>({...empty(),accounts:[account],publications,snapshotCount:271}));
  const ui=await mount();
  try {
    const overview=ui.host.querySelector('[aria-label="账号数据总览"] details')!;
    assert.equal(overview.hasAttribute('open'),false);
    assert.match(ui.host.querySelector('[aria-label="统计分页"]')!.textContent!,/共 271 篇 · 第 1／10 页 · 每页 30 篇/);
    assert.equal(analyticsTitles(ui.host).length,30);assert.equal(analyticsTitles(ui.host)[0],'批量作品271');
    assert.equal(ui.button('上一页').disabled,true);
    const seen=new Set(analyticsTitles(ui.host));
    const scroll=ui.host.querySelector<HTMLElement>('[aria-label="单篇统计列表"]')!.parentElement!;scroll.scrollTop=200;
    await act(async()=>ui.button('下一页').click());
    assert.equal(scroll.scrollTop,0);assert.equal(analyticsTitles(ui.host)[0],'批量作品241');
    analyticsTitles(ui.host).forEach(title=>seen.add(title));
    while(!ui.button('下一页').disabled){await act(async()=>ui.button('下一页').click());analyticsTitles(ui.host).forEach(title=>seen.add(title));}
    assert.equal(seen.size,271);assert.deepEqual(analyticsTitles(ui.host),['批量作品001']);
    assert.match(ui.host.querySelector('[aria-label="统计分页"]')!.textContent!,/第 10／10 页/);
    await selectAnalytics(ui,'统计指标','likes');
    assert.match(ui.host.querySelector('[aria-label="统计分页"]')!.textContent!,/第 1／10 页/);assert.equal(analyticsTitles(ui.host).length,30);
    await act(async()=>ui.button('下一页').click());
    await ui.input('统计标题关键字','批量作品001');
    assert.match(ui.host.querySelector('[aria-label="统计分页"]')!.textContent!,/共 1 篇 · 第 1／1 页/);
    assert.deepEqual(analyticsTitles(ui.host),['批量作品001']);assert.equal(ui.button('下一页').disabled,true);
  } finally {await act(async()=>ui.root.unmount());}
});
