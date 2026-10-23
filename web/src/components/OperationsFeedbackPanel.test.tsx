import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { parseHTML } from 'linkedom';
import { operationsFeedbackApi as api } from '../lib/operations-feedback-api.js';
import type { FeedbackView, FeedbackPreview } from '../../../packages/core/src/operations-feedback.js';
import type { Metrics } from '../../../packages/core/src/operations-feedback-import.js';
import { METRIC_KEYS } from '../../../packages/core/src/operations-feedback-import.js';

const empty = (): FeedbackView => ({ accounts: [], publications: [], summaries: [], snapshotCount: 0, collectionPlans: [] });
const account = { id: 'account', name: '本人测试号', platform: 'xhs' as const, platformAccountId: 'owned', createdAt: '2026-10-23T00:00:00Z' };
const owned = (): FeedbackView => ({ ...empty(), accounts: [account] });
const metrics = Object.fromEntries(METRIC_KEYS.map(key => [key, { value: key === 'likes' ? 0 : null, raw: key === 'likes' ? '0' : null, exact: true, status: key === 'likes' ? 'available' : 'not_provided' }])) as Metrics;
const preview = (): FeedbackPreview => ({ token: 'preview-owned', accountId: account.id, expiresAt: '2026-10-24T00:00:00Z', duplicate: false, fileName: '反馈.csv', digest: 'fixture', observedAt: '2026-10-23T12:00:00Z', basis: 'lifetime', periodStart: null, periodEnd: null, columns: ['id', 'likes'], mapping: { postId: 'id', likes: 'likes' }, rows: [{ platformPostId: '100', title: '已发布作品', url: null, publishedAt: null, metrics }] });

async function mount(projectId = 'owned') {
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
    assert.equal(ui.button('确认导入当前项目'), undefined);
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
    await act(async () => ui.button('确认导入当前项目').click());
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
    assert.equal(ui.button('确认导入当前项目'), undefined);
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
    await act(async () => ui.button('确认导入当前项目').click());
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
