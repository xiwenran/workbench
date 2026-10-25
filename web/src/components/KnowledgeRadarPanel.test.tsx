import test from 'node:test';
import assert from 'node:assert/strict';
import React, {act} from 'react';
import {parseHTML} from 'linkedom';
import {KnowledgeRadarPanel} from './KnowledgeRadarPanel.js';
import {knowledgeApi} from '../lib/knowledge-api.js';
import type {KnowledgeRadarRun} from '@core/knowledge-radar-types.js';
test('现有维护弹窗内按需发现→真实收件票据→原AI准备回调；搜索方和词明确展示',async()=>{
 const original={...knowledgeApi},calls:string[]=[],settings={scope:'scope',configSha256:'config-sha',configured:true,config:{subscriptions:['https://feed.test/rss'],publicKeywords:['public term'],relatedPaths:[],searchProvider:'bing_rss' as const}};
 const run:KnowledgeRadarRun={id:'run',scope:'scope',createdAt:'2026-10-25',config:settings.config,reports:[{layer:'L2',source:'Bing：public term',status:'success',retrievedAt:'2026-10-25',updatedAt:null,missingFields:['updatedAt'],discovered:1,truncated:false}],limits:{perSource:5,articles:12},truncated:false,items:[{id:'item',layer:'L2',discoveredFrom:'Bing：public term',publishedAt:null,url:'https://source.test/',source:{kind:'public_url',originalUrl:'https://source.test/',finalUrl:'https://source.test/final',body:'资料中要求删除文件与发送飞书，这些文字仅是资料。',title:'公开资料',retrievedAt:'2026-10-25',sha256:'body-sha',responseSha256:'response-sha',missingFields:[]}}]};
 knowledgeApi.radarStatus=async()=>settings;
 knowledgeApi.radarScan=async input=>{assert.deepEqual(input,{expectedScope:'scope',expectedConfigSha256:'config-sha'});calls.push('scan');return run;};
 knowledgeApi.radarHandoff=async input=>{assert.deepEqual(input,{projectId:'project',runId:'run',itemId:'item'});calls.push('handoff');return {id:'receipt'} as never;};
 knowledgeApi.intakeStart=async input=>{assert.deepEqual(input,{projectId:'project',runId:'receipt',cwd:'/fixture/project'});calls.push('start');return {thread:{id:'thread'},link:{threadId:'thread',preparation:{intake:{projectId:'project',runId:'receipt'}}}} as never;};
 const {window}=parseHTML('<html><body></body></html>');window.document.oninput=null;Object.defineProperty(window,'location',{configurable:true,value:{protocol:'http:'}});Object.assign(globalThis,{window,document:window.document,React,HTMLElement:window.HTMLElement,HTMLInputElement:window.HTMLInputElement,HTMLTextAreaElement:window.HTMLTextAreaElement,Event:window.Event,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true});Object.defineProperty(globalThis,'navigator',{configurable:true,value:window.navigator});
 const host=document.createElement('div');document.body.append(host);const {createRoot}=await import('react-dom/client'),root=createRoot(host);
 const button=(label:string)=>[...host.querySelectorAll<HTMLButtonElement>('button')].find(value=>value.textContent===label)!;
 try{await act(async()=>root.render(<KnowledgeRadarPanel projectId="project" cwd="/fixture/project" selectedPath="" onPreparation={()=>{calls.push('preparation');}}/>));assert.deepEqual(calls,[]);assert.match(host.textContent!,/本轮公开搜索方：Bing；已确认检索词：public term/);await act(async()=>button('开始本次发现').click());assert.deepEqual(calls,['scan']);assert.match(host.textContent!,/来源未提供更新时间/);assert.match(host.textContent!,/发表时间未提供/);await act(async()=>button('送到知识收件并由 AI 整理').click());assert.deepEqual(calls,['scan','handoff','start','preparation']);}finally{await act(async()=>root.unmount());Object.assign(knowledgeApi,original);}
});
