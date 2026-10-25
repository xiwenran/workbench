import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {parseHTML} from 'linkedom';
import {knowledgeApi} from '../lib/knowledge-api.js';
import {KnowledgeContentModule} from './modules/KnowledgeContentModule.js';
import type { KnowledgeAttachmentPreview } from '@core/knowledge-attachments.js';

test('真实知识页工具栏→项目文件选择→预览→本人点击确认→复制关联→只读核对',async()=>{
 const original={...knowledgeApi};const calls:string[]=[];const {window}=parseHTML('<html><body></body></html>');window.document.oninput=null;
 Object.defineProperty(window,'location',{configurable:true,value:{protocol:'http:'}});
 Object.defineProperty(window,'localStorage',{configurable:true,value:{getItem:()=>null,setItem:()=>{},removeItem:()=>{}}});
 Object.assign(globalThis,{window,document:window.document,React,HTMLElement:window.HTMLElement,HTMLInputElement:window.HTMLInputElement,HTMLTextAreaElement:window.HTMLTextAreaElement,Event:window.Event,Node:window.Node,ResizeObserver:class{observe(){}disconnect(){}},IS_REACT_ACT_ENVIRONMENT:true});Object.defineProperty(globalThis,'navigator',{configurable:true,value:window.navigator});
 const connection={root:'/fixture/vault',allowedDirectories:['notes'],enabled:true,readonly:true as const,id:'library',authorizationRevision:'revision'};
 knowledgeApi.status=async()=>({configured:true,connection,health:{ok:true}});
 knowledgeApi.libraries=async()=>({activeId:'library',libraries:[{...connection,health:{ok:true}}]});
 knowledgeApi.listPage=async()=>({entries:[{path:'notes/页.md',name:'页.md',type:'file' as const}],scanned:1,total:1,nextCursor:null});
 const state={documentId:'document',libraryId:'reader-library',path:'notes/页.md',revision:0,archived:false,annotations:[]};
 knowledgeApi.readerDocument=async()=>({document:{path:'notes/页.md',name:'页.md',content:'# 知识页正文',sha256:'a'.repeat(64)},state,editingAvailable:true,libraryRoot:connection.root,scopeKey:'scope'});
 knowledgeApi.readerState=async()=>state;
 knowledgeApi.attachmentBrowse=async input=>{calls.push('browse');assert.equal(input.projectId,'project');return{entries:[{name:'产品说明.pdf',path:'产品说明.pdf',type:'file' as const}],directories:[],allowedDirectories:['notes'],directory:input.directory,sourceDirectory:input.sourceDirectory};};
 const preview:KnowledgeAttachmentPreview={previewId:'plan',libraryRoot:'/fixture/vault',projectName:'project',previewHash:'b'.repeat(64),projectId:'project',sourcePath:'产品说明.pdf',sourceSha256:'c'.repeat(64),bytes:42,targetPath:'notes/产品说明.pdf',pagePath:'notes/页.md',pageSha256:'a'.repeat(64),reference:'[产品说明.pdf](产品说明.pdf)',content:'# 知识页正文\n\n[产品说明.pdf](产品说明.pdf)\n',expiresAt:Date.now()+600000};
 knowledgeApi.attachmentPreview=async input=>{calls.push('preview');assert.equal(input.sourcePath,'产品说明.pdf');return preview;};
 knowledgeApi.attachmentConfirm=async input=>{calls.push('confirm');assert.deepEqual(input,{previewId:'plan',expectedPreviewHash:'b'.repeat(64),confirmed:true});return{previewId:'plan',status:'saved',targetPath:preview.targetPath,pagePath:preview.pagePath,sourceSha256:preview.sourceSha256};};
 knowledgeApi.attachmentReconcile=async()=>{calls.push('reconcile');return{previewId:'plan',status:'saved',targetPath:preview.targetPath,pagePath:preview.pagePath,sourceSha256:preview.sourceSha256,attachment:'verified',page:'linked'};};
 const host=document.createElement('div');document.body.append(host);const {createRoot}=await import('react-dom/client');const root=createRoot(host);const button=(label:string)=>[...document.querySelectorAll<HTMLButtonElement>('button')].find(n=>n.textContent===label||(label==='notes'&&n.textContent?.endsWith(label)))!;
 try{await act(async()=>root.render(<KnowledgeContentModule onSettings={()=>{}} selectedProjectId="project"/>));await act(async()=>button('notes').click());await act(async()=>button('页').click());assert.ok(button('关联项目附件'));await act(async()=>button('关联项目附件').click());assert.ok(document.querySelector('[aria-label="项目附件审阅"]'));assert.equal(calls.includes('confirm'),false);await act(async()=>button('选择资料：产品说明.pdf').click());await act(async()=>button('预览复制与关联').click());assert.equal(calls.includes('confirm'),false);assert.ok(document.querySelector('pre')?.textContent?.includes('产品说明.pdf'));await act(async()=>button('确认复制并关联本页').click());assert.equal(calls.filter(c=>c==='confirm').length,1);await act(async()=>button('核对实际结果').click());assert.ok(document.body.textContent?.includes('已核验'));await act(async()=>button('选择另一份资料').click());await act(async()=>button('选择资料：产品说明.pdf').click());await act(async()=>button('预览复制与关联').click());knowledgeApi.attachmentConfirm=async()=>{calls.push('uncertain');throw new Error('连接中断，结果未知');};await act(async()=>button('确认复制并关联本页').click());assert.equal(button('确认复制并关联本页'),undefined);assert.ok(document.body.textContent?.includes('勿重复复制'));assert.equal(calls.filter(c=>c==='uncertain').length,1);}
 finally{await act(async()=>root.unmount());Object.assign(knowledgeApi,original);}
});
