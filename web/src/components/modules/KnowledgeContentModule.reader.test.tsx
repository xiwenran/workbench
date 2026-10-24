import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { parseHTML } from 'linkedom';
import { knowledgeApi } from '../../lib/knowledge-api.js';
import { KnowledgeContentModule } from './KnowledgeContentModule.js';

test('延迟恢复读取后正文和目录一致；快速切页、空文与失败明确显示', async () => {
 const original={...knowledgeApi}; const {window}=parseHTML('<html><body></body></html>');window.document.oninput=null;Object.defineProperty(window,'location',{configurable:true,value:{protocol:'http:'}});
 Object.assign(globalThis,{window,document:window.document,React,HTMLElement:window.HTMLElement,HTMLInputElement:window.HTMLInputElement,HTMLTextAreaElement:window.HTMLTextAreaElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true,ResizeObserver:class{observe(){} disconnect(){}}});
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:window.navigator}); Object.defineProperty(window,'localStorage',{configurable:true,value:{getItem:()=>null,setItem:()=>undefined}});
 const state={revision:0,documentId:'doc',libraryId:'library',annotations:[],readingOffset:0,archived:false,draft:null};
 let resolvePending!:(value:null)=>void,resolveSlow!:(value:any)=>void;let delayed=true;
 const snapshot=(path:string,content='# '+path+'\n\n正文 '+path)=>({document:{path,name:path,content,sha256:path},state,editingAvailable:true,compositeAvailable:delayed,libraryRoot:'/fixture',scopeKey:'scope'});
 knowledgeApi.libraries=async()=>({libraries:[],activeId:null}) as any;
 knowledgeApi.status=async()=>({configured:true,connection:{root:'/fixture',allowedDirectories:['.'],enabled:true},health:{ok:true}}) as any;
 knowledgeApi.list=async()=>({entries:['a','slow','b','empty','failure'].map(name=>({path:name+'.md',name:name+'.md',type:'file' as const})),truncated:false,scanned:5});
 knowledgeApi.readerDocument=async path=>{if(path==='failure.md')throw new Error('读取失败样例');if(path==='slow.md')return new Promise(resolve=>resolveSlow=resolve);return snapshot(path,path==='empty.md'?'':undefined) as any;};
 knowledgeApi.compositePending=async()=>new Promise(resolve=>resolvePending=resolve);
 const host=document.createElement('div');document.body.append(host);const {createRoot}=await import('react-dom/client');const root=createRoot(host);
 const click=async(label:string)=>act(async()=>{const b=[...host.querySelectorAll<HTMLButtonElement>('button')].find(x=>x.textContent?.replace(/^[›⌄…]/,'')===label);assert.ok(b,label);b.click();});
 try{
  await act(async()=>root.render(<KnowledgeContentModule onSettings={()=>undefined}/>));await click('fixture');await click('a');assert.match(host.textContent!,/正在读取知识页/);
  await act(async()=>resolvePending(null));assert.match(host.querySelector('.knowledge-reader__article')?.textContent??'',/正文 a.md/);assert.match(host.querySelector('.knowledge-page__outline')?.textContent??'',/a.md/);
  delayed=false;await click('slow');await click('b');await act(async()=>resolveSlow(snapshot('slow.md')));assert.match(host.querySelector('.knowledge-reader__article')?.textContent??'',/正文 b.md/);assert.doesNotMatch(host.querySelector('.knowledge-page__outline')?.textContent??'',/slow.md/);
  await click('empty');assert.match(host.textContent!,/此知识页暂无正文/);assert.equal(host.querySelector('.knowledge-page__outline'),null);
  await click('failure');assert.match(host.textContent!,/知识页未能读取/);assert.match(host.textContent!,/读取失败样例/);
 }finally{await act(async()=>root.unmount());Object.assign(knowledgeApi,original);host.remove();}
});
