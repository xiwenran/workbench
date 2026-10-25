import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {parseHTML} from 'linkedom';
import {knowledgeApi} from '../lib/knowledge-api.js';
import {KnowledgeContentModule} from './modules/KnowledgeContentModule.js';
import type {KnowledgeRelationsReview} from '@core/knowledge-relations-service.js';

test('阅读页真实入口→逐条选择→既有原文预览→本人确认→partial继续→读回',async()=>{
 const original={...knowledgeApi}, calls:string[]=[],{window}=parseHTML('<html><body></body></html>');window.document.oninput=null;
 Object.defineProperty(window,'location',{configurable:true,value:{protocol:'http:'}});const storage=new Map<string,string>();Object.defineProperty(window,'localStorage',{configurable:true,value:{getItem:(k:string)=>storage.get(k)??null,setItem:(k:string,v:string)=>storage.set(k,v),removeItem:(k:string)=>storage.delete(k)}});
 Object.assign(globalThis,{window,document:window.document,React,HTMLElement:window.HTMLElement,HTMLInputElement:window.HTMLInputElement,HTMLTextAreaElement:window.HTMLTextAreaElement,Event:window.Event,Node:window.Node,ResizeObserver:class{observe(){}disconnect(){}},IS_REACT_ACT_ENVIRONMENT:true});Object.defineProperty(globalThis,'navigator',{configurable:true,value:window.navigator});
 const connection={root:'/fixture/vault',allowedDirectories:['notes'],enabled:true,readonly:true as const,id:'library',authorizationRevision:'revision'};
 knowledgeApi.status=async()=>({configured:true,connection,health:{ok:true}});knowledgeApi.libraries=async()=>({activeId:'library',libraries:[{...connection,health:{ok:true}}]});knowledgeApi.sortPreference=async()=>({order:'name'});knowledgeApi.listPage=async()=>({entries:[{path:'notes/page.md',name:'page.md',type:'file' as const}],scanned:1,total:1,nextCursor:null});
 const before='# 原文\n',after=before+'\n## 关系\n\n- [[notes/来源.md]]\n', sha='a'.repeat(64);let staged=false,saved=false,confirmed=0;
 const state={documentId:'document',libraryId:'reader-library',path:'notes/page.md',revision:0,archived:false,annotations:[]};
 knowledgeApi.readerDocument=async()=>({document:{path:'notes/page.md',name:'page.md',content:saved?after:before,sha256:saved?'b'.repeat(64):sha},state:{...state,...(staged&&!saved?{draft:{content:after,baseSha256:sha,updatedAt:'now'}}:{})},editingAvailable:true,compositeAvailable:true,libraryRoot:connection.root,scopeKey:'scope'});knowledgeApi.readerState=async()=>state;knowledgeApi.compositePending=async()=>null;
 const review:KnowledgeRelationsReview={id:'review',path:'notes/page.md',createdAt:Date.now(),sources:[{path:'notes/page.md',sha256:sha}],warnings:[],suggestions:[{id:'suggestion',level:'L2',targetPath:'notes/page.md',section:'关系',reason:'选定页面包含显式引用',risk:'引用不证明结论一致',originalContent:before,content:after,sourceSha256:sha,status:'pending',targetLayer:'unknown'}]};
 knowledgeApi.relationsPrepare=async input=>{calls.push('prepare');assert.equal(input.path,'notes/page.md');assert.equal(input.expectedSourceSha256,sha);return review;};knowledgeApi.relationsStage=async input=>{calls.push('stage');assert.deepEqual(input,{reviewId:'review',suggestionId:'suggestion'});staged=true;return{path:'notes/page.md',status:'staged'};};knowledgeApi.relationsStatus=async()=>({...review,suggestions:review.suggestions.map(s=>({...s,status:saved?'saved' as const:staged?'staged' as const:'pending' as const}))});
 const preview={previewId:'native-preview',previewHash:'c'.repeat(64),path:'notes/page.md',originalContent:before,content:after,sha256:sha,expiresAt:Date.now()+600000,expectedVersions:[sha],backupPath:'/fixture/app/backup',steps:[{type:'ordinary' as const,before,after}]};
 knowledgeApi.compositePrepare=async()=>{calls.push('native-preview');return preview;};knowledgeApi.compositeConfirm=async input=>{calls.push('native-confirm');assert.equal(input.confirmed,true);confirmed++;if(confirmed===1)return{...preview,status:'partial',remainingContent:after,currentSha256:sha,steps:[{...preview.steps[0]!,status:'failed',error:'暂时无法保存'}]};saved=true;return{...preview,status:'saved',remainingContent:after,currentSha256:'b'.repeat(64),steps:[{...preview.steps[0]!,status:'saved'}]};};
 const host=document.createElement('div');document.body.append(host);const {createRoot}=await import('react-dom/client');const root=createRoot(host),button=(label:string)=>[...document.querySelectorAll<HTMLButtonElement>('button')].find(n=>n.textContent===label||(label==='notes'&&n.textContent?.endsWith(label)))!;
 try{
  await act(async()=>root.render(<KnowledgeContentModule onSettings={()=>{}}/>));await act(async()=>button('notes').click());await act(async()=>button('page').click());await act(async()=>button('关系与索引').click());
  assert.ok(document.querySelector('[aria-label="关系与索引审阅"]'));await act(async()=>button('生成关系与索引建议').click());assert.equal(staged,false);assert.match(document.body.textContent!,/层级未知/);assert.equal(calls.includes('native-preview'),false);
  await act(async()=>button('选择此建议并预览原文').click());assert.equal(staged,true);assert.equal(saved,false);assert.ok(calls.includes('native-preview'));assert.ok(document.querySelector('[aria-label="确认修改知识页"]'));assert.equal(calls.includes('native-confirm'),false);
  await act(async()=>button('确认修改原知识页').click());assert.equal(saved,false);assert.match(document.body.textContent!,/部分区域尚未保存/);
  await act(async()=>button('核对并继续未保存部分').click());assert.equal(saved,true);assert.equal(confirmed,2);assert.ok(document.body.textContent?.includes('关系'));
 }finally{await act(async()=>root.unmount());Object.assign(knowledgeApi,original);}
});
