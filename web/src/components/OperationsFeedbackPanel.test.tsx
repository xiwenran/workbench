import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { parseHTML } from 'linkedom';
import { operationsFeedbackApi as api, FeedbackWriteUnconfirmedError, type FeedbackCollectionPlan } from '../lib/operations-feedback-api.js';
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
  Object.defineProperties(window, { innerWidth: { configurable:true,value:1280 }, innerHeight: { configurable:true,value:800 } });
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

test('项目卸载重建后旧项目迟到的读取响应不会替换当前账号', async context => {
  let release!: (value: FeedbackView) => void;
  context.mock.method(api, 'view', (project: string): Promise<FeedbackView> => project === 'owned' ? new Promise(resolve => { release = resolve; }) : Promise.resolve({ ...empty(), accounts: [{ ...account, id: 'other-account', name: '另一个项目账号' }] }));
  const ui = await mount();
  try {
    await ui.render('other');
    await act(async () => release(owned()));
    const names = await accountNames(ui);
    assert.match(names, /另一个项目账号/);
    assert.doesNotMatch(names, /本人测试号/);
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

test('切回项目即显本地缓存，后台读取慢或失败时保留旧数据且不等待平台趋势', async context => {
  let reject!: (error: Error) => void, slow = false, platformReads = 0;
  context.mock.method(api,'view',async (project: string) => project === 'owned' ? slow ? new Promise<FeedbackView>((_resolve, fail) => { reject = fail; }) : owned() : { ...empty(), accounts: [{ ...account, id: 'other', name: '其他账号' }] });
  context.mock.method(api,'platformTrend',async () => { platformReads++; throw new Error('平台历史不应自动读取'); });
  const ui = await mount();
  try {
    await ui.render('other'); slow = true; await ui.render('owned');
    assert.match(await accountNames(ui), /本人测试号/); assert.match(ui.host.textContent!, /先显示上次本地数据/); assert.equal(platformReads, 0);
    await act(async () => reject(new Error('本地繁忙')));
    assert.match(ui.host.textContent!, /仍显示上次本地数据：本地繁忙/); assert.match(await accountNames(ui), /本人测试号/); assert.equal(ui.button('刷新本地记录').disabled, false);
  } finally { await act(async () => ui.root.unmount()); }
});

test('首次无缓存读取超时结束loading并可重试，不永久停留在正在读取', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] }); let reads = 0;
  context.mock.method(api,'view',() => ++reads === 1 ? new Promise<FeedbackView>(() => {}) : Promise.resolve(owned()));
  const ui = await mount('timeout-project');
  try {
    assert.match(ui.host.textContent!, /正在读取运营数据/);
    await act(async () => context.mock.timers.tick(10_001));
    assert.doesNotMatch(ui.host.textContent!, /正在读取运营数据/); assert.match(ui.host.textContent!, /超时/); assert.equal(ui.button('刷新本地记录').disabled, false);
    await act(async () => ui.button('刷新本地记录').click()); assert.match(await accountNames(ui), /本人测试号/);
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

function analyticsFixture(): FeedbackView {
  const accounts = [account,{...account,id:'douyin',platform:'douyin' as const,name:'抖音测试号'},{...account,id:'x',platform:'x' as const,name:'X测试号'}];
  const snap = (id: string, publicationId: string, views: number|null, likes: number, observedAt: string, exact=true, basis: 'lifetime'|'period'='lifetime') => ({ id,publicationId,observedAt,importedAt:observedAt,basis,periodStart:basis==='period'?'2026-10-01T00:00:00Z':null,periodEnd:basis==='period'?'2026-10-02T00:00:00Z':null,metrics:{...metrics,views:{value:views,raw:views===null?null:String(views),exact,status:views===null?'not_provided' as const:'available' as const},likes:{value:likes,raw:String(likes),exact:true,status:'available' as const}},source:{kind:'file' as const,fileName:'已确认反馈.csv',digest:id,metricColumns:{views:'浏览量',likes:'点赞数'}} });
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
async function accountNames(ui: Awaited<ReturnType<typeof mount>>) {
  const trigger=ui.host.querySelector<HTMLButtonElement>('button[aria-label="统计账号"]'); if(!trigger)return '';
  await act(async()=>trigger.click());
  const names=[...document.querySelectorAll('[role="dialog"][aria-label="选择统计账号"] .ops-feedback__account-options label')].map(node=>node.textContent).join('|');
  await act(async()=>document.querySelector<HTMLButtonElement>('[role="dialog"][aria-label="选择统计账号"] [aria-label="关闭弹窗"]')?.click());
  return names;
}
async function selectAccounts(ui: Awaited<ReturnType<typeof mount>>, labels: string[]) {
  await act(async()=>ui.host.querySelector<HTMLButtonElement>('button[aria-label="统计账号"]')!.click());
  const dialog = document.querySelector('[role="dialog"][aria-label="选择统计账号"]')!;
  for (const name of labels) {
    const input = [...dialog.querySelectorAll('label')].find(label=>label.textContent?.includes(name))!.querySelector<HTMLInputElement>('input')!;
    await act(async()=>{ input.checked=true; input.click(); });
  }
  await act(async()=>[...dialog.querySelectorAll('button')].find(button=>button.textContent==='应用筛选')!.click());
}
async function selectAnalytics(ui: Awaited<ReturnType<typeof mount>>, label: string, value: string) {
  await act(async()=>ui.host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());
  const option=document.querySelector<HTMLButtonElement>(`[role="dialog"][aria-label="选择${label}"] [role="option"][data-value="${value}"]`)!;
  assert.ok(option,`${label} option ${value}`);
  await act(async()=>option.click());
}
const analyticsTitles = (host: HTMLElement) => [...host.querySelectorAll('[aria-label="单篇统计列表"] tbody tr td:first-child button')].map(node=>node.textContent);

test('账号可多选、全选和清空；各平台趋势只读取选中的本平台账号，分享不回退成浏览量', async context => {
  const requests: Parameters<typeof api.platformTrend>[1][] = [];
  context.mock.method(api,'view',async()=>analyticsFixture());
  context.mock.method(api,'platformTrend',async(_project,input)=>{
    requests.push(input);
    return {startDate:input.startDate,endDate:input.endDate,observedAt:'2026-10-26T00:00:00Z',accounts:[],points:[{date:input.startDate,views:8,likes:0,saves:0,comments:0,followers:0,publications:0}]};
  });
  const ui=await mount();
  try {
    await selectAccounts(ui,['本人测试号','抖音测试号']);
    const trigger=ui.host.querySelector<HTMLButtonElement>('button[aria-label="统计账号"]')!;
    assert.equal(trigger.textContent,'已选 2 个账号');
    assert.deepEqual(analyticsTitles(ui.host),['AI检索案例','AI抖音案例','手写工作流','未补充时间作品']);
    for (const platform of ['小红书','抖音']) await act(async()=>ui.host.querySelector<HTMLButtonElement>(`[aria-label="读取${platform}平台历史"]`)!.click());
    assert.deepEqual(requests.map(({platform,accountIds})=>[platform,accountIds]),[['xhs',['account']],['douyin',['douyin']]]);
    assert.ok(ui.host.querySelector('[aria-label="浏览量平台日趋势"]'));
    await selectAnalytics(ui,'统计指标','shares');
    assert.equal(ui.host.querySelectorAll('[aria-label="平台账号趋势"] button').length,0);
    assert.equal(ui.host.querySelector('[aria-label="浏览量平台日趋势"]'),null);
    assert.match(ui.host.querySelector('[aria-label="平台账号趋势"]')!.textContent!,/平台未提供分享日趋势/);
    assert.equal(requests.length,2);
    for (const action of ['全选','清空选择']) {
      await act(async()=>trigger.click());
      const dialog = document.querySelector('[aria-label="选择统计账号"]')!;
      const choose = (name: string) => [...dialog.querySelectorAll('button')].find(button=>button.textContent===name)!;
      await act(async()=>choose(action).click());
      await act(async()=>choose('应用筛选').click());
      assert.equal(trigger.textContent, action==='全选'?'已选 3 个账号':'全部账号');
      assert.equal(analyticsTitles(ui.host).length,5);
    }
  } finally { await act(async()=>ui.root.unmount()); }
});

const planFor = (id: string): FeedbackCollectionPlan => ({
  accountId:id, source:'yixiaoer', enabled:false, intervalHours:24, mapping:{postId:'id'}, nextRunAt:null,
  lastAttemptAt:null, lastSuccessAt:'2026-10-23T00:00:00Z', state:'idle', message:'可以更新。'
});

test('数据更新串行调用账号，超时回读运行状态，已有作品保留且不会重试或继续提交', async context => {
  const plans = [planFor('account'),planFor('douyin')];
  let running = false, reads = 0;
  const calls: string[]=[];
  context.mock.method(api,'view',async()=>{ reads++; return {...analyticsFixture(),collectionPlans:plans.map(plan=>plan.accountId==='account'&&running?{...plan,state:'running' as const}:plan)}; });
  context.mock.method(api,'collect',async(_project,id)=>{
    calls.push(id); running = true; throw new FeedbackWriteUnconfirmedError();
  });
  const ui=await mount();
  try {
    const section=ui.host.querySelector<HTMLDetailsElement>('.ops-feedback__collection')!;
    assert.equal(section.hasAttribute('open'),false);
    assert.match(ui.host.textContent!,/最新采集：2026\/10\/23.*2／2 个计划已关闭/);
    assert.match(section.textContent!,/来源：蚁小二/);
    await act(async()=>{ section.open=true;ui.button('更新所选账号（2）').click(); });
    assert.deepEqual(calls,['account']);
    assert.ok(reads>=2);
    assert.match(section.textContent!,/工作台仍在更新此账号/);
    assert.match(section.textContent!,/更新中/);
    assert.ok(analyticsTitles(ui.host).includes('AI检索案例'));
  } finally { await act(async()=>ui.root.unmount()); }
});

test('自动更新保存间隔和开关，批量更新等上一个账号完成再读取下一个', async context => {
  let plans = [planFor('account'),planFor('douyin')];
  const schedules: Parameters<typeof api.schedule>[1][] = [];
  const calls: string[]=[];
  let finish!: (result: Awaited<ReturnType<typeof api.collect>>) => void;
  context.mock.method(api,'view',async()=>({...analyticsFixture(),collectionPlans:plans}));
  context.mock.method(api,'schedule',async(_project,input)=>{
    schedules.push(input);
    plans=plans.map(plan=>plan.accountId===input.accountId?{...plan,...input}:plan);
    return plans.find(plan=>plan.accountId===input.accountId)!;
  });
  context.mock.method(api,'collect',async(_project,id)=>{
    calls.push(id);
    if(id==='account') return new Promise(resolve=>{finish=resolve;});
    throw new Error('来源暂不可用');
  });
  const ui=await mount();
  try {
    const section=ui.host.querySelector<HTMLDetailsElement>('.ops-feedback__collection')!;
    await act(async()=>{section.open=true;});
    await selectAnalytics(ui,'本人测试号更新间隔','6');
    const toggle=section.querySelector<HTMLInputElement>('[aria-label="本人测试号自动更新"]')!;
    await act(async()=>{toggle.checked=true;toggle.click();});
    assert.deepEqual(schedules,[{accountId:'account',enabled:false,intervalHours:6},{accountId:'account',enabled:true,intervalHours:6}]);
    assert.match(section.textContent!,/每 6 小时自动更新/);
    await act(async()=>ui.button('更新所选账号（2）').click());
    assert.deepEqual(calls,['account']);
    await act(async()=>finish({duplicate:false,imported:1}));
    assert.deepEqual(calls,['account','douyin']);
    assert.match(section.textContent!,/本人测试号：已保存 1 条反馈/);
    assert.match(section.textContent!,/抖音测试号：来源暂不可用。? 已有记录仍可查看/);
  } finally { await act(async()=>ui.root.unmount()); }
});

test('更换来源先显示作品和覆盖范围，取消不保存；确认后保存一次并回读', async context => {
  const calls: unknown[]=[];
  let plan = planFor('account');
  context.mock.method(api,'view',async()=>({...owned(),collectionPlans:[plan]}));
  context.mock.method(api,'fetchBitbrowser',async(_project,id)=>{calls.push(['fetch',id]);return {source:'bitbrowser',token:'fetched',columns:['id'],suggestedMapping:{postId:'id'},rowCount:1,sampleRows:[],coverage:'覆盖最近 30 天。',observedAt:'2026-10-23T12:00:00Z'};});
  context.mock.method(api,'previewBitbrowser',async(_project,token,mapping)=>{calls.push(['preview',token,mapping]);return {...preview(),source:'bitbrowser'};});
  context.mock.method(api,'confirm',async(_project,token)=>{calls.push(['confirm',token]);plan={...plan,source:'bitbrowser'};return {duplicate:false,imported:1};});
  const ui=await mount();
  try {
    const read=()=>selectAnalytics(ui,'本人测试号数据来源','bitbrowser');
    const dialog=()=>document.querySelector('[aria-label="核对数据来源"]')!;
    const click=async(name:string)=>act(async()=>[...dialog().querySelectorAll('button')].find(button=>button.textContent===name)!.click());
    await read();
    assert.match(dialog().textContent!,/比特浏览器.*预览 1 篇作品。覆盖最近 30 天/);
    assert.match(dialog().textContent!,/已发布作品/);
    await click('取消');
    assert.deepEqual(calls,[['fetch','account'],['preview','fetched',{postId:'id'}]]);
    await read(); await click('确认来源并保存');
    assert.deepEqual(calls.at(-1),['confirm','preview-owned']);
    assert.equal(calls.filter(call=>Array.isArray(call)&&call[0]==='confirm').length,1);
    assert.match(ui.host.querySelector('.ops-feedback__collection')!.textContent!,/来源：比特浏览器/);
  } finally { await act(async()=>ui.root.unmount()); }
});

test('AI 进入看板自动启动，失败后保留已保存选题并只在用户操作后重试', async context => {
  const retries: boolean[]=[];
  let classification={state:'idle' as 'idle'|'running'|'failed'|'success',pendingCount:1,message:'',updatedAt:null as string|null};
  context.mock.method(api,'view',async()=>({...analyticsFixture(),topicClassification:classification}));
  context.mock.method(api,'classifyTopics',async(_project,retry)=>{
    retries.push(retry);
    classification=retry?{state:'success',pendingCount:0,message:'已归类 1 篇。',updatedAt:'2026-10-26T00:00:00Z'}:{...classification,state:'failed',message:'AI 暂时无法连接。'};
    return classification;
  });
  const ui=await mount();
  try {
    assert.deepEqual(retries,[false]);
    assert.match(ui.host.textContent!,/AI 选题归类未完成：AI 暂时无法连接/);
    assert.match(ui.host.querySelector('[aria-label="选题运营"]')!.textContent!,/AI实操/);
    await act(async()=>ui.button('刷新本地记录').click());
    assert.deepEqual(retries,[false]);
    await act(async()=>ui.button('重试 AI 归类').click());
    assert.deepEqual(retries,[false,true]);
    assert.match(ui.host.textContent!,/已归类 1 篇/);
  } finally { await act(async()=>ui.root.unmount()); }
});

test('AI 运行时轮询读取分类结果，保留用户正在填写的选题', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let state:'running'|'success'='running';
  context.mock.method(api,'view',async()=>{
    const view=analyticsFixture();
    const topic=state==='running'?'':'系统建议';
    return {...view,publications:view.publications.map(post=>post.id==='a'?{...post,topic}:post),topicClassification:{state,pendingCount:state==='running'?1:0,message:state==='success'?'已归类 1 篇。':'',updatedAt:null}};
  });
  const ui=await mount();
  try {
    assert.match(ui.host.textContent!,/AI 正在归类选题/);
    await act(async()=>ui.button('AI检索案例').click());
    await ui.input('编辑作品选题','本人选题');
    state='success';
    await act(async()=>context.mock.timers.tick(2_500));
    assert.equal(ui.host.querySelector<HTMLInputElement>('[aria-label="编辑作品选题"]')!.value,'本人选题');
    assert.match(ui.host.textContent!,/已归类 1 篇/);
    assert.match(ui.host.querySelector('[aria-label="单篇统计列表"]')!.textContent!,/系统建议/);
  } finally { await act(async()=>ui.root.unmount());context.mock.timers.reset(); }
});

test('AI 停止中显示后端提示，停止未确认时不提供重试', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let stopped = false;
  context.mock.method(api,'view',async()=>({
    ...analyticsFixture(),
    topicClassification: stopped
      ? {state:'failed',pendingCount:1,message:'尚未确认 AI 已停止。',updatedAt:null,retryBlocked:true}
      : {state:'running',pendingCount:1,message:'正在停止 AI 归类',updatedAt:null}
  }));
  const ui=await mount();
  try {
    assert.match(ui.host.textContent!,/正在停止 AI 归类/);
    assert.doesNotMatch(ui.host.textContent!,/AI 正在归类选题/);
    stopped = true;
    await act(async()=>context.mock.timers.tick(2_500));
    assert.match(ui.host.textContent!,/尚未确认 AI 已停止/);
    assert.equal(ui.button('重试 AI 归类'),undefined);
  } finally { await act(async()=>ui.root.unmount());context.mock.timers.reset(); }
});

test('全局日期变化后账号趋势保留同一区块，已读曲线清空待重新读取',async context=>{
  context.mock.method(api,'view',async()=>analyticsFixture());let reads=0;
  context.mock.method(api,'platformTrend',async()=>{reads++;return {startDate:'2026-10-19',endDate:'2026-10-25',observedAt:'2026-10-26T00:00:00Z',accounts:[{id:'a',name:'甲'}],points:[{date:'2026-10-19',views:8,likes:0,saves:0,comments:0,followers:0,publications:0}]};});
  const ui=await mount();try{
    await act(async()=>ui.button('读取平台历史').click());
    const trend=ui.host.querySelector('[aria-label="平台账号趋势"]');
    assert.ok(ui.host.querySelector('[aria-label="浏览量平台日趋势"]'));
    await ui.input('统计发布起始日','2026-10-20');await ui.input('统计发布结束日','2026-10-26');
    assert.strictEqual(ui.host.querySelector('[aria-label="平台账号趋势"]'),trend);
    assert.equal(ui.host.querySelector('[aria-label="浏览量平台日趋势"]'),null);assert.equal(reads,1);
    await act(async()=>ui.button('读取平台历史').click());
    assert.ok(ui.host.querySelector('[aria-label="浏览量平台日趋势"]'));assert.equal(reads,2);
  }finally{await act(async()=>ui.root.unmount());}
});

test('看板按平台展示图表，账号筛选同步概况、排名与作品明细，标题搜索只影响明细', async context => {
  context.mock.method(api,'view',async()=>analyticsFixture());
  const ui=await mount();
  try {
    assert.equal(ui.host.querySelectorAll('[aria-label="运营看板"] [data-platform]').length, 3);
    await selectAccounts(ui,['抖音测试号']);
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
    await selectAccounts(ui,['抖音测试号']);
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
    assert.match(await accountNames(ui),/新项目账号/);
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
    assert.equal(ui.host.querySelector('[aria-label="账号数据总览"]'),null);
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
