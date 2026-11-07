import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { PublishingWorkspacePanel, PublishingAccountSettings } from './PublishingWorkspacePanel.js';
import { assistanceApi } from '../lib/publishing-assistance-api.js';
import { publishingWorkspaceApi as api, type PublishingWorkspaceView } from '../lib/publishing-workspace-api.js';
import { getWorkbenchApi } from '../lib/workbench-api.js';

function sample(projectId: string, status: PublishingWorkspaceView['tasks'][number]['status'] = 'draft'): PublishingWorkspaceView {
  return { version: 1, projectId, projectRoot: '/tmp/project', revision: 1, schedulerRunning: false, accountStates: [],
    bindings: [{ id: 'b1', name: '测试账号', platform: 'xiaohongshu', channel: 'bitbrowser', accountId: 'real-id', connectionId: 'window-id', enabled: true }],
    tasks: [{ id: 't1', bindingId: 'b1', digest: 'digest', scheduledAt: '2026-01-01T12:00:00+08:00', status, updatedAt: '2026-01-01T00:00:00Z', task: { schemaVersion: 1, taskId: 't1', platform: 'xiaohongshu', channel: 'bitbrowser', profileId: 'window-id', accountId: 'real-id', title: `${projectId}任务`, content: '待发布正文', images: ['/tmp/project/a.png'] } }] };
}

function preparedSample(): PublishingWorkspaceView {
  const state = sample('p1', 'prepared'), item = state.tasks[0]!;
  item.record = { schemaVersion: 1, task: item.task, digest: item.digest, imageHashes: ['a'.repeat(64)], status: 'prepared', updatedAt: item.updatedAt, preview: { accountId: item.task.accountId, title: item.task.title, content: item.task.content, imageCount: 1, imageKeys: ['a'.repeat(64)], targetId: 'offline' } };
  return state;
}

function publishedSample(): PublishingWorkspaceView {
  const state = preparedSample(), item = state.tasks[0]!;
  item.status = 'published'; item.record!.status = 'published';
  item.record!.preview!.uploadSnapshot = { directory: '/tmp/project/.publishing/uploads/t1', files: ['/tmp/project/.publishing/uploads/t1/0.png'] };
  return state;
}

function setup() {
  assistanceApi.read = async () => ({ proposals: [] });
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, React, IS_REACT_ACT_ENVIRONMENT: true });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 10, top: 10, bottom: 40, right: 200, height: 30, width: 190, x: 10, y: 10, toJSON: () => ({}) });
  Object.defineProperty(window, 'innerWidth', { value: 1280 });
  Object.defineProperty(window, 'innerHeight', { value: 900 });
  const root = createRoot(document.getElementById('root')!);
  const button = (text: string) => { const match = [...document.querySelectorAll('button')].find(item => item.textContent === text); assert.ok(match, text); return match as HTMLButtonElement; };
  return { root, button };
}

test('失败比特任务原页续填先确认边界，取消零执行，确认携带编号且普通重试仍可用', async () => {
  const original = { ...api }, { root, button } = setup(), calls: { path: string; body: object }[] = [];
  api.read = async () => sample('p1', 'failed');
  api.mutate = async (_id, path, body) => { calls.push({ path, body }); return sample('p1', 'prepared'); };
  try {
    await act(async () => root.render(<PublishingWorkspacePanel projectId="p1" onOpenSettings={() => {}} />));
    await act(async () => button('发布任务').click());
    await act(async () => (document.querySelector('.publishing-workspace__list button') as HTMLButtonElement).click());
    assert.ok(button('重新准备原任务'));
    assert.equal(button('核对并恢复原准备页').disabled, true);
    const input = document.querySelector('form[aria-label="恢复原准备页"] input') as HTMLInputElement;
    await act(async () => { input.value = 'a'.repeat(32); input.dispatchEvent(new window.Event('input', { bubbles: true })); });
    await act(async () => document.querySelector('form[aria-label="恢复原准备页"]')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
    assert.match(document.querySelector('[role="dialog"]')!.textContent!, /保留匹配的图片和文案，仅补空字段，不重复上传图片，不公开提交/);
    await act(async () => button('返回检查').click()); assert.deepEqual(calls, []);
    await act(async () => document.querySelector('form[aria-label="恢复原准备页"]')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
    await act(async () => button('确认继续').click());
    assert.deepEqual(calls, [{ path: '/tasks/t1/retry-preparation', body: { revision: 1, digest: 'digest', target: 'a'.repeat(32) } }]);
  } finally { await act(async () => root.unmount()); Object.assign(api, original); }
});

test('同名后台候选在公开详情待核验、错图或编号不符时不冒认本次发布，完整匹配后才确认', async () => {
  for (const scenario of ['pending', 'mismatch', 'verified', 'wrong-id', 'receipt-match', 'receipt-wrong'] as const) {
    const status = scenario === 'wrong-id' ? 'verified' : scenario === 'receipt-match' || scenario === 'receipt-wrong' ? 'pending' : scenario;
    const original = { ...api }, { root, button } = setup(), state = preparedSample(), item = state.tasks[0]!;
    item.status = 'unknown'; item.record!.status = 'unknown'; item.message = '旧提示：提交失败';
    item.record!.creatorVerification = { status: 'published', source: 'creator-published-list', checkedAt: '2026-10-30T00:00:00Z', accountId: 'real-id', postId: 'a'.repeat(24) };
    item.record!.publicVerification = { status, checkedAt: '2026-10-30T00:00:00Z', postId: (scenario === 'wrong-id' ? 'b' : 'a').repeat(24) };
    item.record!.submissionDiagnostics = [{ code: 'receipt-timeout', at: '2026-10-30T00:00:00Z' }];
    if (scenario === 'receipt-match' || scenario === 'receipt-wrong') {
      item.record!.submissionReceipt = { source: 'observed-create-response', postId: (scenario === 'receipt-match' ? 'a' : 'b').repeat(24), requestId: 'observed-request' };
      item.record!.submissionDiagnostics = [];
    }
    api.read = async () => state;
    try {
      await act(async () => root.render(<PublishingWorkspacePanel projectId="p1" onOpenSettings={() => {}} />));
      await act(async () => button('发布任务').click());
      await act(async () => (document.querySelector('.publishing-workspace__list button') as HTMLButtonElement).click());
      const detail = document.querySelector('.publishing-workspace__detail')!;
      if (!item.record!.submissionReceipt) assert.match(detail.textContent!, /创建回执缺失/);
      else assert.doesNotMatch(detail.textContent!, /创建回执缺失/);
      assert.match(detail.textContent!, /不要重复发布/);
      assert.doesNotMatch(detail.textContent!, /旧提示：提交失败/);
      if (scenario === 'verified') assert.match(detail.textContent!, /后台已发布，公开详情已核验/);
      else if (scenario === 'receipt-match') assert.match(detail.textContent!, /后台已发布，公开详情待核验/);
      else {
        assert.match(detail.textContent!, /找到后台候选，待核对本次内容/);
        assert.match(detail.textContent!, /仅账号、标题和时间匹配/);
        assert.match(detail.textContent!, /提交结果未明/);
        assert.doesNotMatch(detail.textContent!, /后台已发布|后台已确认发布|公开详情已核验/);
      }
      if (status === 'mismatch') assert.match(detail.textContent!, /公开详情与本次任务不匹配/);
      assert.equal([...detail.querySelectorAll('button')].some(x => /重新准备|立即执行|上传并准备/.test(x.textContent!)), false);
    } finally { await act(async () => root.unmount()); Object.assign(api, original); }
  }
});

test('公开网页登录阻塞只说明公开核验状态，不要求创作者重登或提升候选', async () => {
  const original = { ...api }, { root, button } = setup(), state = preparedSample(), item = state.tasks[0]!;
  item.status = 'unknown'; item.record!.status = 'unknown';
  item.record!.creatorVerification = { status: 'published', source: 'creator-published-list', checkedAt: '2026-10-30T00:00:00Z', accountId: 'real-id', postId: 'a'.repeat(24) };
  item.record!.publicVerification = { status: 'login-required', checkedAt: '2026-10-31T00:00:00Z', postId: 'a'.repeat(24) };
  api.read = async () => state;
  try {
    await act(async () => root.render(<PublishingWorkspacePanel projectId="p1" onOpenSettings={() => {}} />));
    await act(async () => button('发布任务').click());
    await act(async () => (document.querySelector('.publishing-workspace__list button') as HTMLButtonElement).click());
    const detail = document.querySelector('.publishing-workspace__detail')!, text = detail.textContent!;
    assert.match(text, /历史网页核验：当时公开网页被登录要求阻塞，不代表发布失败/);
    assert.match(text, /后续内容访问统一使用虚拟手机，创作者中心发布登录另行核对/);
    assert.match(text, /找到后台候选，待核对本次内容/);
    assert.match(text, /提交结果未明/); assert.match(text, /不要重复发布/);
    assert.doesNotMatch(text, /后台已发布|公开详情已核验|请重新登录|创作者中心需要登录/);
    const buttons = [...detail.querySelectorAll('button')].map(x => x.textContent);
    assert.ok(buttons.includes('核验发布结果'));
    assert.equal(buttons.some(label => /登录|重试|重新准备|上传并准备|立即执行/.test(label!)), false);
    assert.equal(item.record!.status, 'unknown'); assert.equal(item.record!.submissionReceipt, undefined);
  } finally { await act(async () => root.unmount()); Object.assign(api, original); }
});

test('虚拟手机可见、受阻和失败只呈现设备证据，保留候选与未知提交状态', async () => {
  for (const scenario of ['visible', 'blocked', 'failed', 'manual-visible'] as const) {
    const status = scenario === 'manual-visible' ? 'visible' : scenario;
    const original = { ...api }, { root, button } = setup(), state = preparedSample(), item = state.tasks[0]!;
    item.status = 'unknown'; item.record!.status = 'unknown';
    item.record!.creatorVerification = { status: 'published', source: 'creator-published-list', checkedAt: '2026-10-30T00:00:00Z', accountId: 'real-id', postId: 'a'.repeat(24) };
    item.record!.mobileVerification = { source: 'native-xhs', requestedPostId: 'a'.repeat(24), status, observedAt: '2026-10-31T00:00:00Z', activity: 'offline.DetailActivity', visibleTexts: status === 'visible' ? ['同名作品标题', '手机页面可见正文'] : [], screens: [{ xmlFile: '/tmp/mobile-evidence/0.xml', pngFile: '/tmp/mobile-evidence/0.png' }], reason: status === 'blocked' ? '手机页面要求验证' : status === 'failed' ? '设备连接中断' : undefined, directory: '/tmp/mobile-evidence' };
    if (scenario === 'manual-visible') item.record!.manualPublication = { postId: 'a'.repeat(24), confirmedAt: item.updatedAt, confirmation: { account: true, content: true, images: true, visibility: true }, originalAutomatic: { status: 'prepared' } };
    api.read = async () => state;
    try {
      await act(async () => root.render(<PublishingWorkspacePanel projectId="p1" onOpenSettings={() => {}} />));
      await act(async () => button('发布任务').click());
      await act(async () => (document.querySelector('.publishing-workspace__list button') as HTMLButtonElement).click());
      const detail = document.querySelector('.publishing-workspace__detail')!, text = detail.textContent!;
      assert.ok(detail.querySelector('[aria-label="虚拟手机详情证据"]'));
      assert.match(text, /本地证据目录：\/tmp\/mobile-evidence/);
      assert.match(text, /找到后台候选，待核对本次内容/); assert.match(text, /提交结果未明/);
      assert.match(text, /不要重复发布/); assert.doesNotMatch(text, /后台已发布|公开详情已核验|请重新登录/);
      if (status === 'visible') {
        assert.match(text, /虚拟手机读到详情界面，作品归属未核验/);
        assert.match(text, /不能证明是本篇作品/);
        assert.match(text, /作者 UID 与原图哈希未完成核验/);
        assert.match(text, /手机页面可见正文/);
      } else assert.match(text, status === 'blocked' ? /虚拟手机详情访问受阻：手机页面要求验证/ : /虚拟手机详情访问未完成：设备连接中断/);
      assert.match(text, /这是打开页面时使用的请求编号，并非从页面读到的作品编号/);
      const buttons = [...detail.querySelectorAll('button')].map(x => x.textContent);
      assert.equal(buttons.some(label => /比特|登录|重试|立即执行|重新准备|上传并准备/.test(label!)), false);
      assert.equal(item.record!.status, 'unknown'); assert.equal(item.record!.submissionReceipt, undefined);
    } finally { await act(async () => root.unmount()); Object.assign(api, original); }
  }
});

test('后台未确认显示具体原因和核验时间，不冒认已发布', async () => {
  const original = { ...api }, { root, button } = setup(), state = preparedSample(), item = state.tasks[0]!;
  item.status = 'unknown'; item.record!.status = 'unknown';
  item.record!.creatorVerification = { status: 'unresolved', source: 'creator-published-list', checkedAt: '2026-10-30T00:00:00Z', accountId: 'real-id', reason: '标题未匹配' };
  api.read = async () => state;
  try {
    await act(async () => root.render(<PublishingWorkspacePanel projectId="p1" onOpenSettings={() => {}} />));
    await act(async () => button('发布任务').click());
    await act(async () => (document.querySelector('.publishing-workspace__list button') as HTMLButtonElement).click());
    const text = document.querySelector('.publishing-workspace__detail')!.textContent!;
    assert.match(text, /标题未匹配/); assert.match(text, /核验时间/); assert.doesNotMatch(text, /后台已发布/);
  } finally { await act(async () => root.unmount()); Object.assign(api, original); }
});

test('上传须经明确确认，打开和关闭弹窗均不上传', async () => {
  const original = { ...api }, { root, button } = setup();
  const calls: string[] = [];
  api.read = async () => sample('p1');
  api.mutate = async (_id, path) => { calls.push(path); return sample('p1'); };
  try {
    await act(async () => root.render(<PublishingWorkspacePanel projectId="p1" onOpenSettings={() => {}} />));
    await act(async () => button('发布任务').click());
    await act(async () => (document.querySelector('.publishing-workspace__list button') as HTMLButtonElement).click());
    await act(async () => button('上传并准备').click());
    assert.ok(document.querySelector('[role="dialog"]'));
    assert.deepEqual(calls, []);
    await act(async () => button('返回检查').click());
    assert.deepEqual(calls, []);
    await act(async () => button('上传并准备').click());
    await act(async () => button('确认继续').click());
    assert.deepEqual(calls, ['/tasks/t1/prepare']);
  } finally { await act(async () => root.unmount()); Object.assign(api, original); }
});

test('结果未明任务仅提供核验，不提供上传、重发、执行或取消', async () => {
  const original = { ...api }, { root, button } = setup();
  api.read = async () => sample('p1', 'unknown');
  try {
    await act(async () => root.render(<PublishingWorkspacePanel projectId="p1" onOpenSettings={() => {}} />));
    await act(async () => button('发布任务').click());
    await act(async () => (document.querySelector('.publishing-workspace__list button') as HTMLButtonElement).click());
    const detail = document.querySelector('.publishing-workspace__detail')!;
    const labels = [...detail.querySelectorAll('button')].map(item => item.textContent);
    assert.deepEqual(labels, ['核验发布结果']);
    assert.equal(detail.querySelector('form[aria-label="修改排期"]'), null);
    assert.match(detail.textContent!, /不要重复发布/);
  } finally { await act(async () => root.unmount()); Object.assign(api, original); }
});

test('修改已授权排期后采用服务端待确认状态，旧发布授权不沿用', async () => {
  const original = { ...api }, { root, button } = setup();
  const calls: Array<{ path: string; body: object }> = [];
  api.read = async () => sample('p1', 'queued');
  api.mutate = async (_project, path, body) => {
    calls.push({ path, body });
    const next = sample('p1', 'prepared');
    next.revision = 2; next.tasks[0]!.scheduledAt = (body as { scheduledAt: string }).scheduledAt;
    return next;
  };
  try {
    await act(async () => root.render(<PublishingWorkspacePanel projectId="p1" onOpenSettings={() => {}} />));
    await act(async () => button('发布任务').click());
    await act(async () => (document.querySelector('.publishing-workspace__list button') as HTMLButtonElement).click());
    assert.ok(button('立即执行'));
    const form = document.querySelector('form[aria-label="修改排期"]')!;
    (form.querySelector('input') as HTMLInputElement).value = '2026-01-02T18:30';
    await act(async () => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
    assert.deepEqual(calls, [{ path: '/tasks/t1/reschedule', body: { revision: 1, scheduledAt: '2026-01-02T18:30:00+08:00' } }]);
    const detail = document.querySelector('.publishing-workspace__detail')!;
    assert.ok(button('确认内容与排期'));
    assert.ok(![...detail.querySelectorAll('button')].some(item => item.textContent === '立即执行'));
    await act(async () => detail.querySelector('img')!.dispatchEvent(new window.Event('load')));
    await act(async () => button('确认内容与排期').click());
    assert.match(document.querySelector('[role="dialog"]')!.textContent!, /2026\/1\/2 18:30:00/);
    assert.equal(calls.length, 1);
  } finally { await act(async () => root.unmount()); Object.assign(api, original); }
});

test('AI 和商业性质必须分别主动选择，明确选否后向服务端提交 false', async () => {
  const original = { ...api }, { root, button } = setup();
  const reviews: unknown[] = [];
  api.read = async () => sample('p1');
  api.mutate = async (_project, _path, body) => { reviews.push((body as { review: unknown }).review); return sample('p1'); };
  async function select(label: string, value: string) {
    await act(async () => (document.querySelector(`[aria-label="${label}"]`) as HTMLButtonElement).click());
    await act(async () => (document.querySelector(`[role="option"][data-value="${value}"]`) as HTMLButtonElement).click());
  }
  try {
    await act(async () => root.render(<PublishingWorkspacePanel projectId="p1" onOpenSettings={() => {}} />));
    await act(async () => button('AI安排').click());
    await select('发布账号', 'b1');
    for (const checkbox of document.querySelectorAll('input[type="checkbox"]')) await act(async () => { (checkbox as HTMLInputElement).checked = true; checkbox.dispatchEvent(new window.Event('click', { bubbles: true })); });
    const form = document.querySelector('form')!;
    assert.equal(button('保存发布任务').disabled, true);
    await act(async () => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
    assert.deepEqual(reviews, []);
    await select('包含 AI 生成内容', 'no');
    assert.equal(button('保存发布任务').disabled, true);
    await act(async () => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
    assert.deepEqual(reviews, []);
    await select('包含商业推广', 'no');
    assert.equal(button('保存发布任务').disabled, false);
    await act(async () => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
    assert.deepEqual(reviews, [{ rightsConfirmed: true, factsConfirmed: true, platformRulesConfirmed: true, aiGenerated: false, commercial: false }]);
  } finally { await act(async () => root.unmount()); Object.assign(api, original); }
});

test('全部图片成功加载才可授权，换任务或内容变化不沿用加载状态与旧确认', async () => {
  const original = { ...api }, { root, button } = setup();
  let state = sample('p1', 'prepared');
  const second = structuredClone(state.tasks[0]!); second.id = 't2'; second.task.title = '第二任务';
  state.tasks.push(second);
  api.read = async () => state;
  const mutations: string[] = [];
  api.mutate = async (_project, path) => { mutations.push(path); return state; };
  const choose = async (index: number) => act(async () => (document.querySelectorAll('.publishing-workspace__list button')[index] as HTMLButtonElement).click());
  try {
    await act(async () => root.render(<PublishingWorkspacePanel projectId="p1" onOpenSettings={() => {}} />));
    await act(async () => button('发布任务').click());
    await choose(0);
    assert.equal(button('确认内容与排期').disabled, true);
    await act(async () => button('确认内容与排期').click());
    assert.equal(document.querySelector('[role="dialog"]'), null);
    await act(async () => document.querySelector('img')!.dispatchEvent(new window.Event('load')));
    assert.equal(button('确认内容与排期').disabled, false);
    await choose(1);
    assert.equal(button('确认内容与排期').disabled, true);
    await act(async () => document.querySelector('img')!.dispatchEvent(new window.Event('load')));
    await act(async () => button('确认内容与排期').click());
    assert.equal(button('确认继续').disabled, false);
    state = structuredClone(state); state.revision++; state.tasks[1]!.digest = 'changed-digest';
    await act(async () => button('刷新').click());
    assert.equal(button('确认继续').disabled, true);
    assert.equal(button('确认内容与排期').disabled, true);
    await act(async () => document.querySelector('img')!.dispatchEvent(new window.Event('load')));
    assert.equal(button('确认内容与排期').disabled, false);
    assert.equal(button('确认继续').disabled, true);
    await act(async () => button('确认继续').click());
    assert.deepEqual(mutations, []);
  } finally { await act(async () => root.unmount()); Object.assign(api, original); }
});

test('切换项目清空旧视图，较晚返回的旧项目请求不会污染新项目', async () => {
  const original = { ...api }, { root, button } = setup();
  let resolveOld!: (value: PublishingWorkspaceView) => void;
  api.read = id => id === 'old' ? new Promise(resolve => { resolveOld = resolve; }) : Promise.resolve(sample(id));
  try {
    await act(async () => root.render(<PublishingWorkspacePanel projectId="old" onOpenSettings={() => {}} />));
    await act(async () => root.render(<PublishingWorkspacePanel projectId="new" onOpenSettings={() => {}} />));
    await act(async () => button('发布任务').click());
    assert.match(document.body.textContent!, /new任务/);
    await act(async () => resolveOld(sample('old')));
    assert.match(document.body.textContent!, /new任务/);
    assert.doesNotMatch(document.body.textContent!, /old任务/);
  } finally { await act(async () => root.unmount()); Object.assign(api, original); }
});

test('读取已保存知发草稿只填入表单，封面前置，不自动上传或创建任务', async () => {
  const original = { ...api }, workbench = getWorkbenchApi();
  const originalDrafts = { list: workbench.listLocalDrafts, read: workbench.readLocalDraft };
  const { root, button } = setup();
  let mutations = 0;
  const saved = { schemaVersion: 1 as const, id: 'd1', projectId: 'p1', artifactId: 'a1', createdAt: '', title: '已存草稿', body: '草稿正文', coverIndex: 1, images: [0, 1].map(index => ({ artifactId: 'a1', imageIndex: index, path: `/tmp/project/${index}.png`, name: `${index}.png` })) };
  api.read = async () => sample('p1'); api.mutate = async () => { mutations++; return sample('p1'); };
  workbench.listLocalDrafts = async () => [saved]; workbench.readLocalDraft = async () => saved;
  try {
    await act(async () => root.render(<PublishingWorkspacePanel projectId="p1" onOpenSettings={() => {}} />));
    await act(async () => button('AI安排').click());
    await act(async () => button('读取已保存知发草稿').click());
    await act(async () => (document.querySelector('[aria-label="已保存知发草稿"]') as HTMLButtonElement).click());
    await act(async () => (document.querySelector('[data-value="d1"]') as HTMLButtonElement).click());
    assert.match(document.querySelector('form')!.textContent!, /草稿正文/);
    const paths = [...document.querySelectorAll('textarea')].map(item => item.value);
    assert.ok(paths.includes('/tmp/project/1.png\n/tmp/project/0.png'));
    assert.equal(mutations, 0);
  } finally { await act(async () => root.unmount()); Object.assign(api, original); workbench.listLocalDrafts = originalDrafts.list; workbench.readLocalDraft = originalDrafts.read; }
});

test('账号保存即用，不显示人工核对及内部恢复控件，连接空密钥明确清除', async () => {
  const original = { ...api }, { root, button } = setup();
  const calls: Array<{ path: string; body: object }> = [];
  api.read = async () => ({ ...sample('p1'), accountStates: [{bindingId:'b1',locked:true,stop:{reason:'旧结果未知',at:'2026-11-02T00:00:00Z'},digest:'old',attempts:[]}], connection: { address: 'http://127.0.0.1:54346', apiKeyConfigured: true, sessionOnly: true } });
  api.mutate = async (_project, path, body) => { calls.push({ path, body }); return sample('p1'); };
  try {
    await act(async () => root.render(<PublishingAccountSettings projectId="p1" onOpenSettings={() => {}} />));
    const password = document.querySelector('input[type="password"]') as HTMLInputElement;
    assert.ok(password); assert.equal(password.value, ''); assert.equal(password.getAttribute('autocomplete') ?? password.getAttribute('autoComplete'), 'off');
    await act(async () => (document.querySelector('form') as HTMLFormElement).dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
    assert.deepEqual(calls, [{ path: '/connection', body: { revision: 1, address: 'http://127.0.0.1:54346', apiKey: null } }]);
    assert.match(document.body.textContent!, /已启用/);
    assert.doesNotMatch(document.body.textContent!, /登录核对|未核对|已核对|账号已暂停|恢复原因|恢复账号占用|解除暂停|恢复项目占用/);
    assert.equal(document.querySelector('[role="dialog"]'), null);
    await act(async () => button('停用').click());
    assert.equal(calls[1]?.path, '/bindings/b1/enabled');
  } finally { await act(async () => root.unmount()); Object.assign(api, original); }
});

test('发布页默认 AI 安排且没有账号管理，AI 草稿只载入核对表单', async () => {
  const original = { ...api }, { root, button } = setup();
  api.read = async () => sample('p1');
  const calls: string[] = [];
  api.mutate = async (_project, path) => { calls.push(path); return sample('p1'); };
  assistanceApi.read = async () => ({ proposals: [
    { id: 'proposal-task', kind: 'task', value: { bindingId: 'b1', title: 'AI安排标题', content: 'AI安排正文', images: ['/tmp/project/a.png'], scheduledAt: '2026-10-28T18:30:00+08:00' }, digest: 'proposal-digest', createdAt: '2026-10-27T12:00:00Z' },
    { id: 'proposal-account', kind: 'account', value: { name: '不应出现在发布页的账号' }, digest: 'account-digest', createdAt: '2026-10-27T12:00:00Z' },
  ] });
  try {
    await act(async () => root.render(<PublishingWorkspacePanel projectId="p1" onOpenSettings={() => {}} />));
    assert.equal(document.querySelector('nav [aria-current="page"]')?.textContent, 'AI安排');
    assert.equal(document.querySelector('form input[type="password"]'), null);
    assert.ok(![...document.querySelectorAll('button')].some(item => item.textContent === '账号管理'));
    assert.doesNotMatch(document.body.textContent!, /不应出现在发布页的账号/);
    await act(async () => button('载入AI草稿').click());
    assert.equal(document.querySelector('details')?.hasAttribute('open'), true);
    assert.ok([...document.querySelectorAll('input')].some(item => item.value === 'AI安排标题'));
    assert.ok([...document.querySelectorAll('textarea')].some(item => item.value === 'AI安排正文'));
    assert.equal((document.querySelector('[aria-label="包含 AI 生成内容"]') as HTMLButtonElement).textContent?.trim(), '请选择');
    assert.equal((document.querySelector('[aria-label="包含商业推广"]') as HTMLButtonElement).textContent?.trim(), '请选择');
    assert.equal(button('保存发布任务').disabled, true);
    assert.deepEqual(calls, []);
  } finally { await act(async () => root.unmount()); Object.assign(api, original); }
});

test('账号设置载入 AI 账号草稿后主动保存，保存后无需登录核对', async () => {
  const original = { ...api }, { root, button } = setup();
  api.read = async () => sample('p1');
  const calls: Array<{ path: string; body: object }> = [];
  api.mutate = async (_project, path, body) => { calls.push({ path, body }); return sample('p1'); };
  assistanceApi.read = async () => ({ proposals: [{ id: 'proposal-account', kind: 'account', value: { name: 'AI账号', channel: 'bitbrowser', accountId: 'platform-uid', connectionId: 'bit-window' }, digest: 'account-digest', createdAt: '2026-10-27T12:00:00Z' }] });
  try {
    await act(async () => root.render(<PublishingAccountSettings projectId="p1" onOpenSettings={() => {}} />));
    await act(async () => button('载入账号草稿').click());
    assert.deepEqual(calls, []);
    await act(async () => document.querySelectorAll('form')[1]!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
    assert.deepEqual(calls, [{ path: '/bindings', body: { revision: 1, name: 'AI账号', channel: 'bitbrowser', accountId: 'platform-uid', connectionId: 'bit-window' } }]);
    assert.equal(calls.length, 1);
    assert.equal(document.querySelector('[role="dialog"]'),null);
    assert.doesNotMatch(document.body.textContent!, /登录核对|未核对/);
  } finally { await act(async () => root.unmount()); Object.assign(api, original); }
});

test('人工提交先主动确认再完整弹窗，取消不登记；pending只核验且人工作品不冒称自动核验', async () => {
  const original = { ...api }, { root, button } = setup();
  let state = preparedSample(); const calls: Array<{ path: string; body: object }> = [];
  api.read = async () => state;
  api.mutate = async (_project, path, body) => {
    calls.push({ path, body }); state = structuredClone(state); state.revision++;
    const item = state.tasks[0]!, record = item.record!;
    if (path.endsWith('/manual-publication')) {
      item.status = 'submitting'; record.status = 'submitting';
      record.manualPublication = { postId: 'a'.repeat(24), confirmedAt: item.updatedAt, confirmation: { account: true, content: true, images: true, visibility: true }, originalAutomatic: { status: 'prepared' } };
      record.evidence = { status: 'pending', taskId: 'a'.repeat(24), source: 'manual-user-confirmation' };
    } else {
      item.status = 'published'; record.status = 'published'; record.evidence = { status: 'published', source: 'manual-user-confirmation', postId: 'a'.repeat(24), url: `https://www.xiaohongshu.com/explore/${'a'.repeat(24)}`, accountId: item.task.accountId, title: item.task.title, content: item.task.content, imageCount: 1, imagesConfirmedByUser: true, visibilityConfirmedByUser: true };
    }
    return state;
  };
  try {
    await act(async () => root.render(<PublishingWorkspacePanel projectId="p1" onOpenSettings={() => {}} />));
    await act(async () => button('发布任务').click());
    await act(async () => (document.querySelector('.publishing-workspace__list button') as HTMLButtonElement).click());
    const form = document.querySelector('form[aria-label="登记人工提交"]')!;
    const field = form.querySelector('input:not([type="checkbox"])') as HTMLInputElement;
    await act(async () => { field.value = 'a'.repeat(24); field.dispatchEvent(new window.Event('input', { bubbles: true })); });
    assert.equal(button('核对并登记人工提交').disabled, true);
    const check = form.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => { check.checked = true; check.dispatchEvent(new window.Event('click', { bubbles: true })); });
    await act(async () => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
    assert.match(document.querySelector('[role="dialog"]')!.textContent!, /本人手动提交/); assert.deepEqual(calls, []);
    await act(async () => button('返回检查').click()); assert.deepEqual(calls, []);
    await act(async () => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
    await act(async () => button('确认继续').click());
    assert.deepEqual(calls, [{ path: '/tasks/t1/manual-publication', body: { revision: 1, digest: 'digest', reference: 'a'.repeat(24), confirmed: true } }]);
    const detail = document.querySelector('.publishing-workspace__detail')!;
    assert.match(detail.textContent!, /人工提交，待公开核验/);
    assert.equal(detail.querySelector('a')?.textContent, '查看已登记作品');
    assert.deepEqual([...detail.querySelectorAll('button')].map(item => item.textContent), ['核验发布结果']);
    await act(async () => button('核验发布结果').click());
    assert.match(detail.textContent!, /人工发布已确认/); assert.doesNotMatch(detail.textContent!, /查看已核验作品/);
  } finally { await act(async () => root.unmount()); Object.assign(api, original); }
});

test('人工核验不一致的 unknown 明确显示待核对并保留具体原因，不冒充等待审核', async () => {
  const original = { ...api }, { root, button } = setup(), state = preparedSample(), item = state.tasks[0]!;
  item.status = 'unknown'; item.record!.status = 'unknown'; item.message = '人工登记结果待核对：正文不一致';
  item.record!.manualPublication = { postId: 'a'.repeat(24), confirmedAt: item.updatedAt, confirmation: { account: true, content: true, images: true, visibility: true }, originalAutomatic: { status: 'prepared' } };
  item.record!.evidence = { status: 'unknown', reason: '正文不一致' }; api.read = async () => state;
  try {
    await act(async () => root.render(<PublishingWorkspacePanel projectId="p1" onOpenSettings={() => {}} />));
    await act(async () => button('发布任务').click());
    await act(async () => (document.querySelector('.publishing-workspace__list button') as HTMLButtonElement).click());
    const detail = document.querySelector('.publishing-workspace__detail')!;
    assert.match(detail.textContent!, /人工登记结果待核对/); assert.match(detail.textContent!, /正文不一致/); assert.doesNotMatch(detail.textContent!, /人工提交，待公开核验/);
    assert.deepEqual([...detail.querySelectorAll('button')].map(item => item.textContent), ['核验发布结果']);
  } finally { await act(async () => root.unmount()); Object.assign(api, original); }
});

test('清理先显示精确计划、取消零执行，明确确认后 unknown 回执不提供重试', async () => {
  const original = { ...api }, originalFetch = globalThis.fetch, { root, button } = setup();
  let state = publishedSample(); const calls: Array<{ path: string; body: object }> = [];
  const plan = { digest: 'c'.repeat(64), taskId: 't1', taskDigest: 'digest', directory: '/tmp/project/.publishing/uploads/t1', files: [{ path: '/tmp/project/.publishing/uploads/t1/0.png', bytes: 12345, sha256: 'a'.repeat(64) }], totalBytes: 12345, destination: 'trash' };
  api.read = async () => state;
  globalThis.fetch = async (url, init) => { assert.match(String(url), /snapshot-cleanup-plan$/); assert.equal(init?.method, 'POST'); assert.equal(init?.credentials, 'same-origin'); return new Response(JSON.stringify(plan), { headers: { 'content-type': 'application/json' } }); };
  api.mutate = async (_project, path, body) => { calls.push({ path, body }); state = structuredClone(state); state.revision++; state.tasks[0]!.record!.snapshotCleanup = { status: 'unknown', at: '', planDigest: plan.digest, bytes: plan.totalBytes, originalDirectory: plan.directory, code: 'trash-failed' }; return state; };
  try {
    await act(async () => root.render(<PublishingWorkspacePanel projectId="p1" onOpenSettings={() => {}} />));
    await act(async () => button('发布任务').click());
    await act(async () => (document.querySelector('.publishing-workspace__list button') as HTMLButtonElement).click());
    await act(async () => button('预览上传副本清理计划').click());
    const shown = document.querySelector('[aria-label="上传副本清理计划"]')!;
    assert.match(shown.textContent!, /12345 字节/); assert.match(shown.textContent!, /保留原素材/); assert.match(shown.textContent!, /\/tmp\/project\/\.publishing\/uploads\/t1\/0.png/);
    await act(async () => button('核对并移入废纸篓').click()); assert.deepEqual(calls, []);
    assert.match(document.querySelector('[role="dialog"]')!.textContent!, /12345 字节/);
    await act(async () => button('返回检查').click()); assert.deepEqual(calls, []);
    await act(async () => button('核对并移入废纸篓').click());
    await act(async () => button('确认继续').click());
    assert.deepEqual(calls, [{ path: '/tasks/t1/snapshot-cleanup', body: { revision: 1, planDigest: plan.digest } }]);
    assert.match(document.querySelector('.publishing-workspace__detail')!.textContent!, /清理结果未明/);
    assert.ok(![...document.querySelectorAll('button')].some(item => item.textContent === '预览上传副本清理计划'));
  } finally { await act(async () => root.unmount()); Object.assign(api, original); globalThis.fetch = originalFetch; }
});

test('任务摘要变化清空旧清理计划，并阻止仍打开的旧计划确认', async () => {
  const original = { ...api }, originalFetch = globalThis.fetch, { root, button } = setup();
  let state = publishedSample(), mutations = 0;
  const plan = { digest: 'c'.repeat(64), taskId: 't1', taskDigest: 'digest', directory: '/tmp/snapshot', files: [{ path: '/tmp/snapshot/0.png', bytes: 1, sha256: 'a'.repeat(64) }], totalBytes: 1, destination: 'trash' };
  api.read = async () => state; globalThis.fetch = async () => new Response(JSON.stringify(plan)); api.mutate = async () => { mutations++; return state; };
  try {
    await act(async () => root.render(<PublishingWorkspacePanel projectId="p1" onOpenSettings={() => {}} />));
    await act(async () => button('发布任务').click());
    await act(async () => (document.querySelector('.publishing-workspace__list button') as HTMLButtonElement).click());
    await act(async () => button('预览上传副本清理计划').click());
    await act(async () => button('核对并移入废纸篓').click());
    state = structuredClone(state); state.revision++; state.tasks[0]!.digest = 'changed'; state.tasks[0]!.record!.digest = 'changed';
    await act(async () => button('刷新').click());
    assert.equal(document.querySelector('[aria-label="上传副本清理计划"]'), null);
    assert.equal(button('确认继续').disabled, true);
    await act(async () => button('确认继续').click()); assert.equal(mutations, 0);
  } finally { await act(async () => root.unmount()); Object.assign(api, original); globalThis.fetch = originalFetch; }
});
