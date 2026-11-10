import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {createZhifaRuntime} from '../vendor/zhifa/integration-runtime.mjs';
const require=createRequire(import.meta.url);
const {digest,providerRejection,legacyRejection,installFeishuReadRecovery}=require('./zhifa-publish-recovery.cjs');
const account='fixture-account',name='测试账号',publishTimeMs=Date.now()-86400000;
const record={recordId:'fixture-record',title:'恢复测试',description:'测试正文',tags:[],attachments:[],videoCover:[],contentType:'图文',xiaohongshuAccount:name,xiaohongshuStatus:'待发布',xiaohongshuPublishChannel:'蚁小二',publishTime:new Date(publishTimeMs).toISOString(),serverModifiedTime:1};
function fixture({state='unknown',taskId=null,status='allsuccessful',createdAgo=600000}={}){
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'publish-recovery-')));
 const runtime=createZhifaRuntime({root,publishFactsRoot:path.join(root,'facts'),config:{feishu:{appId:'fixture-app',appSecret:'fixture-secret',appToken:'fixture-base',tableId:'fixture-table'},yixiaoer:{},isMasterPublisher:true,accountMapping:{xiaohongshu:{[name]:account}}}});
 runtime.authorize('xiaohongshu',[name],{[name]:account});
 const scheduler=runtime.getScheduler(),publisher=runtime.publisher,store=scheduler.publishAttempts;
 let current=structuredClone(record);
 scheduler.activePlatforms=['xiaohongshu'];scheduler.loadCurrentPendingRecord=async()=>structuredClone(current);scheduler.feishu.downloadAllAttachments=async()=>[];
 const scope=scheduler.getPublishScope(record,'xiaohongshu');
 const snapshot={status:'待发布',accountId:account,accountName:name,contentHash:publisher.computeContentHash(record),publishTimeMs,observedVersion:1};
 store.now=()=>Date.now()-createdAgo;
 const permit=store.observeRecord(scope,{status:'待发布',modifiedTime:1}),attempt=store.claim(scope,permit.permitId,snapshot);
 store.beginSubmission(scope,attempt.attemptId,snapshot);
 if(taskId)store.recordAccepted(scope,attempt.attemptId,{taskId});
 if(state==='failed_confirmed')store.recordFinalOutcome(scope,attempt.attemptId,{taskId,outcome:state});
 else if(state==='unknown')store.recordUnknown(scope,attempt.attemptId,'蚁小二API错误: read ETIMEDOUT');
 store.now=Date.now;
 const calls={queries:0,submits:0,syncs:0,snapshots:[]};
 let tasks=taskId?[{id:taskId,title:record.title,platformAccountId:account,taskSetStatus:status}]:[];
 publisher.getAllPublishTasks=async()=>{calls.queries++;return structuredClone(tasks)};
 publisher.publishRecord=async item=>{
  calls.submits++;
  const nextSnapshot={status:'待发布',accountId:account,accountName:item.xiaohongshuAccount,contentHash:publisher.computeContentHash(item),publishTimeMs:new Date(item.publishTime).getTime(),observedVersion:item.serverModifiedTime??item.modifiedTime??null};
  calls.snapshots.push(nextSnapshot);
  const fresh=store.claim(scope,store.read(scope).currentPermitId,nextSnapshot);
  store.beginSubmission(scope,fresh.attemptId,nextSnapshot);store.recordAccepted(scope,fresh.attemptId,{taskId:'new-task-'+calls.submits});
  tasks=[{id:'new-task-'+calls.submits,title:item.title,platformAccountId:account,taskSetStatus:'publishing'}];
  return [{scope,attemptId:fresh.attemptId}];
 };
 scheduler.syncAttemptResult=async()=>{calls.syncs++};
 const run=(recovery,next=current)=>scheduler.processSingleRecord(structuredClone(next),{recoverBeforePublish:true,recovery,recoveryRun:{tasks:null},generation:scheduler.workGeneration,revalidate:true});
 return{root,runtime,scheduler,publisher,store,scope,attempt,calls,run,setTasks:v=>{tasks=v},setRecord:v=>{current=structuredClone(v)}};
}
test('共用规则下原篇未知仍冻结，独立新篇允许，相同内容换记录继续拒绝',()=>{
 const f=fixture(),snapshot=f.store.read(f.scope).attempts[f.attempt.attemptId].snapshot;
 const next={...f.scope,recordId:'another-record'},permit=f.store.observeRecord(next,{status:'待发布',modifiedTime:1});
 assert.throws(()=>f.store.claim(next,permit.permitId,snapshot),/相同内容/);
 const fresh=f.store.claim(next,permit.permitId,{...snapshot,contentHash:'independent-content'});
 assert.equal(fresh.state,'claimed');
 assert.throws(()=>f.store.claim(f.scope,f.store.read(f.scope).currentPermitId,snapshot),/占用/);
 assert.equal(f.store.read(f.scope).attempts[f.attempt.attemptId].state,'unknown');f.runtime.dispose();
});
test('原篇已发布即使签发人工许可仍不能重发，原发布事实保留',()=>{
 const f=fixture({taskId:'published-task',state:'accepted'}),snapshot=f.store.read(f.scope).attempts[f.attempt.attemptId].snapshot;
 f.store.recordFinalOutcome(f.scope,f.attempt.attemptId,{taskId:'published-task',outcome:'published'});
 assert.throws(()=>f.store.claim(f.scope,f.store.read(f.scope).currentPermitId,snapshot),/占用/);
 const permit=f.store.issuePermit(f.scope,{source:'manual',intentId:'another-round'});
 assert.throws(()=>f.store.claim(f.scope,permit.permitId,snapshot),/发布成功事实/);
 assert.equal(f.store.read(f.scope).attempts[f.attempt.attemptId].state,'published');f.runtime.dispose();
});
for(const [status,key]of [['allsuccessful','published'],['publishing','submitted']])test('原任务'+status+'只恢复跟踪',async()=>{const f=fixture({taskId:'old-task',status});assert.equal((await f.run())[key],1);assert.equal(f.calls.submits,0)});
test('确认失败后同一次补发恢复新轮，原回执保留',async()=>{const f=fixture({taskId:'old-task',status:'allfailed'});assert.equal((await f.run()).submitted,1);assert.equal(f.calls.submits,1);assert.equal(f.store.read(f.scope).attempts[f.attempt.attemptId].state,'failed_confirmed')});
test('无编号超时后按当前记录直接补发，重放不重复发送',async()=>{
 const f=fixture();assert.equal((await f.run()).submitted,1);assert.equal(f.calls.submits,1);
 assert.equal((await f.run()).submitted,1);assert.equal(f.calls.submits,1);
});
test('失败后飞书改回待发布且版本变化时按当前记录补发',async()=>{
 const f=fixture({taskId:'old-task',status:'allfailed',state:'failed_confirmed'});
 const updated={...record,serverModifiedTime:2,tags:['新标签'],description:'改后的正文'};
 f.setRecord(updated);
 assert.equal((await f.run()).submitted,1);assert.equal(f.calls.submits,1);
 assert.equal(f.calls.snapshots[0].observedVersion,2);
 assert.equal(f.calls.snapshots[0].contentHash,f.publisher.computeContentHash(updated));
 assert.notEqual(f.calls.snapshots[0].contentHash,f.store.read(f.scope).attempts[f.attempt.attemptId].snapshot.contentHash);
});
test('原任务已发布只同步不重发，即使记录版本已变化',async()=>{
 const f=fixture({taskId:'published-task',status:'allsuccessful'});
 f.setRecord({...record,serverModifiedTime:9,tags:['改过']});
 assert.equal((await f.run()).published,1);assert.equal(f.calls.submits,0);assert.equal(f.calls.syncs,1);
});
test('原任务编号已不在核单结果中时按当前记录补发',async()=>{
 const f=fixture({taskId:'missing-task',status:'publishing'});
 f.setTasks([]);
 assert.equal((await f.run()).submitted,1);assert.equal(f.calls.submits,1);
});
test('同名已发布任务只同步不重发，执行中的同名任务暂缓',async()=>{
 const published=fixture();published.setTasks([{id:'matching-task',title:record.title,platformAccountId:account,taskSetStatus:'allsuccessful'}]);
 assert.equal((await published.run()).published,1);assert.equal(published.calls.submits,0);
 const running=fixture();running.setTasks([{id:'running-task',title:record.title,platformAccountId:account,taskSetStatus:'publishing'}]);
 assert.equal((await running.run()).deferred,1);assert.equal(running.calls.submits,0);
});
test('核单失败、停止和刚提交的未知请求均不放行',async()=>{
 const f=fixture();f.publisher.getAllPublishTasks=async()=>{throw new Error('分页不完整')};assert.equal((await f.run()).deferred,1);assert.equal(f.calls.submits,0);
 const young=fixture({createdAgo:1000});assert.equal((await young.run()).deferred,1);assert.equal(young.calls.submits,0);
 young.scheduler.stopRequested=true;assert.equal((await young.run()).deferred,1);assert.equal(young.calls.submits,0);
});
test('关联失败任务后仍检查其他执行中任务，昵称任务和缺账号任务不能当作查无',async()=>{
 const f=fixture();f.setTasks([{id:'failed-task',title:record.title,platformAccountId:account,taskSetStatus:'allfailed'},{id:'running-task',title:record.title,nickName:name,taskSetStatus:'publishing'}]);
 assert.equal((await f.run()).deferred,1);assert.equal(f.calls.submits,0);
 const unknown=fixture();unknown.setTasks([{id:'no-account',title:record.title,taskSetStatus:'publishing'}]);
 assert.equal((await unknown.run()).deferred,1);assert.equal(unknown.calls.submits,0);
});
test('真实立即补发入口自动核验后只发一次',async()=>{
 const f=fixture();f.scheduler.feishu.getPendingRecords=async()=>[structuredClone(record)];f.scheduler.feishu.parseRecord=v=>v;f.publisher.ensureLogin=async()=>{};f.scheduler.syncAccountMappingsForRecords=async()=>{};
 assert.equal((await f.scheduler.manualPublishNow()).submitted,1);
 assert.equal((await f.scheduler.publishSpecificRecord(record.recordId)).submitted,1);assert.equal(f.calls.submits,1);
});
test('原子恢复拒绝旧轮变化，通用403和超时不能冒充拒收',()=>{
 const f=fixture({taskId:'old-task'}),a=f.store.read(f.scope).attempts[f.attempt.attemptId];f.store.recordUnknown(f.scope,a.attemptId,'新结果');
 assert.throws(()=>f.store.recoverForRetry(f.scope,a.attemptId,{expectedAttemptHash:digest(a),evidence:{}}),/变化/);
 assert.equal(providerRejection({response:{status:403,data:{statusCode:403,message:'检测客户端设备未连接,请稍后再试'}}}).code,'CLIENT_OFFLINE');
 assert.equal(providerRejection(new Error('read ETIMEDOUT')),null);assert.equal(providerRejection({response:{status:403,data:{statusCode:403,message:'Forbidden'}}}),null);
});
test('旧日志按账号、标题、时间匹配结构化拒收；重复回执不采用',()=>{
 const f=fixture(),a=f.store.read(f.scope).attempts[f.attempt.attemptId];a.events.at(-1).reason='蚁小二API错误: 检测客户端设备未连接,请稍后再试';
 const block=(at,label,data)=>'\n===== ['+new Date(at).toISOString()+'] '+label+' =====\n'+JSON.stringify(data)+'\n';
 const p=block(a.createdAt-12500,'完整 payload (发往 /taskSets/v2)',{publishArgs:{accountForms:[{platformAccountId:account,contentPublishForm:{title:record.title}}]}});
 const r=block(a.events.at(-1).at-12,'蚁小二 API 失败响应',{status:403,response:{statusCode:403,message:'检测客户端设备未连接,请稍后再试'},message:a.events.at(-1).reason});
 const file=path.join(f.root,'debug.log');fs.writeFileSync(file,p+r);assert.ok(legacyRejection(file,a,record,account));assert.equal(legacyRejection(file,a,record,'other'),null);fs.writeFileSync(file,p+r+r);assert.equal(legacyRejection(file,a,record,account),null);
});
test('飞书1254607只重试GET和搜索POST，创建记录不重试',async()=>{
 for(const[method,url,n]of [['get','https://open.feishu.cn/records',3],['post','https://open.feishu.cn/records/search',3],['post','https://open.feishu.cn/records',1]]){
  let calls=0;class Feishu{async requestWithRetry(fn){return fn()}}installFeishuReadRecovery(Feishu,()=>{},async()=>{});
  const run=()=>new Feishu().requestWithRetry(async()=>{calls++;if(calls<3)throw Object.assign(new Error('not ready'),{response:{status:400,data:{code:1254607},config:{method,url}}});return{data:{code:0},config:{method,url}}});
  if(n===1)await assert.rejects(run(),/not ready/);else await run();assert.equal(calls,n);
 }
});
test('比特小红书记录由旧调度正常跳过，不进入账号白名单拒绝日志',()=>{
 const f=fixture(),logs=[];f.scheduler.log=(level,message)=>logs.push({level,message});
 const bit={...record,xiaohongshuAccount:'非蚁小二授权账号',xiaohongshuPublishChannel:'比特浏览器'};
 const before=structuredClone(bit);
 try{assert.equal(f.scheduler.filterAutoPublishRecord(bit),null);assert.deepEqual(logs,[]);assert.deepEqual(bit,before);assert.equal(f.calls.submits,0)}finally{f.runtime.dispose()}
});
test('空渠道和蚁小二小红书账号继续按白名单拒绝，授权账号仍可筛选',()=>{
 const f=fixture(),logs=[];f.scheduler.log=(level,message)=>logs.push({level,message});
 try{
  for(const channel of [undefined,'','蚁小二']){
   logs.length=0;
   assert.equal(f.scheduler.filterAutoPublishRecord({...record,xiaohongshuAccount:'未授权账号',xiaohongshuPublishChannel:channel}),null);
   assert.ok(logs.some(log=>log.level==='warn'&&/账号白名单拒绝：小红书/.test(log.message)));
  }
  logs.length=0;const allowed=f.scheduler.filterAutoPublishRecord(structuredClone(record));
  assert.equal(allowed.xiaohongshuAccount,name);assert.deepEqual(logs,[]);assert.equal(f.calls.submits,0);
 }finally{f.runtime.dispose()}
});
test('混合记录跳过比特小红书，抖音独立保留授权与拒绝检查',()=>{
 const f=fixture(),logs=[];f.scheduler.log=(level,message)=>logs.push({level,message});
 f.scheduler.activePlatforms=['xiaohongshu','douyin'];f.runtime.authorize('douyin',['抖音测试账号'],{'抖音测试账号':'fixture-douyin'});
 const mixed={...record,xiaohongshuAccount:'非蚁小二授权账号',xiaohongshuPublishChannel:'比特浏览器',douyinAccount:'抖音测试账号',douyinStatus:'待发布'};
 try{
  const allowed=f.scheduler.filterAutoPublishRecord(mixed);
  assert.equal(allowed.xiaohongshuAccount,'');assert.equal(allowed.xiaohongshuStatus,'');
  assert.equal(allowed.douyinAccount,mixed.douyinAccount);assert.equal(allowed.douyinStatus,'待发布');
  assert.equal(f.scheduler.shouldUseYixiaoer(allowed),true);assert.deepEqual(logs,[]);
  assert.equal(f.scheduler.filterAutoPublishRecord({...mixed,douyinAccount:'未授权抖音账号'}),null);
  assert.ok(logs.some(log=>/账号白名单拒绝：抖音/.test(log.message)));
  assert.equal(logs.some(log=>/账号白名单拒绝：小红书/.test(log.message)),false);assert.equal(f.calls.submits,0);
 }finally{f.runtime.dispose()}
});
