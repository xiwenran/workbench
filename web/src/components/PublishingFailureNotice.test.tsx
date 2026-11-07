import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { readFile } from 'node:fs/promises';
import { PublishingFailureNotice } from './PublishingFailureNotice.js';
import { publishingWorkspaceApi as api, type PublishingWorkspaceView } from '../lib/publishing-workspace-api.js';

function sample(id:string):PublishingWorkspaceView {
 return {version:1,projectId:id,projectRoot:'/tmp/project',revision:1,schedulerRunning:false,accountStates:[],bindings:[{id:'b',name:'账号甲',platform:'xiaohongshu',channel:'bitbrowser',accountId:'uid',connectionId:'window',enabled:true}],tasks:[{id:'t',bindingId:'b',digest:'digest',scheduledAt:'2030-01-01T00:00:00Z',status:'failed',requiredAction:'login',updatedAt:'2030-01-01T00:00:00Z',task:{schemaVersion:1,taskId:'t',platform:'xiaohongshu',channel:'bitbrowser',accountId:'uid',profileId:'window',title:id+'原笔记',content:'正文',images:[]}}]};
}
function setup(){
 const {window}=parseHTML('<html><body><div id="root"></div></body></html>');
 Object.assign(globalThis,{window,document:window.document,HTMLElement:window.HTMLElement,Node:window.Node,React,IS_REACT_ACT_ENVIRONMENT:true});
 return createRoot(document.getElementById('root')!);
}
test('登录提示与未知结果区分，提示只读状态、打开任务不触发登录或发送',async()=>{
 const old={...api},root=setup(),state=sample('p1');let mutations=0,opens=0;
 api.read=async()=>state;api.mutate=async()=>{mutations++;return state;};
 try{
  await act(async()=>root.render(<PublishingFailureNotice projectId="p1" onOpenTasks={()=>{opens++;}} />));
  assert.match(document.body.textContent!,/账号甲.*p1原笔记.*尚未发出.*重新登录/);
  await act(async()=>document.querySelector('button')!.click());assert.equal(opens,1);assert.equal(mutations,0);
  await act(async()=>root.render(<PublishingFailureNotice projectId={null} />));
  state.tasks[0]!.status='unknown';
  await act(async()=>root.render(<PublishingFailureNotice projectId="p1" />));
  assert.match(document.body.textContent!,/发送结果未确认.*避免重复发布/);
  assert.doesNotMatch(document.body.textContent!,/重新登录|重试这篇/);assert.equal(mutations,0);
 }finally{await act(async()=>root.unmount());Object.assign(api,old);}
});
test('停用及切换项目不读取或展示旧项目，旧请求迟到不串线',async()=>{
 const old={...api},root=setup();let resolve!:(view:PublishingWorkspaceView)=>void,calls=0;
 api.read=async(id)=>{calls++;return id==='old'?new Promise(done=>{resolve=done;}):sample(id);};
 try{
  await act(async()=>root.render(<PublishingFailureNotice projectId="old" active={false} />));assert.equal(calls,0);
  await act(async()=>root.render(<PublishingFailureNotice projectId="old" />));
  await act(async()=>root.render(<PublishingFailureNotice projectId="new" />));
  await act(async()=>resolve(sample('old')));
  assert.match(document.body.textContent!,/new原笔记/);assert.doesNotMatch(document.body.textContent!,/old原笔记/);
  await act(async()=>root.render(<PublishingFailureNotice projectId="new" active={false} />));assert.equal(document.querySelector('[aria-label="发布提醒"]'),null);
 }finally{await act(async()=>root.unmount());Object.assign(api,old);}
});
test('旧账号异常移到发布提醒，读取失败明确提示而不伪装无异常',async()=>{
 const old={...api},root=setup(),state=sample('p1');state.tasks=[];
 state.accountStates=[{bindingId:'b',locked:false,stop:{reason:'未知结果',at:'2030-01-01T00:00:00Z'},digest:'d',attempts:[]}];
 api.read=async()=>state;
 try{
  await act(async()=>root.render(<PublishingFailureNotice projectId="p1" />));
  assert.match(document.body.textContent!,/此前一篇.*确认发送结果/);assert.doesNotMatch(document.body.textContent!,/账号已暂停|解除暂停|恢复占用/);
  await act(async()=>root.render(<PublishingFailureNotice projectId={null} />));api.read=async()=>{throw Error('offline');};
  await act(async()=>root.render(<PublishingFailureNotice projectId="p1" />));assert.match(document.body.textContent!,/无法读取/);
 }finally{await act(async()=>root.unmount());Object.assign(api,old);}
});
test('发布提醒在发布区及对应业务会话接入，任务入口复用原任务管理',async()=>{
 const conversation=await readFile(new URL('./modules/ConversationModule.tsx',import.meta.url),'utf8'),publishing=await readFile(new URL('./modules/ZhifaModule.tsx',import.meta.url),'utf8');
 assert.match(conversation,/project\?\.id === bootstrap\?\.businessWorkspaces\?\.publishing\?\.id/);
 assert.match(conversation,/active=\{active && !preparation\}/);
 assert.match(publishing,/<PublishingFailureNotice projectId=\{props.projectId\}/);
 assert.match(publishing,/<PublishingWorkspacePanel[^\n]+initialSection="tasks"/);
});
