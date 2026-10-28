import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { parseHTML } from 'linkedom';
import { knowledgeApi } from '../../lib/knowledge-api.js';
import { KnowledgeContentModule } from './KnowledgeContentModule.js';

test('恢复记录仍在等待时正文已可读；快速切页、空文与失败明确显示', async () => {
 const original={...knowledgeApi}; const {window}=parseHTML('<html><body></body></html>');window.document.oninput=null;Object.defineProperty(window,'location',{configurable:true,value:{protocol:'http:'}});
 Object.assign(globalThis,{window,document:window.document,React,HTMLElement:window.HTMLElement,HTMLInputElement:window.HTMLInputElement,HTMLTextAreaElement:window.HTMLTextAreaElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true,ResizeObserver:class{observe(){} disconnect(){}}});
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:window.navigator}); Object.defineProperty(window,'localStorage',{configurable:true,value:{getItem:()=>null,setItem:()=>undefined}});
 const state={revision:0,documentId:'doc',libraryId:'library',annotations:[],readingOffset:0,archived:false,draft:null};
 let resolvePending!:(value:null)=>void,resolveSlow!:(value:any)=>void;let delayed=true;
 const snapshot=(path:string,content='# '+path+'\n\n正文 '+path)=>({document:{path,name:path,content,sha256:path},state,editingAvailable:true,compositeAvailable:delayed,libraryRoot:'/fixture',scopeKey:'scope'});
 knowledgeApi.sortPreference=async()=>({order:'name'}); knowledgeApi.saveSortPreference=async order=>({order});
 knowledgeApi.libraries=async()=>({libraries:[],activeId:null}) as any;
 knowledgeApi.status=async()=>({configured:true,connection:{root:'/fixture',allowedDirectories:['.'],enabled:true},health:{ok:true}}) as any;
 knowledgeApi.listPage=async()=>({total:5,nextCursor:null,entries:['a','slow','b','empty','failure'].map(name=>({path:name+'.md',name:name+'.md',type:'file' as const})),truncated:false,scanned:5});
 knowledgeApi.readerDocument=async path=>{if(path==='failure.md')throw new Error('读取失败样例');if(path==='slow.md')return new Promise(resolve=>resolveSlow=resolve);return snapshot(path,path==='empty.md'?'':undefined) as any;};
 knowledgeApi.compositePending=async()=>new Promise(resolve=>resolvePending=resolve);
 const host=document.createElement('div');document.body.append(host);const {createRoot}=await import('react-dom/client');const root=createRoot(host);
 const click=async(label:string)=>act(async()=>{const b=[...host.querySelectorAll<HTMLButtonElement>('button')].find(x=>x.textContent?.replace(/^[›⌄…]/,'')===label);assert.ok(b,label);b.click();});
 try{
  await act(async()=>root.render(<KnowledgeContentModule onSettings={()=>undefined}/>));await click('fixture');await click('a');assert.match(host.querySelector('.knowledge-reader__article')?.textContent??'',/正文 a.md/);assert.doesNotMatch(host.textContent!,/正在读取知识页/);
  await act(async()=>resolvePending(null));assert.match(host.querySelector('.knowledge-reader__article')?.textContent??'',/正文 a.md/);assert.match(host.querySelector('.knowledge-page__outline')?.textContent??'',/a.md/);
  delayed=false;await click('slow');await click('b');await act(async()=>resolveSlow(snapshot('slow.md')));assert.match(host.querySelector('.knowledge-reader__article')?.textContent??'',/正文 b.md/);assert.doesNotMatch(host.querySelector('.knowledge-page__outline')?.textContent??'',/slow.md/);
  await click('empty');assert.match(host.textContent!,/此知识页暂无正文/);assert.equal(host.querySelector('.knowledge-page__outline'),null);
  await click('failure');assert.match(host.textContent!,/知识页未能读取/);assert.match(host.textContent!,/读取失败样例/);
 }finally{await act(async()=>root.unmount());Object.assign(knowledgeApi,original);host.remove();}
});


test('全局排序重读展开目录，续页与切库旧响应均不能混入', async () => {
 const original={...knowledgeApi}; const {window}=parseHTML('<html><body></body></html>');window.document.oninput=null;
 Object.defineProperty(window,'location',{configurable:true,value:{protocol:'http:'}});
 Object.assign(globalThis,{window,document:window.document,React,HTMLElement:window.HTMLElement,HTMLInputElement:window.HTMLInputElement,HTMLTextAreaElement:window.HTMLTextAreaElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true,ResizeObserver:class{observe(){} disconnect(){}}});
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:window.navigator}); Object.defineProperty(window,'localStorage',{configurable:true,value:{getItem:()=>null,setItem:()=>undefined}});
 window.HTMLElement.prototype.getBoundingClientRect=()=>({left:0,top:0,bottom:32,right:180,width:180,height:32,x:0,y:0,toJSON:()=>({})});
 const file=(name:string)=>({path:name+'.md',name:name+'.md',type:'file' as const});
 let nonce='A', resolveOld!:(value:any)=>void, resolveConnection!:(value:any)=>void;
 const calls:Array<[string,string,string|undefined,string|undefined]>=[];
 knowledgeApi.sortPreference=async()=>({order:'name'}); knowledgeApi.saveSortPreference=async order=>({order});
 knowledgeApi.libraries=async()=>({libraries:[],activeId:null}) as any;
 knowledgeApi.status=async()=>({configured:true,connection:{root:'/fixture',allowedDirectories:['.'],enabled:true,activationNonce:nonce},health:{ok:true}}) as any;
 knowledgeApi.listPage=async(directory,order,cursor,activationNonce)=>{
  calls.push([directory,order,cursor,activationNonce]);
  if(activationNonce==='B')return {entries:[file('库B')],nextCursor:null,total:1,scanned:1};
  if(cursor==='old-page')return new Promise(resolve=>resolveOld=resolve);
  if(cursor==='connection-page')return new Promise(resolve=>resolveConnection=resolve);
  if(order==='modified')return {entries:[file('最新')],nextCursor:'connection-page',total:2,scanned:2};
  return {entries:[file('名称')],nextCursor:'old-page',total:2,scanned:2};
 };
 const host=document.createElement('div');document.body.append(host);const {createRoot}=await import('react-dom/client');const root=createRoot(host);
 const click=async(label:string)=>act(async()=>{const button=[...document.querySelectorAll<HTMLButtonElement>('button')].find(x=>x.textContent?.replace(/^[›⌄…]/,'')===label);assert.ok(button,label);button.click();});
 try{
  await act(async()=>root.render(<KnowledgeContentModule onSettings={()=>undefined}/>));await click('fixture');assert.match(host.textContent!,/名称/);
  await click('加载更多');await click('名称顺序');await act(async()=>document.querySelector<HTMLButtonElement>('[data-value="modified"]')!.click());
  assert.match(host.querySelector('.knowledge-tree')!.textContent!,/最新/);assert.doesNotMatch(host.querySelector('.knowledge-tree')!.textContent!,/名称/);
  await act(async()=>resolveOld({entries:[file('旧页')],nextCursor:null,total:2,scanned:2}));assert.doesNotMatch(host.textContent!,/旧页/);
  await click('加载更多');nonce='B';await click('刷新');await click('fixture');assert.match(host.textContent!,/库B/);
  await act(async()=>resolveConnection({entries:[file('旧库')],nextCursor:null,total:2,scanned:2}));assert.doesNotMatch(host.textContent!,/旧库/);
  assert.deepEqual(calls.map(call=>call.slice(1)),[['name',undefined,'A'],['name','old-page','A'],['modified',undefined,'A'],['modified','connection-page','A'],['modified',undefined,'B']]);
 }finally{await act(async()=>root.unmount());Object.assign(knowledgeApi,original);host.remove();}
});


test('全局排序从工作台恢复，重开组件保留选择，保存失败明确提示', async () => {
 const original={...knowledgeApi}; const {window}=parseHTML('<html><body></body></html>');window.document.oninput=null;
 Object.defineProperty(window,'location',{configurable:true,value:{protocol:'http:'}});
 Object.assign(globalThis,{window,document:window.document,React,HTMLElement:window.HTMLElement,HTMLInputElement:window.HTMLInputElement,HTMLTextAreaElement:window.HTMLTextAreaElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true,ResizeObserver:class{observe(){} disconnect(){}}});
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:window.navigator});
 Object.defineProperty(window,'localStorage',{configurable:true,get(){throw new Error('不应使用 origin 存储');}});
 window.HTMLElement.prototype.getBoundingClientRect=()=>({left:0,top:0,bottom:32,right:180,width:180,height:32,x:0,y:0,toJSON:()=>({})});
 let saved:'name'|'modified'='modified',failSave=false;
 knowledgeApi.sortPreference=async()=>({order:saved});
 knowledgeApi.saveSortPreference=async order=>{if(failSave)throw new Error('磁盘不可写');saved=order;return {order};};
 knowledgeApi.libraries=async()=>({libraries:[],activeId:null}) as any;
 knowledgeApi.status=async()=>({configured:false,connection:null,health:{ok:false}}) as any;
 const host=document.createElement('div');document.body.append(host);const {createRoot}=await import('react-dom/client');let root=createRoot(host);
 const click=async(label:string)=>act(async()=>{const button=[...document.querySelectorAll<HTMLButtonElement>('button')].find(x=>x.textContent===label);assert.ok(button,label);button.click();});
 try {
  await act(async()=>root.render(<KnowledgeContentModule onSettings={()=>undefined}/>));
  await click('最近修改');await act(async()=>document.querySelector<HTMLButtonElement>('[data-value="name"]')!.click());assert.equal(saved,'name');
  await act(async()=>root.unmount());root=createRoot(host);
  await act(async()=>root.render(<KnowledgeContentModule onSettings={()=>undefined}/>));
  failSave=true;await click('名称顺序');await act(async()=>document.querySelector<HTMLButtonElement>('[data-value="modified"]')!.click());
  assert.equal(saved,'name');assert.match(host.textContent!,/排序已用于本次显示，但未能记住设置/);
 } finally {await act(async()=>root.unmount());Object.assign(knowledgeApi,original);host.remove();}
});
