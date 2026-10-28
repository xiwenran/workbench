import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rename, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OperationsFeedbackService, type SourceBatch } from './operations-feedback.js';
import type { FeedbackMapping } from './operations-feedback-import.js';
import { PublishingSafetyStop } from './publishing-safety.js';

const mapping:FeedbackMapping={postId:'postId',title:'title',url:'url',publishedAt:'publishedAt',views:'views',likes:'likes',comments:'comments',saves:'saves',shares:'shares'};
const batch=(revision=0,bindingKey='a'.repeat(64)):SourceBatch=>({text:JSON.stringify([{postId:'c'.repeat(24),title:'隔离作品',url:`https://www.xiaohongshu.com/explore/${'c'.repeat(24)}`,publishedAt:null,views:revision?12:null,likes:0,comments:2,saves:null,shares:null}]),observedAt:new Date(Date.UTC(2026,9,28,0,revision)).toISOString(),fileName:'比特作品.json',coverage:'仅本次后台可读作品',bindingKey});
async function fixture(){const root=await mkdtemp(path.join(os.tmpdir(),'ops-bitbrowser-')),other=path.join(root,'other-project');await mkdir(other);return{root,projectPath:async(id:string)=>{if(id==='owned')return root;if(id==='other')return other;throw Error('项目不存在');}};}
async function bind(service:OperationsFeedbackService,id:string){const fetched=await service.fetchBitbrowser('owned',id);const preview=await service.previewBitbrowser('owned',{token:fetched.token,mapping,basis:'lifetime',confirmedCumulative:true});await service.confirmImport('owned',preview.token);return fetched;}

test('比特预览显式来源，确认前不落指标，计划默认关闭且零值与缺失区分',async()=>{
 const f=await fixture();let calls=0;const service=new OperationsFeedbackService({projectPath:f.projectPath,bitbrowser:{fetchContents:async input=>{calls++;assert.equal(input.projectId,'owned');assert.equal(input.platform,'xhs');return batch();}}});
 try{
  const account=await service.addAccount('owned',{name:'隔离小红书',platform:'xhs',platformAccountId:'platform-one'});
  assert.equal(calls,0);const fetched=await service.fetchBitbrowser('owned',account.id);assert.equal(fetched.source,'bitbrowser');
  assert.equal((await service.view('owned')).snapshotCount,0);assert.equal(calls,1);
  await assert.rejects(service.previewYixiaoer('owned',{token:fetched.token,mapping,basis:'lifetime',confirmedCumulative:true}),/来源不符/);
  await assert.rejects(service.previewBitbrowser('other',{token:fetched.token,mapping,basis:'lifetime',confirmedCumulative:true}),/不属于/);
  await assert.rejects(service.previewBitbrowser('owned',{token:fetched.token,mapping,basis:'lifetime',confirmedCumulative:false}),/累计指标/);
  const preview=await service.previewBitbrowser('owned',{token:fetched.token,mapping,basis:'lifetime',confirmedCumulative:true});assert.equal(preview.source,'bitbrowser');
  await service.confirmImport('owned',preview.token);const view=await service.view('owned');
  assert.equal(view.collectionPlans[0]?.source,'bitbrowser');assert.equal(view.collectionPlans[0]?.bindingKey,'a'.repeat(64));assert.equal(view.collectionPlans[0]?.enabled,false);
  assert.equal(view.publications[0]?.latest?.source.kind,'bitbrowser');assert.equal(view.publications[0]?.latest?.metrics.views.value,null);assert.equal(view.publications[0]?.latest?.metrics.likes.value,0);
  await Promise.all(Array.from({length:10},()=>service.view('owned')));assert.equal(calls,1);
 }finally{service.dispose();}
});
test('比特collect仅用绑定来源，绑定变更停用计划不切蚁小二，重开保留来源',async()=>{
 const f=await fixture();let revision=0,binding='a'.repeat(64),yix=0;const expected:Array<string|undefined>=[];
 const options={projectPath:f.projectPath,bitbrowser:{fetchContents:async(input:{expectedBindingKey?:string})=>{expected.push(input.expectedBindingKey);return batch(revision++,binding);}},yixiaoer:{fetchContents:async()=>{yix++;return batch();}}};
 const service=new OperationsFeedbackService(options);
 try{
  const account=await service.addAccount('owned',{name:'绑定测试',platform:'xhs',platformAccountId:'platform-one'});await bind(service,account.id);
  await service.collectNow('owned',account.id);assert.deepEqual(expected,[undefined,'a'.repeat(64)]);
  const reopened=new OperationsFeedbackService(options);
  try{
   assert.equal((await reopened.view('owned')).collectionPlans[0]?.source,'bitbrowser');
   await reopened.setSchedule('owned',{accountId:account.id,enabled:true,intervalHours:6});binding='b'.repeat(64);
   await assert.rejects(reopened.collectNow('owned',account.id),/绑定已变化/);
   const view=await reopened.view('owned');assert.equal(view.collectionPlans[0]?.enabled,false);assert.equal(view.collectionPlans[0]?.nextRunAt,null);assert.equal(view.collectionPlans[0]?.state,'failed');assert.equal(view.snapshotCount,2);assert.equal(yix,0);
  }finally{reopened.dispose();}
 }finally{service.dispose();}
});
test('客户端前置BINDING_CHANGED同样停止计划；旧无source计划仍只走蚁小二',async()=>{
 const f=await fixture();let fail=false,yix=0;
 const service=new OperationsFeedbackService({projectPath:f.projectPath,bitbrowser:{fetchContents:async()=>{if(fail)throw Object.assign(new Error('绑定已变化'),{code:'BINDING_CHANGED'});return batch();}},yixiaoer:{fetchContents:async()=>{yix++;return batch(yix);}}});
 try{
  const account=await service.addAccount('owned',{name:'旧计划',platform:'xhs',platformAccountId:'platform-one'});await bind(service,account.id);
  await service.setSchedule('owned',{accountId:account.id,enabled:true,intervalHours:6});fail=true;await assert.rejects(service.collectNow('owned',account.id));assert.equal((await service.view('owned')).collectionPlans[0]?.enabled,false);
  const stateFile=path.join(f.root,'operations-feedback/state.json'),state=JSON.parse(await readFile(stateFile,'utf8'));delete state.collectionPlans[0].source;delete state.collectionPlans[0].bindingKey;await writeFile(stateFile,JSON.stringify(state));
  await service.collectNow('owned',account.id);assert.equal(yix,1);assert.equal((await service.view('owned')).publications[0]?.latest?.source.kind,'yixiaoer');
 }finally{service.dispose();}
});
test('来源请求同账号去重且跨账号总并发不超过2',async()=>{
 const f=await fixture();let active=0,maximum=0,calls=0,release!:()=>void,started!:()=>void;
 const gate=new Promise<void>(r=>release=r),twoStarted=new Promise<void>(r=>started=r);
 const service=new OperationsFeedbackService({projectPath:f.projectPath,bitbrowser:{fetchContents:async()=>{calls++;active++;maximum=Math.max(maximum,active);if(calls===2)started();try{await gate;return batch();}finally{active--;}}}});
 try{
  const accounts=[];for(let i=0;i<3;i++)accounts.push(await service.addAccount('owned',{name:'并发'+i,platform:'xhs',platformAccountId:'platform-'+i}));
  const requests=[service.fetchBitbrowser('owned',accounts[0]!.id),service.fetchBitbrowser('owned',accounts[0]!.id),service.fetchBitbrowser('owned',accounts[1]!.id),service.fetchBitbrowser('owned',accounts[2]!.id)];
  await twoStarted;assert.equal(active,2);release();await Promise.all(requests);assert.equal(calls,3);assert.equal(maximum,2);
 }finally{release();service.dispose();}
});
test('同一平台账号即使跨项目或来源也串行获取',async()=>{
 const f=await fixture();let active=0,maximum=0,release!:()=>void,entered!:()=>void;
 const gate=new Promise<void>(r=>release=r),firstEntered=new Promise<void>(r=>entered=r);
 const remote=async()=>{active++;maximum=Math.max(maximum,active);entered();try{await gate;return batch();}finally{active--;}};
 const service=new OperationsFeedbackService({projectPath:f.projectPath,bitbrowser:{fetchContents:remote},yixiaoer:{fetchContents:remote}});
 try{
  const a=await service.addAccount('owned',{name:'账号甲',platform:'xhs',platformAccountId:'same-platform-account'}),b=await service.addAccount('other',{name:'账号甲副本',platform:'xhs',platformAccountId:'same-platform-account'});
  const one=service.fetchBitbrowser('owned',a.id);await firstEntered;const two=service.fetchYixiaoer('other',b.id);release();await Promise.all([one,two]);assert.equal(maximum,1);
 }finally{release();service.dispose();}
});
test('同项目读取合并且返回副本；跨进程替换与损坏不被短缓存遮盖',async()=>{
 const f=await fixture();let prepares=0,blocked=false;const service=new OperationsFeedbackService({projectPath:f.projectPath,prepareStorage:async()=>{prepares++;if(blocked)throw Error('fixture storage unavailable');}});
 try{
  await service.addAccount('owned',{name:'缓存原名',platform:'xhs',platformAccountId:'cache-one'});
  const before=prepares,views=await Promise.all(Array.from({length:20},()=>service.view('owned')));assert.equal(prepares-before,1);
  views[0]!.accounts[0]!.name='外部修改';assert.equal((await service.view('owned')).accounts[0]?.name,'缓存原名');
  const other=new OperationsFeedbackService({projectPath:f.projectPath});try{await other.addAccount('owned',{name:'另一进程写入',platform:'xhs',platformAccountId:'cache-two'});}finally{other.dispose();}
  assert.equal((await service.view('owned')).accounts.length,2);
  const file=path.join(f.root,'operations-feedback/state.json'),raw=await readFile(file,'utf8'),replacement=file+'.replacement';await writeFile(replacement,'{');await rename(replacement,file);await assert.rejects(service.view('owned'));
  await writeFile(file,raw);await service.view('owned');blocked=true;await assert.rejects(service.view('owned'),/storage unavailable/);
 }finally{service.dispose();}
});
test('缓存命中仍拒绝state软链，且非小红书或缺绑定不取数保存',async()=>{
 const f=await fixture();let calls=0;const service=new OperationsFeedbackService({projectPath:f.projectPath,bitbrowser:{fetchContents:async()=>{calls++;return{...batch(),bindingKey:undefined};}}});
 try{
  const a=await service.addAccount('owned',{name:'无绑定',platform:'xhs',platformAccountId:'none'}),b=await service.addAccount('owned',{name:'抖音',platform:'douyin',platformAccountId:'douyin-one'});
  await assert.rejects(service.fetchBitbrowser('owned',b.id),/仅支持小红书/);assert.equal(calls,0);
  await assert.rejects(service.fetchBitbrowser('owned',a.id),/账号绑定/);assert.equal((await service.view('owned')).snapshotCount,0);
  const file=path.join(f.root,'operations-feedback/state.json'),retained=path.join(f.root,'retained-state.json');await rename(file,retained);await symlink(retained,file);await assert.rejects(service.view('owned'),/记录文件异常/);
 }finally{service.dispose();}
});
test('预热缓存后目录在准备步骤被替换为软链，仍拒绝读取且不动原数据',async()=>{
 const f=await fixture();let replace=false;
 const directory=path.join(f.root,'operations-feedback'),retained=path.join(f.root,'retained-feedback');
 const service=new OperationsFeedbackService({projectPath:f.projectPath,prepareStorage:async()=>{if(replace){replace=false;await rename(directory,retained);await symlink(retained,directory);}}});
 try{
  await service.addAccount('owned',{name:'受保护记录',platform:'xhs',platformAccountId:'protected'});await service.view('owned');
  const before=await readFile(path.join(directory,'state.json'),'utf8');replace=true;
  await assert.rejects(service.view('owned'),/普通目录/);
  assert.equal(await readFile(path.join(retained,'state.json'),'utf8'),before);
 }finally{service.dispose();}
});
test('比特回收出现安全验证时关闭后续计划，历史保持且不切换来源',async()=>{
 const f=await fixture();let challenge=false,bitCalls=0,yixCalls=0;
 const service=new OperationsFeedbackService({projectPath:f.projectPath,projectIds:async()=>['owned'],bitbrowser:{fetchContents:async()=>{bitCalls++;if(challenge)throw new PublishingSafetyStop('challenge');return batch();}},yixiaoer:{fetchContents:async()=>{yixCalls++;return batch();}}});
 try{
  const account=await service.addAccount('owned',{name:'安全停止测试',platform:'xhs',platformAccountId:'safety-account'});await bind(service,account.id);
  await service.setSchedule('owned',{accountId:account.id,enabled:true,intervalHours:6});
  const before=await service.view('owned');challenge=true;
  await assert.rejects(service.collectNow('owned',account.id),PublishingSafetyStop);
  const after=await service.view('owned'),plan=after.collectionPlans[0]!;
  assert.equal(plan.enabled,false);assert.equal(plan.nextRunAt,null);assert.equal(plan.state,'failed');assert.match(plan.message,/安全验证/);assert.equal(plan.source,'bitbrowser');
  assert.deepEqual(after.publications,before.publications);assert.equal(after.snapshotCount,before.snapshotCount);
  await service.runDue();assert.equal(bitCalls,2);assert.equal(yixCalls,0);
 }finally{service.dispose();}
});
