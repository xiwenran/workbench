import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { parseHTML } from 'linkedom';
import { ConversationControlBar } from './ConversationControlBar.js';
import { codexAccountApi } from '../lib/codex-account-api.js';
import { aiProviderApi } from '../lib/ai-provider-client.js';
import { conversationApi } from '../lib/conversation-api.js';

test('账号连接后的模型使用实时目录，不被服务启动空快照覆盖', async context => {
  const {window} = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window,'location',{configurable:true,value:{protocol:'http:'}});
  Object.assign(globalThis,{React,window,document:window.document,HTMLElement:window.HTMLElement,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:window.navigator});
  let receive: Parameters<typeof codexAccountApi.subscribe>[0] | undefined;
  const initial = {engine:{available:true},state:'loading',models:[],rateLimits:[]} as any;
  context.mock.method(codexAccountApi,'status',async()=>initial);
  context.mock.method(codexAccountApi,'subscribe',(callback: typeof receive)=>{receive=callback;return()=>{};});
  context.mock.method(aiProviderApi,'status',async()=>({defaultProvider:'openai',providers:[{id:'openai',models:[],preference:null}]}));
  context.mock.method(conversationApi,'modes',async()=>({data:[]}));
  context.mock.method(conversationApi,'native',async()=>({data:[]}));
  context.mock.method(conversationApi,'approvalRequirements',async()=>({allowedApprovalPolicies:[],allowedApprovalsReviewers:[]}));
  const host = document.getElementById('root')!;
  const {createRoot} = await import('react-dom/client'), root=createRoot(host);
  try {
    await act(async()=>root.render(<ConversationControlBar value={{}} onChange={()=>{}} busy={false} locked={false} runtime={{} as any} onCompact={()=>{}} onManage={()=>{}} />));
    assert.match(host.textContent!,/尚未取得/);
    await act(async()=>receive?.({...initial,state:'ready',preference:{model:'live-model',effort:'medium'},models:[{model:'live-model',displayName:'实时模型',defaultReasoningEffort:'medium',supportedReasoningEfforts:['medium']}]}));
    assert.match(host.textContent!,/实时模型/);
    assert.equal(host.querySelector<HTMLButtonElement>('[aria-label="会话模型"]')!.disabled,false);
  } finally {await act(async()=>root.unmount());}
});
