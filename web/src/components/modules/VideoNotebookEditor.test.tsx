import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {parseHTML} from 'linkedom';
import {VideoNotebookEditor} from './VideoNotebookEditor.js';
import type {VideoDocument} from '@core/video-types.js';

test('手绘编排按需打开共用弹窗，取消保留原文，非法时间不应用，合法修改交给统一保存',async()=>{
 const {window}=parseHTML('<html><body></body></html>');window.document.oninput=null;
 Object.defineProperty(window,'location',{configurable:true,value:{protocol:'http:'}});
 Object.assign(globalThis,{React,window,document:window.document,HTMLElement:window.HTMLElement,HTMLInputElement:window.HTMLInputElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:window.navigator});
 const video={shots:[{seconds:10}],assets:[],referenceAssetIds:[],drawingOverlays:[{id:'note',kind:'handwriting',text:'先听再决定',size:42,start:5,drawEnd:7,end:10,frame:{x:.55,y:.2,w:.4,h:.15}}]} as unknown as VideoDocument;
 let changed:Partial<VideoDocument>|undefined,saved=0;
 const {createRoot}=await import('react-dom/client');const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
 const button=(name:string)=>[...document.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent===name)!;
 const input=(label:string)=>[...document.querySelectorAll('label')].find(l=>l.textContent?.startsWith(label))!.querySelector('input')!;
 async function fill(label:string,value:string){const el=input(label);if(!el.type)el.type='text';await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(el,value);el.dispatchEvent(new window.Event('input',{bubbles:true}));});}
 try{
  await act(async()=>root.render(<VideoNotebookEditor video={video} disabled={false} unsaved onChange={v=>changed=v} onSave={()=>saved++}/>));
  assert.equal(document.querySelector('[role=dialog]'),null);
  await act(async()=>host.querySelector<HTMLButtonElement>('.video-notebook-list button')!.click());assert.equal(document.querySelector('[role=dialog]')?.getAttribute('aria-label'),'编辑手写批注');
  await fill('批注内容','试听后判断');await act(async()=>button('取消').click());assert.equal(changed,undefined);
  await act(async()=>host.querySelector<HTMLButtonElement>('.video-notebook-list button')!.click());assert.equal(input('批注内容').value,'先听再决定');
  await fill('开始（秒）','9');await act(async()=>document.querySelector('form')!.dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true})));assert.ok(document.querySelector('[role=alert]'));assert.equal(changed,undefined);
  await fill('开始（秒）','5');await fill('批注内容','试听后判断');await act(async()=>document.querySelector('form')!.dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true})));assert.equal(changed?.drawingOverlays?.[0]?.text,'试听后判断');assert.equal(document.querySelector('[role=dialog]'),null);
  await act(async()=>button('保存手绘编排').click());assert.equal(saved,1);
 }finally{await act(async()=>root.unmount());host.remove();}
});
