import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { parseHTML } from 'linkedom';
import type { VideoDocument } from '../../../../packages/core/src/video-types.js';
import { VIDEO_TEMPLATES } from '../../../../packages/core/src/video-types.js';
import { videoApi } from '../../lib/video-api.js';
import { VideoModule } from './VideoModule.js';
import { conversationApi } from '../../lib/conversation-api.js';
import { codexAccountApi } from '../../lib/codex-account-api.js';

function fixture(projectId: string, revision = 7): VideoDocument {
  return { version: 1, id: `${projectId}-video`, projectId, title: `${projectId} 视频`, brief: '讲清一个原理', audience: '读者', template: 'science', ratio: '9:16', targetSeconds: 30, revision, status: 'draft', createdAt: '2026-10-23T00:00:00Z', updatedAt: '2026-10-23T00:00:00Z', sources: [], shots: [], assets: [], referenceAssetIds: [], captions: [], jobs: [], outputs: [] };
}

test('画面生成只在确认本次分镜后提交', async context => {
  const { window } = parseHTML('<html><body></body></html>');
  window.document.oninput = null;
  Object.defineProperty(window, 'location', { configurable: true, value: { protocol: 'http:' } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement,
    Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator });
  const video = { ...fixture('A'), template: 'handdraw' as const,
    shots: [{ id: 'shot', narration: '这是一段旁白。', imagePrompt: '白底蓝色手绘图' }] };
  context.mock.method(videoApi, 'workspace', async () => ({ videos: [video], templates: VIDEO_TEMPLATES, modelAvailable: true }));
  context.mock.method(videoApi, 'usage', async () => ({ threads: [] }));
  let quoted = 0;
  context.mock.method(videoApi, 'imageQuote', async (...args: Parameters<typeof videoApi.imageQuote>) => {
    quoted++;
    assert.deepEqual(args, ['A', video.id, video.revision, 'shot']);
    return { id: 'approved-image-quote', revision: video.revision, ratio: video.ratio, referenceHashes: [],
      shots: [{ id: 'shot', number: 1, generate: true, prompt: video.shots[0].imagePrompt }] };
  });
  let sent = 0;
  context.mock.method(videoApi, 'images', async (...args: Parameters<typeof videoApi.images>) => {
    sent++;
    assert.deepEqual(args, ['A', video.id, video.revision, 'approved-image-quote', 'shot']);
    return video;
  });
  const { createRoot } = await import('react-dom/client');
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const button = (label: string) => [...document.querySelectorAll('button')].find(node => node.textContent === label)!;
  try {
    await act(async () => root.render(<VideoModule projectId="A" />));
    await act(async () => button('生成这张画面').click());
    assert.equal(quoted, 1);
    assert.equal(sent, 0);
    const dialog = document.querySelector('[aria-label="确认本次画面制作"]');
    assert.match(dialog?.textContent ?? '', /白底蓝色手绘图/);
    await act(async () => button('暂不制作').click());
    assert.equal(sent, 0);
    await act(async () => button('生成这张画面').click());
    await act(async () => button('确认并制作').click());
    assert.equal(quoted, 2);
    assert.equal(sent, 1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test('本人配音先报价，取消和 Esc 不生成，只有明确确认才传入本次预算',async context=>{
  const window:any=parseHTML('<html><body></body></html>').window;window.document.oninput=null;
  Object.defineProperty(window,'location',{configurable:true,value:{protocol:'http:'}});
  Object.assign(globalThis,{React,window,document:window.document,HTMLElement:window.HTMLElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:window.navigator});
  if(!window.HTMLElement.prototype.focus)window.HTMLElement.prototype.focus=function(){};
  const d={...fixture('A'),template:'handdraw' as const,shots:[{id:'shot',narration:'这是我的声音。',imagePrompt:'测试'}]};
  context.mock.method(videoApi,'workspace',async()=>({videos:[d],templates:VIDEO_TEMPLATES,modelAvailable:false}));
  context.mock.method(videoApi,'usage',async()=>({threads:[]}));
  let quoted=0,generated=0;
  context.mock.method(videoApi,'voiceQuote',async()=>{quoted++;return {id:'bound-quote',label:'本人音色 · Turbo',model:'speech-2.8-turbo' as const,emotion:'auto' as const,maxRmb:9.91,firstUseFeeRmb:9.9,textFeeRmb:.0024,uncachedPhrases:1,totalPhrases:1,expiresAt:new Date(Date.now()+600000).toISOString(),priceChecked:'2026-12-01'};});
  context.mock.method(videoApi,'voice',async(...[project,id,revision,confirmation]:Parameters<typeof videoApi.voice>)=>{
    generated++;assert.equal(project,'A');assert.equal(id,d.id);assert.equal(revision,d.revision);
    assert.deepEqual(confirmation,{quoteId:'bound-quote',approvedMaxRmb:9.91,emotion:'auto'});return d;
  });
  const {createRoot}=await import('react-dom/client');const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
  const button=(label:string)=>[...document.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent===label)!;
  try{
    await act(async()=>root.render(<VideoModule projectId="A"/>));
    assert.ok(document.querySelector('input[aria-label="导入配乐"]'));
    await act(async()=>button('生成本人配音与字幕').click());assert.equal(quoted,1);assert.equal(generated,0);
    assert.match(document.querySelector('[role="dialog"]')!.textContent!,/9\.90/);
    assert.match(document.querySelector('[role="dialog"]')!.textContent!,/估算.*实际扣费以平台账单为准/);
    await act(async()=>button('暂不生成').click());assert.equal(document.querySelector('[role="dialog"]'),null);assert.equal(generated,0);
    await act(async()=>button('生成本人配音与字幕').click());
    const event=new window.Event('keydown',{bubbles:true});Object.defineProperty(event,'key',{value:'Escape'});
    await act(async()=>document.querySelector('[role="dialog"]')!.dispatchEvent(event));assert.equal(generated,0);
    await act(async()=>button('生成本人配音与字幕').click());
    await act(async()=>button('确认费用并生成').click());assert.equal(generated,1);
  }finally{await act(async()=>root.unmount());host.remove();}
});

for (const template of ['handdraw', 'material'] as const) test(`空白视频选择${template}，样片不改选择，首次规划失败重试复用原视频`, async context => {
  context.mock.method(codexAccountApi, 'subscribe', () => () => {});
  context.mock.method(conversationApi, 'preferences', async () => ({ pinnedThreads: [], collapsedCwds: [] }));
  context.mock.method(conversationApi, 'savePreferences', async value => value);
  context.mock.method(conversationApi, 'clientState', async () => ({}));
  context.mock.method(conversationApi, 'saveClientState', async () => ({}));
  context.mock.method(conversationApi, 'list', async () => ({ threads: [], nextCursor: null }));
  let ordinaryThreads = 0;
  context.mock.method(conversationApi, 'start', async () => { ordinaryThreads++; throw new Error('不应创建普通线程'); });
  const { window } = parseHTML('<html><body></body></html>'); window.document.oninput = null;
  Object.defineProperty(window, 'location', { configurable: true, value: { protocol: 'http:' } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator });
  context.mock.method(videoApi, 'workspace', async () => ({ videos: [], templates: VIDEO_TEMPLATES, modelAvailable: true }));
  context.mock.method(videoApi, 'usage', async () => ({ threads: [] }));
  let creates = 0, plans = 0;
  let document = { ...fixture('A', 1), template };
  context.mock.method(videoApi, 'create', async (_project, input) => { creates++; assert.equal(input.template, template); assert.equal(input.handdrawPreset,template==='handdraw'?'xili-notes-v1':undefined); assert.equal(input.brief, '用我的 IP 讲一个故事'); return document; });
  context.mock.method(videoApi, 'update', async (_project, _id, input) => { document = { ...document, brief: input.brief!, revision: document.revision + 1 }; return document; });
  let uploaded = 0;
  context.mock.method(videoApi, 'upload', async (_project, id, revision, kind, file, reference) => {
    assert.equal(id, document.id); assert.equal(revision, document.revision); assert.equal(kind, 'image');
    assert.equal(file.name, '实际截图.png'); assert.equal(reference, true); uploaded++;
    document = { ...document, revision: revision + 1 }; return document;
  });
  context.mock.method(videoApi, 'action', async (_project, id, revision, kind) => { assert.equal(id, document.id); assert.equal(revision, document.revision); assert.equal(kind, 'plan'); if (++plans === 1) throw new Error('模型暂不可用'); return { ...document, status: 'planned', shots: [{id:'first-shot',narration:'这是一段已保存的旁白',imagePrompt:'展示 App'}] }; });
  const { createRoot } = await import('react-dom/client'); const host = globalThis.document.createElement('div'); const root = createRoot(host);
  try {
    await act(async () => root.render(<VideoModule projectId="A" conversationContext={{ bootstrap: null, workspaceDirectories: [], skillConfigurationRevision: 0, onSelectProject: () => {} }} />));
    assert.ok(host.querySelector('[aria-label="选择视频模板"]'));
    const templateCards = [...host.querySelectorAll('.video-template-card')];
    assert.equal(templateCards.length, 2);
    for (const card of templateCards) {
      assert.equal(card.querySelectorAll('button').length, 2);
      assert.ok(card.querySelector('button img'));
    }
    assert.doesNotMatch(host.querySelector('[aria-label="选择视频模板"]')!.textContent!, /草地牛|噜噜/);
    const choose=host.querySelector<HTMLButtonElement>(`[aria-label="使用${template==='material'?'动效讲解':'手绘讲解'}"]`)!;
    await act(async()=>choose.click());
    assert.equal(choose.getAttribute('aria-pressed'),'true');
    await act(async()=>host.querySelector<HTMLButtonElement>('[aria-label="看动效讲解样片"]')!.click());
    assert.equal(choose.getAttribute('aria-pressed'),'true');
    await act(async()=>globalThis.document.querySelector<HTMLButtonElement>('[aria-label="关闭弹窗"]')!.click());
    assert.equal(host.querySelector('.video-preview-panel'), null);
    assert.ok(host.querySelector('[aria-label="会话控制"]'));
    assert.ok(host.querySelector('[aria-label="添加内容与操作"]'));
    assert.ok(host.querySelector('.conversation__voice'));
    assert.equal(host.querySelector('.video-chat-composer'), null);
    const screenshot = new File(['fixture'], '实际截图.png', {type:'image/png'});
    const drop = new window.Event('drop', {bubbles:true, cancelable:true});
    Object.defineProperty(drop, 'dataTransfer', {value: {files:[screenshot], items:[]}});
    await act(async () => host.querySelector('.conversation__main')!.dispatchEvent(drop));
    assert.match(host.querySelector('[aria-label="待添加的参考素材"]')!.textContent!, /实际截图/);
    assert.equal(uploaded, 0);
    const input = host.querySelector<HTMLTextAreaElement>('.conversation__composer textarea')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => { setter.call(input, '用我的 IP 讲一个故事'); input.dispatchEvent(new window.Event('input', { bubbles: true })); });
    await act(async () => host.querySelector<HTMLButtonElement>('.conversation__send')!.click());
    assert.match(host.textContent!, /模型暂不可用/); assert.equal(input.value, '用我的 IP 讲一个故事');
    await act(async () => host.querySelector<HTMLButtonElement>('.conversation__send')!.click());
    assert.equal(creates, 1); assert.equal(plans, 2); assert.equal(input.value, '');
    assert.equal(uploaded, 1);
    assert.equal(ordinaryThreads, 0);
    assert.match(host.querySelector('.conversation__message-column .video-chat-results')!.textContent!, /待对齐.*已保存的旁白/s);
    assert.doesNotMatch(host.querySelector('.conversation__message-column')!.textContent!, /把文稿和素材做成视频/);
    const preview = [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '预览')!;
    await act(async () => preview.click()); assert.ok(host.querySelector('.video-preview-panel'));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="关闭视频预览"]')!.click()); assert.equal(host.querySelector('.video-preview-panel'), null);
  } finally { await act(async () => root.unmount()); }
});

test('视频制作携带当前 revision，防止重复启动，切项目后的迟到结果留在原项目', async context => {
  context.mock.method(videoApi,'usage',async()=>({threads:[]}));
  const { window } = parseHTML('<html><body></body></html>'); window.document.oninput = null;
  Object.defineProperty(window, 'location', { configurable: true, value: { protocol: 'http:', hostname: 'localhost', port: '5274' } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator });
  const a = fixture('A'), b = fixture('B', 13);
  context.mock.method(videoApi, 'workspace', async (id: string) => ({ videos: [id === 'A' ? a : b], templates: VIDEO_TEMPLATES, modelAvailable: true }));
  const calls: unknown[][] = [];
  let resolveAction!: (document: VideoDocument) => void;
  context.mock.method(videoApi, 'action', (...args: unknown[]) => { calls.push(args); return new Promise<VideoDocument>(resolve => { resolveAction = resolve; }); });
  const { createRoot } = await import('react-dom/client');
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  const visible = () => host.querySelector('.video-module__project:not([hidden])')!;
  const button = (label: string) => [...visible().querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === label)!;
  try {
    await act(async () => root.render(<VideoModule projectId="A" />));
    assert.match(visible().textContent!, /A 视频/);
    await act(async () => { button('生成文稿与分镜').click(); button('生成文稿与分镜').click(); });
    assert.deepEqual(calls, [['A', a.id, 7, 'plan', undefined]]);
    await act(async () => root.render(<VideoModule projectId="B" />));
    assert.match(visible().textContent!, /B 视频/);
    await act(async () => resolveAction({ ...a, revision: 8, status: 'planned', shots: [{ id: 'shot-a', narration: 'A 项目旁白', imagePrompt: 'A 项目画面' }] }));
    assert.equal(visible().querySelectorAll('.video-shot').length, 0);
    assert.match(visible().textContent!, /B 视频/);
    await act(async () => root.render(<VideoModule projectId="A" />));
    assert.equal((visible().querySelector('.video-shot textarea') as HTMLTextAreaElement).value, 'A 项目旁白');
    const textarea = visible().querySelector('.video-shot textarea') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => { setter.call(textarea, '尚未保存的新旁白'); textarea.dispatchEvent(new window.Event('input', { bubbles: true })); });
    assert.equal(button('生成全部画面').disabled, true);
    await act(async () => root.render(<VideoModule projectId="B" />));
    await act(async () => root.render(<VideoModule projectId="A" />));
    assert.equal((visible().querySelector('.video-shot textarea') as HTMLTextAreaElement).value, '尚未保存的新旁白');
    let saved: unknown[] = [];
    context.mock.method(videoApi, 'update', async (...args: unknown[]) => { saved = args; return { ...a, revision: 9, shots: [{ id: 'shot-a', narration: '尚未保存的新旁白', imagePrompt: 'A 项目画面' }] }; });
    await act(async () => button('保存分镜修改').click());
    assert.equal((saved[2] as { revision: number }).revision, 8);
    assert.equal((saved[2] as { shots: { narration: string }[] }).shots[0].narration, '尚未保存的新旁白');
    await act(async () => root.render(<VideoModule projectId="A" active={false} />));
    assert.ok(host.querySelector('.video-module[hidden]'));
    await act(async () => root.render(<VideoModule projectId="A" />));
    assert.equal((visible().querySelector('.video-shot textarea') as HTMLTextAreaElement).value, '尚未保存的新旁白');
    assert.equal(calls.length, 1);
  } finally { await act(async () => root.unmount()); }
});

test('视频客户端传递修订号，上传不覆盖 multipart 边界，失败保留服务端原因', async context => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init }); return new Response(JSON.stringify(fixture('P')), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  await videoApi.update('P', 'id/a', { revision: 9, title: '修改' });
  assert.equal(calls[0].url, '/api/videos/id%2Fa');
  assert.deepEqual(JSON.parse(calls[0].init.body as string), { projectId: 'P', revision: 9, title: '修改' });
  await videoApi.upload('P', 'id', 10, 'image', new File(['image'], 'reference.png', { type: 'image/png' }), true);
  const form = calls[1].init.body as FormData;
  assert.equal(calls[1].init.headers, undefined); assert.equal(form.get('revision'), '10'); assert.equal(form.get('reference'), 'true');
  assert.equal(videoApi.mediaUrl('P & Q', 'id/a', 'asset/a'), '/api/videos/id%2Fa/media/asset%2Fa?projectId=P+%26+Q');
  context.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ error: '内容已更新，请刷新后重试' }), { status: 409 }));
  await assert.rejects(videoApi.action('P', 'id', 9, 'preview'), /内容已更新，请刷新后重试/);
});

test('无模型时导入分镜画面：上传后使用新修订号关联，关联失败保留素材', async context => {
  context.mock.method(videoApi,'usage',async()=>({threads:[]}));
  const { window } = parseHTML('<html><body></body></html>'); window.document.oninput = null;
  Object.defineProperty(window, 'location', { configurable: true, value: { protocol: 'http:', hostname: 'localhost' } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator });
  let current = { ...fixture('P'), shots: [{ id: 'first', narration: '第一幕', imagePrompt: '第一幕画面' }, { id: 'second', narration: '第二幕', imagePrompt: '第二幕画面' }] } as VideoDocument;
  context.mock.method(videoApi, 'workspace', async () => ({ videos: [current], templates: VIDEO_TEMPLATES, modelAvailable: false }));
  const uploads: unknown[][] = [], updates: unknown[][] = [];
  let completeUpload!: (document: VideoDocument) => void;
  context.mock.method(videoApi, 'upload', (...args: unknown[]) => { uploads.push(args); return new Promise<VideoDocument>(resolve => { completeUpload = resolve; }); });
  let failUpdate = false;
  context.mock.method(videoApi, 'update', async (...args: unknown[]) => {
    updates.push(args);
    if (failUpdate) throw new Error('内容已更新，请刷新后重试');
    const input = args[2] as { revision: number; shots: VideoDocument['shots'] };
    current = { ...current, revision: input.revision + 1, shots: input.shots }; return current;
  });
  const { createRoot } = await import('react-dom/client'); const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  const asset = (id: string) => ({ id, kind: 'image' as const, path: `assets/${id}.png`, sha256: id, bytes: 5, createdAt: current.createdAt });
  const file = new File(['image'], 'scene.png', { type: 'image/png' });
  try {
    await act(async () => root.render(<VideoModule projectId="P" />));
    const input = host.querySelector('[aria-label="导入第 1 段画面"]') as HTMLInputElement;
    assert.equal(input.disabled, false);
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    await act(async () => { input.dispatchEvent(new window.Event('change', { bubbles: true })); input.dispatchEvent(new window.Event('change', { bubbles: true })); });
    assert.deepEqual(uploads, [['P', current.id, 7, 'image', file, false]]);
    current = { ...current, revision: 8, assets: [asset('image-1')] };
    await act(async () => completeUpload(current));
    assert.equal((updates[0][2] as { revision: number }).revision, 8);
    assert.equal(current.shots[0].imageAssetId, 'image-1'); assert.equal(current.shots[1].imageAssetId, undefined);
    assert.match(host.querySelector('.video-shot__image img')!.getAttribute('src')!, /image-1/);
    failUpdate = true;
    await act(async () => input.dispatchEvent(new window.Event('change', { bubbles: true })));
    assert.equal(uploads[1][2], 9);
    current = { ...current, revision: 10, assets: [...current.assets, asset('image-2')] };
    await act(async () => completeUpload(current));
    assert.equal((updates[1][2] as { revision: number }).revision, 10);
    assert.match(host.querySelector('[role="alert"]')!.textContent!, /画面已保存，关联分镜失败.*内容已更新/);
    const select = host.querySelector('[aria-label="第 1 段选择已有画面"]') as HTMLButtonElement;
    await act(async () => select.click());
    assert.equal(document.querySelectorAll('.workbench-choice__option').length, 2);
  } finally { await act(async () => root.unmount()); }
});
