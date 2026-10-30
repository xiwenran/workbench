import test from 'node:test';
import assert from 'node:assert/strict';
import {parseHTML} from 'linkedom';
import {runInNewContext} from 'node:vm';
import {publishingPageState,assertPublishingPageState,configurePublishingDeclarations} from './publishing-page-state.js';
import type {PublishingPage} from './publishing-cdp.js';
import type {PublishingTask} from './browser-publishing.js';
const task={review:{aiGenerated:false,commercial:false}} as PublishingTask;
function fixture(){
 const {document,HTMLElement}=parseHTML(`<html><body><div class="publish-page-content-base"><div class="count-tip">13 / 20</div><div class="editor-length-wrapper">94\n/1000</div></div><div class="publish-page-content-setting-content"><div class="d-select-content">添加内容类型声明</div></div><div class="permission-card-wrapper"><div class="d-select-content">公开可见</div></div><div class="custom-switch-card"><div class="custom-switch-text-content">原创声明</div><input type="checkbox"></div><div class="custom-switch-card"><div class="custom-switch-text-content">定时发布</div><input type="checkbox"></div></body></html>`);
 HTMLElement.prototype.getBoundingClientRect=()=>({width:10,height:10} as DOMRect);
 for(const input of document.querySelectorAll('input'))(input as any).checked=false;
 const read=()=>JSON.parse(JSON.stringify(runInNewContext(publishingPageState,{document,getComputedStyle:()=>({display:'block',visibility:'visible',opacity:'1'})})));
 return {document,read};
}
test('读取实际计数与原生设置，计数缺失、超限和重复节点均拒绝',()=>{
 const f=fixture(),state=f.read();assert.equal(state.titleCount,13);assert.equal(state.contentCount,94);assert.doesNotThrow(()=>assertPublishingPageState(task,state));
 f.document.querySelector('.count-tip')!.textContent='21 / 20';assert.throws(f.read,/超限/);
 f.document.querySelector('.count-tip')!.textContent='13 / 20';f.document.querySelector('.editor-length-wrapper')!.remove();assert.throws(f.read,/缺失/);
 const g=fixture();g.document.querySelector('.count-tip')!.after(g.document.querySelector('.count-tip')!.cloneNode(true));assert.throws(g.read,/不唯一/);
});
test('非公开、平台定时或未经授权的原创声明阻断，AI文字不能替代平台声明',()=>{
 const state=fixture().read();for(const patch of [{visibility:'仅自己可见'},{scheduled:true},{original:true},{titleLimit:30},{declarations:['未知']}])assert.throws(()=>assertPublishingPageState(task,{...state,...patch}));
 const ai={review:{aiGenerated:true,commercial:false}} as PublishingTask;
 assert.throws(()=>assertPublishingPageState(ai,state),/原生内容声明/);
 assert.doesNotThrow(()=>assertPublishingPageState(ai,{...state,declarations:['笔记含AI合成内容']}));
 const commercial={review:{aiGenerated:false,commercial:true}} as PublishingTask;
 assert.doesNotThrow(()=>assertPublishingPageState(commercial,{...state,declarations:['内容包含营销广告']}));
});
test('只为已确认的单项性质选择平台声明，已有不同声明和双项性质不覆盖',async()=>{
 let state=fixture().read(),clicks=0;
 const ai={review:{aiGenerated:true,commercial:false}} as PublishingTask;
 const page={evaluate:async()=>state,click:async(expression:string)=>{clicks++;if(expression.includes('.d-option-content'))state={...state,declarations:['笔记含AI合成内容']};},wait:async()=>true};
 await configurePublishingDeclarations(page as unknown as PublishingPage,ai);assert.equal(clicks,3);assert.deepEqual(state.declarations,['笔记含AI合成内容']);
 await configurePublishingDeclarations(page as unknown as PublishingPage,ai);assert.equal(clicks,4);
 await assert.rejects(configurePublishingDeclarations(page as unknown as PublishingPage,task),/已有其他/);assert.equal(clicks,5);
 await assert.rejects(configurePublishingDeclarations(page as unknown as PublishingPage,{review:{aiGenerated:true,commercial:true}} as PublishingTask),/单项选择/);assert.equal(clicks,5);
});
