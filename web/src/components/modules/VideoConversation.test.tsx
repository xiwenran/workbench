import test from 'node:test';import assert from 'node:assert/strict';
import React,{act} from 'react';import {parseHTML} from 'linkedom';
import {ConversationModule} from './ConversationModule.js';import {conversationApi} from '../../lib/conversation-api.js';
import type {BootstrapState} from '../../shared/contracts.js';
import {codexAccountApi} from '../../lib/codex-account-api.js';

test('视频复用完整会话组件发送到所属视频，不新建普通线程',async context=>{
  context.mock.method(codexAccountApi,'subscribe',()=>()=>{});
  const {window}=parseHTML('<html><body></body></html>');window.document.oninput=null;
  Object.defineProperty(window,'location',{value:{protocol:'http:'},configurable:true});
  window.requestAnimationFrame = () => 0;
  window.cancelAnimationFrame = () => {};
  const storage=new Map<string,string>();Object.defineProperty(window,'localStorage',{value:{getItem:(key:string)=>storage.get(key)??null,setItem:(key:string,value:string)=>storage.set(key,value)},configurable:true});
  Object.assign(globalThis,{React,window,document:window.document,HTMLElement:window.HTMLElement,HTMLInputElement:window.HTMLInputElement,HTMLTextAreaElement:window.HTMLTextAreaElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});Object.defineProperty(globalThis,'navigator',{value:window.navigator,configurable:true});
  context.mock.method(conversationApi,'preferences',async()=>({pinnedThreads:[],collapsedCwds:[]}));context.mock.method(conversationApi,'savePreferences',async value=>value);
  context.mock.method(conversationApi,'clientState',async()=>({}));context.mock.method(conversationApi,'saveClientState',async()=>({}));
  context.mock.method(conversationApi,'skills',async cwd=>({cwd,skills:[],errors:[]}));
  context.mock.method(conversationApi,'list',async()=>({threads:[],nextCursor:null}));
  context.mock.method(conversationApi,'readCollaboration',async()=>({tasks:[],messages:[],questions:[]}));
  context.mock.method(conversationApi,'readPage',async id=>({thread:{id,cwd:'/work/video/v',status:'idle'},link:{threadId:id,cwd:'/work/video/v',createdAt:'now',continuousWorkflow:true,taskId:'v',workflowKind:'text',workflowExecution:{model:'confirmed',effort:'medium'},workflowTurnId:'old'},turns:[{id:'old',status:'completed',items:[]}],nextCursor:null,eventCursor:0,eventEpoch:'probe',historyMode:'native'}));
  context.mock.method(conversationApi,'events',()=>()=>{});
  let generic=0;context.mock.method(conversationApi,'start',async()=>{generic++;throw new Error('不应创建普通线程');});context.mock.method(conversationApi,'send',async()=>{generic++;throw new Error('不应普通发送');});
  const sent:string[]=[];let stopped=0;
  const controlled={threadId:'video-creator',disabled:false,send:async(text:string)=>{sent.push(text);return {turnId:'new-video-turn'};},stop:async()=>{stopped++;}};
  const {createRoot}=await import('react-dom/client');const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
  try{
    await act(async()=>root.render(<ConversationModule bootstrap={{settings:{projectRoot:'/work'},projects:[]} as unknown as BootstrapState} embedded selectedProjectId="p" openThreadRequest={{requestId:'open-video',threadId:'video-creator',cwd:'/work/video/v'}} controlledWorkflow={controlled} />));
    const textarea=host.querySelector('.conversation__composer textarea') as HTMLTextAreaElement;
    const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!;
    await act(async()=>{setter.call(textarea,'把第一句改短一些');textarea.dispatchEvent(new window.Event('input',{bubbles:true}));});
    await act(async()=>{host.querySelector<HTMLButtonElement>('.conversation__send')!.click();});
    assert.deepEqual(sent,['把第一句改短一些']);assert.equal(generic,0);assert.equal(stopped,0);
  }finally{await act(async()=>root.unmount());}
});
