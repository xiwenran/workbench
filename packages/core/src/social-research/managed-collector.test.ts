import test from 'node:test';
import assert from 'node:assert/strict';
import type {RuntimeComponentHost} from '../runtime-component-host.js';
import {managedResearchCollector} from './managed-collector.js';
import {mkdtemp} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const emptyRoot=()=>mkdtemp(path.join(os.tmpdir(),'research-managed-'));

test('缺组件时明确不可用，不选择源码环境',async()=>{
  const collector=managedResearchCollector(await emptyRoot());
  assert.equal((await collector.environment('douyin')).available,false);
  await assert.rejects(collector.collect('douyin','detail','https://www.douyin.com/video/7692693299932548371',1),(e:any)=>e.code==='runtime_unavailable');
});
test('环境读取不触发下载，后续准备状态每次重新读取',async()=>{
  let state='not_prepared',ensures=0;
  const host={status:async()=>({components:[{id:'social-research',supported:true,state,message:'等待准备'}]}),ensure:async()=>{ensures++;throw Error('not reached')}} as unknown as RuntimeComponentHost;
  const collector=managedResearchCollector(await emptyRoot(),host);
  assert.equal((await collector.environment('xhs')).state,'not_prepared');assert.equal(ensures,0);
  state='ready';assert.equal((await collector.environment('xhs')).state,'unavailable');assert.equal(ensures,0);
});
test('准备失败保留原因，等待共享组件时停止采集可立即返回',{timeout:2000},async()=>{
  const root=await emptyRoot();
  const failed=managedResearchCollector(root,{ensure:async()=>{throw Error('组件摘要不符')}} as unknown as RuntimeComponentHost);
  await assert.rejects(failed.collect('douyin','detail','https://www.douyin.com/video/7692693299932548371',1),(e:any)=>e.code==='runtime_unavailable'&&e.message==='组件摘要不符');
  let finish!:()=>void;let calls=0;
  const pending=new Promise<any>(resolve=>{finish=()=>resolve({})});
  const collector=managedResearchCollector(root,{ensure:()=>{calls++;return pending}} as unknown as RuntimeComponentHost);
  const controller=new AbortController(),request=collector.collect('douyin','detail','https://www.douyin.com/video/7692693299932548371',1,controller.signal);
  controller.abort();await assert.rejects(request,{name:'AbortError'});assert.equal(calls,1);finish();
});
