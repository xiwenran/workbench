import assert from 'node:assert/strict';
import test from 'node:test';
import React,{act} from 'react';
import {parseHTML} from 'linkedom';
import {MobileDouyinModule} from './MobileDouyinModule.js';
import {mobileDouyinApi,type PhoneWorkspace} from '../../lib/mobile-douyin-api.js';
import {conversationApi} from '../../lib/conversation-api.js';
import {codexAccountApi} from '../../lib/codex-account-api.js';
import type {BootstrapState} from '../../shared/contracts.js';

test('中栏只保留音乐与笔记，成品进入未发送草稿，发送默认绑定手机技能',async context=>{
  const {window}=parseHTML('<html><body></body></html>');window.document.oninput=null;
  Object.defineProperty(window,'location',{configurable:true,value:{protocol:'http:',hostname:'localhost',port:'5274'}});
  const values=new Map<string,string>();Object.defineProperty(window,'localStorage',{value:{getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>values.set(key,value)}});
  Object.assign(globalThis,{React,window,document:window.document,HTMLElement:window.HTMLElement,HTMLInputElement:window.HTMLInputElement,HTMLTextAreaElement:window.HTMLTextAreaElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:window.navigator});
  const workspace:PhoneWorkspace={music:[{id:'one',name:'常用短音乐',artist:'作者',seconds:26},{id:'two',name:'另一首歌'}],selectedMusicId:'one',notes:[],binding:{name:'mobile-douyin',path:'/runtime/skills/mobile-douyin/SKILL.md'}};
  const note={id:'note-one',name:'成品课题',images:[{path:'/project/0.png'}],status:'queued',previewUrl:'/preview'};
  const read=context.mock.method(mobileDouyinApi,'workspace',async()=>workspace);
  context.mock.method(mobileDouyinApi,'add',async()=>{workspace.notes=[note];return note;});
  const select=context.mock.method(mobileDouyinApi,'music',async(input)=>({music:workspace.music,selectedMusicId:input.selectedMusicId??'one'}));
  context.mock.method(codexAccountApi,'subscribe',()=>()=>{});
  context.mock.method(conversationApi,'preferences',async()=>({pinnedThreads:[],collapsedCwds:[]}));
  context.mock.method(conversationApi,'savePreferences',async value=>value);
  context.mock.method(conversationApi,'clientState',async()=>({}));context.mock.method(conversationApi,'saveClientState',async()=>({}));
  context.mock.method(conversationApi,'list',async()=>({threads:[],nextCursor:null}));context.mock.method(conversationApi,'events',()=>()=>{});
  context.mock.method(conversationApi,'skills',async(cwd:string)=>({cwd,skills:[{...workspace.binding,description:'手机',enabled:true}],errors:[]}));
  context.mock.method(conversationApi,'readPage',async(id:string)=>({thread:{id,cwd:'/project'},turns:[],nextCursor:null,eventCursor:0,eventEpoch:'test',historyMode:'native'}));
  context.mock.method(conversationApi,'start',async()=>({thread:{id:'phone-thread',cwd:'/project'}}));
  const send=context.mock.method(conversationApi,'send',async()=>{throw new Error('本地测试不操作手机');});
  const {createRoot}=await import('react-dom/client');const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
  const bootstrap={settings:{projectRoot:'/project'},projects:[{id:'p',path:'/project',name:'项目',status:'available'}]} as unknown as BootstrapState;
  try{
    await act(async()=>root.render(<MobileDouyinModule bootstrap={bootstrap} workspaceDirectories={[]} selectedProjectId="p" onSelectProject={()=>{}} incoming={{requestId:'handoff',projectId:'p',name:'成品课题',imagePaths:['/project/0.png']}}/>));
    assert.match(host.textContent!,/常用音乐/);assert.ok(host.querySelector('section[aria-label="本次笔记"]'));
    assert.equal([...host.querySelectorAll('.mobile-douyin__notes button')].filter(button=>button.textContent==='添加').length,0);
    assert.doesNotMatch(host.querySelector('aside')!.textContent!,/手机与账号|目标抖音账号|当前设备|连接状态|移到指定文件夹/);
    assert.equal(host.querySelectorAll('.conversation__composer').length,1);assert.equal(host.querySelector('.conversation__nav'),null);
    assert.match((host.querySelector('textarea') as HTMLTextAreaElement).value,/note-one/);
    assert.equal(send.mock.callCount(),0);
    const other=[...host.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent?.includes('另一首歌'))!;
    await act(async()=>other.click());assert.deepEqual(select.mock.calls[0]!.arguments,[{selectedMusicId:'two'}]);
    await act(async()=>(host.querySelector('.conversation__send') as HTMLButtonElement).click());
    assert.deepEqual(send.mock.calls[0]!.arguments[1]!.skillPaths,[workspace.binding]);
    const count=read.mock.callCount();await act(async()=>root.render(<MobileDouyinModule bootstrap={bootstrap} workspaceDirectories={[]} selectedProjectId="p" onSelectProject={()=>{}} active={false}/>));
    assert.equal(read.mock.callCount(),count);
  }finally{await act(async()=>root.unmount());}
});
