import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act, useState } from 'react';
import { parseHTML } from 'linkedom';
import { ConversationModule } from './modules/ConversationModule.js';
import { conversationApi } from '../lib/conversation-api.js';
import { codexAccountApi } from '../lib/codex-account-api.js';
import type { BootstrapState } from '../shared/contracts.js';
import type { CodexAccountStatus } from '@core/codex-account-types.js';
import type { KnowledgeMessageReference } from '../lib/knowledge-reference.js';

test('引用随真实发送入口进入请求，来源核验失败时保留引用和问题',async()=>{
  const api={...conversationApi},account={...codexAccountApi};
  const keys=['window','document','navigator','HTMLElement','HTMLTextAreaElement','HTMLInputElement','Event','Node','React','IS_REACT_ACT_ENVIRONMENT'];
  const previous=new Map(keys.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  const {window}=parseHTML('<html><body></body></html>');window.document.oninput=null;
  Object.defineProperty(window,'location',{value:new URL('http://127.0.0.1:48231/')});
  const globals={window,document:window.document,navigator:window.navigator,HTMLElement:window.HTMLElement,HTMLTextAreaElement:window.HTMLTextAreaElement,HTMLInputElement:window.HTMLInputElement,Event:window.Event,Node:window.Node,React,IS_REACT_ACT_ENVIRONMENT:true};
  for(const [key,value] of Object.entries(globals)) Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  const sent:{text:string}[]=[];let allowed=false,validated=0;
  codexAccountApi.status=async()=>({state:'ready',preference:{model:'fixture',effort:'low'},models:[{id:'fixture',model:'fixture',displayName:'验收模型',isDefault:true,defaultReasoningEffort:'low',supportedReasoningEfforts:['low']}]} as unknown as CodexAccountStatus);
  codexAccountApi.subscribe=()=>()=>{};
  conversationApi.modes=async()=>({data:[{name:'Default',mode:'default'}]});
  conversationApi.native=async()=>({data:[{id:':workspace',allowed:true}]});
  conversationApi.approvalRequirements=async()=>({allowedApprovalPolicies:null,allowedApprovalsReviewers:null});
  conversationApi.list=async()=>({threads:[],nextCursor:null});conversationApi.preferences=async()=>({pinnedThreads:[],collapsedCwds:[]});conversationApi.savePreferences=async v=>v;
  conversationApi.clientState=async()=>({});conversationApi.saveClientState=async()=>({saved:true});conversationApi.queued=async()=>({queued:null});
  conversationApi.skills=async()=>({cwd:'/work',skills:[],errors:[]});
  conversationApi.start=async()=>({thread:{id:'reference-thread',cwd:'/work'}});
  conversationApi.send=async(_id,input)=>{sent.push(input);return {turnId:'reference-turn'};};conversationApi.events=()=>()=>{};
  function Harness(){
    const [reference,setReference]=useState<KnowledgeMessageReference|null>({id:'quote-1',title:'知识页',path:'项目/页.md',text:'被选中的原文',sourceSha256:'a'.repeat(64),libraryRoot:'/private/vault'});
    return <ConversationModule bootstrap={{settings:{projectRoot:'/work'},projects:[]} as unknown as BootstrapState} selectedProjectId="" embedded messageReference={reference} onValidateReference={async()=>{validated++;if(!allowed)throw new Error('引用来源已撤销');}} onReferenceSent={id=>setReference(value=>value?.id===id?null:value)} />;
  }
  const host=window.document.createElement('div');window.document.body.append(host);const {createRoot}=await import('react-dom/client');const root=createRoot(host);
  try{
    await act(async()=>root.render(<Harness/>));
    await act(async()=>{const input=host.querySelector('textarea')!;Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value')!.set!.call(input,'请总结');input.dispatchEvent(new window.Event('input',{bubbles:true}));});
    await act(async()=>(host.querySelector('[aria-label="发送"]') as HTMLButtonElement).click());
    assert.equal(sent.length,0);assert.equal(validated,1);assert.match(host.textContent!,/引用来源已撤销/);assert.ok(host.querySelector('.conversation__knowledge-reference'));assert.equal(host.querySelector('textarea')!.value,'请总结');
    allowed=true;
    await act(async()=>(host.querySelector('[aria-label="发送"]') as HTMLButtonElement).click());
    assert.equal(sent.length,1);assert.equal(validated,2);assert.match(sent[0]!.text,/请总结[\s\S]*来源：项目\/页.md\n> 被选中的原文/);assert.doesNotMatch(sent[0]!.text,/private\/vault/);assert.equal(host.querySelector('.conversation__knowledge-reference'),null);
  }finally{
    await act(async()=>root.unmount());Object.assign(conversationApi,api);Object.assign(codexAccountApi,account);
    for(const key of keys){const descriptor=previous.get(key);if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}
  }
});
