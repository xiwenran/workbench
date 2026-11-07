import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { RecoveryCandidate } from '@core/conversation-recovery.js';
import { ConversationRecovery } from './ConversationRecovery.js';
import { conversationApi } from '../lib/conversation-api.js';

const candidate=(id:string,state:RecoveryCandidate['state']='review'):RecoveryCandidate=>({id,threadId:'thread-'+id,cwd:'/tmp/project',title:'会话'+id,startedAt:'2026-11-08T00:00:00Z',state,reason:'核对原进度'});
function setup(){
 const {window}=parseHTML('<html><body><div id="root"></div></body></html>');
 Object.assign(globalThis,{window,document:window.document,HTMLElement:window.HTMLElement,Node:window.Node,React,IS_REACT_ACT_ENVIRONMENT:true});
 const root=createRoot(document.getElementById('root')!);
 const button=(label:string)=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent===label||b.getAttribute('aria-label')===label);assert.ok(b,label);return b;};
 return {root,button};
}
test('空恢复列表不显示弹窗或左上角入口',async()=>{
 const old={...conversationApi},{root}=setup();conversationApi.recoveryCandidates=async()=>[];
 try{await act(async()=>root.render(<ConversationRecovery onOpen={()=>{}}/>));assert.equal(document.querySelector('button'),null);assert.equal(document.querySelector('[role="dialog"]'),null);}
 finally{await act(async()=>root.unmount());Object.assign(conversationApi,old);}
});
test('全部恢复覆盖ready和需核对会话，仍在运行的保留，结果为空自动隐藏',async()=>{
 const old={...conversationApi},{root,button}=setup(),calls:string[]=[];
 conversationApi.recoveryCandidates=async()=>[candidate('a','ready'),candidate('b'),candidate('c','running')];
 conversationApi.resumeRecovery=async id=>{calls.push(id);return {turnId:'new-'+id};};
 conversationApi.dismissRecovery=async ids=>({dismissed:ids});
 try{
  await act(async()=>root.render(<ConversationRecovery onOpen={()=>{}}/>));
  await act(async()=>button('全部恢复（2）').click());assert.deepEqual(calls,['a','b']);assert.match(document.body.textContent!,/会话c/);
  await act(async()=>button('忽略 会话c').click());assert.equal(document.querySelector('[role="dialog"]'),null);assert.equal(document.querySelector('button'),null);
 }finally{await act(async()=>root.unmount());Object.assign(conversationApi,old);}
});
test('逐项忽略只移除成功回执中的提醒，失败时保留原项',async()=>{
 const old={...conversationApi},{root,button}=setup(),calls:string[][]=[];let failed=false;
 conversationApi.recoveryCandidates=async()=>[candidate('a'),candidate('b')];
 conversationApi.dismissRecovery=async ids=>{calls.push(ids);if(failed)throw Error('保存失败');return {dismissed:ids};};
 try{
  await act(async()=>root.render(<ConversationRecovery onOpen={()=>{}}/>));await act(async()=>button('忽略 会话a').click());
  assert.deepEqual(calls,[['a']]);assert.doesNotMatch(document.body.textContent!,/会话a/);assert.match(document.body.textContent!,/会话b/);
  failed=true;await act(async()=>button('忽略 会话b').click());assert.match(document.body.textContent!,/会话b/);assert.match(document.body.textContent!,/保存失败/);
 }finally{await act(async()=>root.unmount());Object.assign(conversationApi,old);}
});
test('左上角支持全部忽略，成功后入口立即消失',async()=>{
 const old={...conversationApi},{root,button}=setup();let dismissed:string[]=[];
 conversationApi.recoveryCandidates=async()=>[candidate('a'),candidate('b')];conversationApi.dismissRecovery=async ids=>{dismissed=ids;return {dismissed:ids};};
 try{await act(async()=>root.render(<ConversationRecovery onOpen={()=>{}}/>));await act(async()=>button('稍后处理').click());assert.ok(button('查看待恢复会话（2）'));await act(async()=>button('全部忽略').click());assert.deepEqual(dismissed,['a','b']);assert.equal(document.querySelector('button'),null);}
 finally{await act(async()=>root.unmount());Object.assign(conversationApi,old);}
});
test('手动发送成功立即移除原线程提醒，发送失败保留，不要求重启',async()=>{
 const old={...conversationApi},{root,button}=setup(),originalFetch=globalThis.fetch;let failed=false;
 conversationApi.recoveryCandidates=async()=>[candidate('a'),candidate('b')];
 globalThis.fetch=(async()=>Response.json(failed?{error:'发送失败'}:{turnId:'actual-turn'},{status:failed?409:200})) as typeof fetch;
 try{
  await act(async()=>root.render(<ConversationRecovery onOpen={()=>{}}/>));await act(async()=>button('稍后处理').click());
  await act(async()=>{await conversationApi.send('thread-a',{text:'继续'});});assert.ok(button('查看待恢复会话（1）'));
  failed=true;await act(async()=>{await assert.rejects(conversationApi.send('thread-b',{text:'继续'}),/发送失败/);});assert.ok(button('查看待恢复会话（1）'));
  failed=false;await act(async()=>{await conversationApi.steer('thread-b',{text:'补充',expectedTurnId:'actual-turn'});});assert.equal(document.querySelector('button'),null);
 }finally{await act(async()=>root.unmount());Object.assign(conversationApi,old);globalThis.fetch=originalFetch;}
});
test('恢复请求失败保留该项，继续处理后续项，不把失败当成已恢复',async()=>{
 const old={...conversationApi},{root,button}=setup(),calls:string[]=[];
 conversationApi.recoveryCandidates=async()=>[candidate('a'),candidate('b')];conversationApi.resumeRecovery=async id=>{calls.push(id);if(id==='a')throw Error('原会话仍在执行');return {turnId:'new-b'};};
 try{await act(async()=>root.render(<ConversationRecovery onOpen={()=>{}}/>));await act(async()=>button('全部恢复（2）').click());assert.deepEqual(calls,['a','b']);assert.match(document.body.textContent!,/会话a/);assert.match(document.body.textContent!,/原会话仍在执行/);assert.equal(document.querySelector('[aria-label="忽略 会话b"]'),null);}
 finally{await act(async()=>root.unmount());Object.assign(conversationApi,old);}
});
