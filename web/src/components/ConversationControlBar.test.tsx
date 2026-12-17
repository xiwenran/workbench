import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { parseHTML } from 'linkedom';
import { ConversationControlBar } from './ConversationControlBar.js';
import { codexAccountApi } from '../lib/codex-account-api.js';
import { aiProviderApi } from '../lib/ai-provider-client.js';
import { conversationApi } from '../lib/conversation-api.js';
import type { ConversationControls } from '../lib/conversation-controls.js';

test('账号连接后的模型使用实时目录，不被服务启动空快照覆盖', async context => {
  const {window} = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window,'location',{configurable:true,value:{protocol:'http:'}});
  Object.defineProperty(window,'innerWidth',{value:1280}); Object.defineProperty(window,'innerHeight',{value:800});
  Object.assign(globalThis,{React,window,document:window.document,HTMLElement:window.HTMLElement,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:window.navigator});
  let receive: Parameters<typeof codexAccountApi.subscribe>[0] | undefined;
  const initial = {engine:{available:true},state:'loading',models:[],rateLimits:[]} as any;
  context.mock.method(codexAccountApi,'status',async()=>initial);
  context.mock.method(codexAccountApi,'subscribe',(callback: typeof receive)=>{receive=callback;return()=>{};});
  context.mock.method(aiProviderApi,'status',async()=>({defaultProvider:'openai',providers:[{id:'openai',models:[],preference:null},{id:'deepseek',configured:true,capabilities:{realtime:false},models:[{model:'deepseek-flash',displayName:'DeepSeek Flash',defaultReasoningEffort:'high',supportedReasoningEfforts:['low','high','max']}],preference:{model:'deepseek-flash',effort:'high'}}]}));
  context.mock.method(conversationApi,'modes',async()=>({data:[]}));
  context.mock.method(conversationApi,'native',async()=>({data:[]}));
  context.mock.method(conversationApi,'approvalRequirements',async()=>({allowedApprovalPolicies:[],allowedApprovalsReviewers:[]}));
  const host = document.getElementById('root')!;
  const {createRoot} = await import('react-dom/client'), root=createRoot(host);
  let controls:ConversationControls={},providerLocked=false;
  const render=()=>root.render(<ConversationControlBar value={controls} onChange={next=>{controls=next;render();}} busy={false} locked={false} providerLocked={providerLocked} runtime={{threadId:providerLocked?'existing':''} as any} onCompact={()=>{}} onManage={()=>{}} />);
  try {
    await act(async()=>render());
    assert.match(host.textContent!,/选择模型/);
    await act(async()=>receive?.({...initial,state:'ready',preference:{model:'live-model',effort:'medium'},models:[{model:'live-model',displayName:'实时模型',defaultReasoningEffort:'medium',supportedReasoningEfforts:['medium']}]}));
    assert.match(host.textContent!,/实时模型/);
    assert.equal(host.querySelector<HTMLButtonElement>('[aria-label="会话模型"]')!.disabled,false);
    assert.equal(host.querySelector('[aria-label="会话 AI 服务"]'),null);
    await act(async()=>host.querySelector<HTMLButtonElement>('[aria-label="会话模型"]')!.click());
    await act(async()=>document.querySelector<HTMLButtonElement>('[data-value="deepseek:deepseek-flash"]')!.click());
    assert.equal(controls.provider,'deepseek');assert.equal(controls.model,'deepseek-flash');assert.equal(controls.effort,'high');
    await act(async()=>host.querySelector<HTMLButtonElement>('[aria-label="会话模型"]')!.click());
    await act(async()=>[...document.querySelectorAll<HTMLButtonElement>('.conversation__efforts button')].find(button=>button.textContent==='Max')!.click());
    assert.equal(controls.effort,'max');assert.equal(document.querySelector('.workbench-choice'),null);
    assert.match(host.textContent!,/DeepSeek Flash · Max/);
    providerLocked=true;await act(async()=>render());
    await act(async()=>host.querySelector<HTMLButtonElement>('[aria-label="会话模型"]')!.click());
    assert.equal(document.querySelector<HTMLButtonElement>('[data-value="openai:live-model"]')!.disabled,true);
  } finally {await act(async()=>root.unmount());}
});
