import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { FeishuPublishingBridge, feishuPublicationIdentity } from './feishu-publishing-bridge.js';
import { PublishingWorkspaceService } from './publishing-workspace.js';
import { PublishingLedger } from './publishing-ledger.js';
import type { PublishingTask } from './browser-publishing.js';
import type { ZhifaImportInput } from './zhifa-integration-types.js';
import { PublishingSafetyStop } from './publishing-safety.js';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Xs8AAAAASUVORK5CYII=','base64');

test('未标人工核对也可建档；到点准备登录失效回写失败，登录后只重试原任务',async()=>{
 const f=await fixture();try{
  assert.equal((await f.service.view('p1')).bindings[0]!.verifiedAt,undefined);
  const id=await f.bridge.attach('p1',f.entry);
  f.row.fields['小红书发布状态']='待发布';f.setLogin(false);f.due();
  await f.service.start('p1',true);await f.service.tick('p1');f.service.stop('p1');
  let view=await f.service.view('p1');const item=view.tasks[0]!;
  assert.equal(item.status,'failed');assert.equal(item.requiredAction,'login');assert.match(item.message!,/当前要求登录/);
  assert.deepEqual(f.writes,[{id:'rec-test',status:'发布失败'}]);assert.equal(f.submits(),0);
  assert.equal((await f.service.ledger.status('xiaohongshu','authorA')).stop,undefined);
  f.setLogin(true);view=await f.service.retryPreparation('p1',view.revision,id,item.digest);
  assert.equal(view.tasks[0]!.status,'prepared');assert.equal(view.tasks.length,1);assert.equal(view.tasks[0]!.requiredAction,undefined);
  assert.match(view.tasks[0]!.message!,/改回「待发布」/);
  view=await f.service.approve('p1',view.revision,id,item.digest);
  view=await f.service.run('p1',view.revision,id);assert.equal(f.submits(),0);assert.equal(view.tasks[0]!.status,'queued');
  f.row.fields['小红书发布状态']='待发布';
  view=await f.service.run('p1',view.revision,id);assert.equal(f.submits(),1);assert.equal(view.tasks[0]!.status,'unknown');
 }finally{await f.service.dispose();}
});
test('提交前登录失效回写失败，未知提交不冒写失败',async()=>{
 const f=await fixture();try{
  const id=await f.bridge.attach('p1',f.entry);let view=await f.service.view('p1');
  view=await f.service.prepare('p1',view.revision,id);view=await f.service.approve('p1',view.revision,id,view.tasks[0]!.digest);
  f.row.fields['小红书发布状态']='待发布';f.due();f.setLogin(false);
  view=await f.service.run('p1',view.revision,id);
  assert.equal(view.tasks[0]!.status,'failed');assert.equal(view.tasks[0]!.requiredAction,'login');
  assert.equal(f.writes.at(-1)!.status,'发布失败');assert.equal(f.submits(),0);
  assert.equal((await f.service.ledger.status('xiaohongshu','authorA')).stop,undefined);
 }finally{await f.service.dispose();}
});
async function fixture(accepted = false){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'feishu-bitbridge-'));await fs.writeFile(path.join(root,'image.png'),png);
 let now=Date.parse('2030-01-01T00:00:00Z'),submits=0,prepares=0,loggedIn=true;
 let bridge:FeishuPublishingBridge;
 const service=new PublishingWorkspaceService({projectRoot:async id=>{assert.equal(id,'p1');return root;},ledger:new PublishingLedger(path.join(root,'ledger')),now:()=>now,
 beforeSubmit:(id,item)=>bridge.beforeSubmit(id,item),afterOutcome:(id,item)=>bridge.afterOutcome(id,item),
 adapter:()=>{
  const preview=(t:PublishingTask)=>({accountId:t.accountId,title:t.title,content:t.content,imageCount:1,imageKeys:[createHash('sha256').update(png).digest('hex')],targetId:'fixture-window'});
  return {account:async()=>({id:'authorA',name:'账号甲'}),close(){},prepare:async t=>{prepares++;if(!loggedIn)throw new PublishingSafetyStop('login');return preview(t);},inspect:async t=>{if(!loggedIn)throw new PublishingSafetyStop('login');return preview(t);},submit:async()=>{submits++;if(accepted)return {source:'observed-create-response' as const,postId:'a'.repeat(24),requestId:'fixture-request'};},verify:async(task:PublishingTask)=>accepted?({status:'pending' as const,source:'xiaohongshu-create-response' as const,taskId:'a'.repeat(24),accountId:task.accountId,providerStatus:'accepted' as const}):({status:'unknown' as const,reason:'隔离测试不调用真实平台'})};
 }});
 let state=await service.addBinding('p1',0,{name:'账号甲',channel:'bitbrowser',accountId:'authorA',connectionId:'fixture-window'});
 const bindingId=state.bindings[0]!.id;
 const input:ZhifaImportInput={sourceId:'s1',noteKey:'n1',platform:'xiaohongshu',channel:'bitbrowser',accountName:'账号甲',scheduledAt:'2030-01-02T08:00:00+08:00',title:'测试图文',body:'测试正文',tags:['#开发记录'],bitbrowser:{bindingId,review:{rightsConfirmed:true,factsConfirmed:true,platformRulesConfirmed:true,aiGenerated:false,commercial:false}}};
 const fields:Record<string,unknown>={'导入指纹':'a'.repeat(64),'标题':input.title,'正文':input.body,'标签':input.tags!.join('\n'),'发布时间':Date.parse(input.scheduledAt),'小红书账号':'账号甲','小红书发布渠道':'比特浏览器','小红书发布状态':'待处理','素材':[{file_token:'file-test'}]};
 const row={record_id:'rec-test',fields:structuredClone(fields)},writes:{id:string;status:string}[]=[];
 bridge=new FeishuPublishingBridge(service,{now:()=>now,rows:async()=>[row],updateStatus:async(_p,id,status)=>{writes.push({id,status});row.fields['小红书发布状态']=status;}});
 return {root,service,bridge,input,fields,row,writes,setLogin:(value:boolean)=>{loggedIn=value;},entry:{input,recordId:row.record_id,fields,images:[path.join(root,'image.png')]},submits:()=>submits,prepares:()=>prepares,due:(at=Date.parse(input.scheduledAt))=>{now=at;}};
}
test('比特导入保留素材且只创建草稿，同一飞书记录重复关联幂等',async()=>{
 const f=await fixture();try{
  const id=await f.bridge.attach('p1',f.entry);assert.equal(await f.bridge.attach('p1',f.entry),id);
  const state=await f.service.view('p1');assert.equal(state.tasks.length,1);assert.equal(state.tasks[0]!.status,'draft');assert.equal(state.schedulerRunning,false);
  assert.equal(f.prepares(),0);assert.equal(f.submits(),0);assert.equal(f.writes.length,0);
  await fs.writeFile(path.join(f.root,'image.png'),'原输入被另一轮改变');
  assert.deepEqual(await fs.readFile(state.tasks[0]!.task.images[0]!),png);
 }finally{await f.service.dispose();}
});
test('飞书查询省略空标签时可关联原记录，后续添加标签仍须重新核对',async()=>{
 const f=await fixture();try{
  f.entry.input.tags=[];
  f.entry.fields['标签']='';
  delete f.row.fields['标签'];
  const id=await f.bridge.attach('p1',f.entry);
  const state=await f.service.view('p1'),item=state.tasks.find(task=>task.id===id)!;
  assert.equal(item.status,'draft');
  assert.equal(await f.bridge.beforeSubmit('p1',item),false);
  f.row.fields['标签']='#新标签';
  await assert.rejects(f.bridge.beforeSubmit('p1',item),/变化/);
  assert.equal(f.submits(),0);
 }finally{await f.service.dispose();}
});
test('账号错配、缺内容声明、过期时间均在建档前拒绝',async()=>{
 const f=await fixture();try{
  await assert.rejects(f.bridge.validateImport('p1',{...f.input,accountName:'另一个账号'}),/绑定/);
  await assert.rejects(f.bridge.validateImport('p1',{...f.input,bitbrowser:{...f.input.bitbrowser!,review:{...f.input.bitbrowser!.review,factsConfirmed:false}}}),/声明/);
  await assert.rejects(f.bridge.validateImport('p1',{...f.input,scheduledAt:'2020-01-01T00:00:00+08:00'}),/未来/);
  const state=await f.service.view('p1');await f.service.setBindingEnabled('p1',state.revision,f.input.bitbrowser!.bindingId,false);
  await assert.rejects(f.bridge.attach('p1',f.entry),/绑定/);assert.equal(f.submits(),0);
 }finally{await f.service.dispose();}
});
test('待处理不发送，人工待发布后仍由原发布器控制一次提交，未知不重发',async()=>{
 const f=await fixture();try{
  const id=await f.bridge.attach('p1',f.entry);let view=await f.service.view('p1');
  view=await f.service.prepare('p1',view.revision,id);view=await f.service.approve('p1',view.revision,id,view.tasks[0]!.digest);f.due();
  view=await f.service.run('p1',view.revision,id);assert.equal(view.tasks[0]!.status,'queued');assert.equal(f.submits(),0);
  f.row.fields['小红书发布状态']='待发布';view=await f.service.run('p1',view.revision,id);
  assert.equal(f.submits(),1);assert.equal(view.tasks[0]!.status,'unknown');assert.equal(f.writes.length,0);
  await assert.rejects(f.service.run('p1',view.revision,id),/授权/);assert.equal(f.submits(),1);
 }finally{await f.service.dispose();}
});
test('内容、附件顺序、账号、渠道、排期任一变化均阻止发送，教师蚁小二记录不能混入',async()=>{
 const f=await fixture();try{
  const id=await f.bridge.attach('p1',f.entry);const item=(await f.service.view('p1')).tasks[0]!;
  f.row.fields['小红书发布状态']='待发布';const original=structuredClone(f.row.fields);
  for(const [key,value] of [['标题','修改后的标题'],['正文','不同正文'],['小红书账号','小陈老师'],['小红书发布渠道','蚁小二'],['发布时间',Date.parse(f.input.scheduledAt)+60_000],['素材',[{file_token:'other-file'}]]] as const){
   f.row.fields=structuredClone(original);f.row.fields[key]=value;await assert.rejects(f.bridge.beforeSubmit('p1',item),/变化/);
  }
  assert.equal(f.submits(),0);
 }finally{await f.service.dispose();}
});
test('飞书放行后同步只改时间的草稿和队列，按原任务的新时间提交一次', async () => {
  const f = await fixture(true);
  try {
    const id = await f.bridge.attach('p1', f.entry);
    const originalTime = Date.parse(f.input.scheduledAt);
    const firstTime = originalTime + 60_000;
    const nextTime = originalTime + 2 * 60_000;
    f.row.fields['发布时间'] = firstTime;
    await f.bridge.start('p1');
    const beforeSubmit = f.bridge.beforeSubmit.bind(f.bridge);
    f.bridge.beforeSubmit = async () => { throw Error('飞书暂时不可用'); };
    await f.service.tick('p1');
    assert.equal((await f.service.view('p1')).schedulerRunning, true);
    assert.equal(f.submits(), 0);
    f.bridge.beforeSubmit = beforeSubmit;
    await f.service.tick('p1');
    assert.equal((await f.service.view('p1')).tasks[0]!.status, 'draft');
    f.row.fields['小红书发布状态'] = '待发布';
    await f.service.tick('p1');
    let item = (await f.service.view('p1')).tasks[0]!;
    assert.equal(item.status, 'queued');
    assert.equal(Date.parse(item.scheduledAt), firstTime);
    f.row.fields['发布时间'] = nextTime;
    f.due(firstTime);
    await f.service.tick('p1');
    item = (await f.service.view('p1')).tasks[0]!;
    assert.equal(item.id, id);
    assert.equal(Date.parse(item.scheduledAt), nextTime);
    assert.equal(f.prepares(), 0);
    f.due(nextTime);
    await f.service.tick('p1');
    await f.service.tick('p1');
    assert.equal(f.submits(), 1);
    assert.deepEqual(f.writes, [{ id: f.row.record_id, status: '发布中' }]);
  } finally { await f.service.dispose(); }
});
test('明确成功才回写已发布，受理和未知不冒写成功，回写失败保留原提交状态',async()=>{
 const f=await fixture();try{
  const id=await f.bridge.attach('p1',f.entry);const item=structuredClone((await f.service.view('p1')).tasks[0]!);
  f.row.fields['小红书发布状态']='待发布';item.status='unknown';await f.bridge.afterOutcome('p1',item);assert.equal(f.writes.length,0);
  item.status='submitting';item.record!.evidence={status:'pending',source:'xiaohongshu-create-response',taskId:'b'.repeat(24),accountId:'authorA',providerStatus:'accepted'};
  await f.bridge.afterOutcome('p1',item);assert.equal(f.writes.at(-1)!.status,'发布中');
  item.status='published';item.record!.evidence={status:'published',source:'public-note',postId:'b'.repeat(24),url:'https://example.invalid/test',accountId:'authorA',title:item.task.title,content:item.task.content,imageCount:1,imageHashes:item.record!.imageHashes};
  await f.bridge.afterOutcome('p1',item);assert.equal(f.writes.at(-1)!.status,'已发布');
  f.row.fields['小红书发布状态']='待处理';await assert.rejects(f.bridge.afterOutcome('p1',{...item,status:'failed'}),/人工变化/);
  const bad=new FeishuPublishingBridge(f.service,{rows:async()=>[f.row],updateStatus:async()=>{throw Error('隔离回写失败');}});
  f.row.fields['小红书发布状态']='待发布';await assert.rejects(bad.afterOutcome('p1',item),/隔离回写失败/);assert.equal(f.submits(),0);
 }finally{await f.service.dispose();}
});
test('飞书富文本正常化保持内容身份，字段或素材缺失如实报错',()=>{
 const fields={'导入指纹':'a','标题':'标题','正文':'正文','标签':'','小红书账号':'账号','小红书发布渠道':'比特浏览器','发布时间':1,'素材':[{file_token:'a'},{file_token:'b'}]};
 assert.equal(feishuPublicationIdentity(fields),feishuPublicationIdentity({...fields,'标题':[{text:'标题'}]}));
 assert.notEqual(feishuPublicationIdentity(fields),feishuPublicationIdentity({...fields,'素材':[{file_token:'b'},{file_token:'a'}]}));
 assert.throws(()=>feishuPublicationIdentity({...fields,'正文':undefined}),/缺失/);
 assert.throws(()=>feishuPublicationIdentity({...fields,'素材':[]}),/缺失/);
});

test('原发布入口启动后，比特只领取关联且人工放行的草稿，不运行无关旧任务',async()=>{
 const f=await fixture();try{
  const id=await f.bridge.attach('p1',f.entry);
  let view=await f.service.view('p1');
  view=await f.service.createTask('p1',view.revision,{bindingId:f.input.bitbrowser!.bindingId,title:'其他旧任务',content:'其他正文',images:f.entry.images,scheduledAt:f.input.scheduledAt,review:f.input.bitbrowser!.review});
  const other=view.tasks.find(t=>t.id!==id)!;view=await f.service.prepare('p1',view.revision,other.id);view=await f.service.approve('p1',view.revision,other.id,other.digest);
  await f.bridge.start('p1');await f.service.tick('p1');assert.equal(f.prepares(),1);assert.equal(f.submits(),0);
  f.row.fields['小红书发布状态']='待发布';await f.service.tick('p1');view=await f.service.view('p1');assert.equal(view.tasks.find(t=>t.id===id)!.status,'queued');assert.equal(f.submits(),0);
  f.due();await f.service.tick('p1');assert.equal(f.submits(),1);await f.service.tick('p1');assert.equal(f.submits(),1);
  view=await f.service.view('p1');assert.equal(view.tasks.find(t=>t.id===other.id)!.status,'queued');
  f.bridge.stop('p1');assert.equal((await f.service.view('p1')).schedulerRunning,false);
 }finally{await f.service.dispose();}
});

test('未来排期不准备浏览器，临到执行前撤回飞书放行不发送',async()=>{
 const f=await fixture();try{
  await f.bridge.attach('p1',f.entry);f.row.fields['小红书发布状态']='待发布';await f.bridge.start('p1');await f.service.tick('p1');
  let view=await f.service.view('p1');assert.equal(view.tasks[0]!.status,'queued');assert.equal(f.prepares(),0);
  f.row.fields['小红书发布状态']='待处理';f.due();await f.service.tick('p1');assert.equal(f.prepares(),0);assert.equal(f.submits(),0);
  f.row.fields['小红书发布状态']='待发布';await f.service.tick('p1');assert.equal(f.prepares(),1);assert.equal(f.submits(),1);
 }finally{await f.service.dispose();}
});
test('飞书读取等待期间停止，后续提交数保持零',async()=>{
 const f=await fixture();try{
  const id=await f.bridge.attach('p1',f.entry);let view=await f.service.view('p1');view=await f.service.prepare('p1',view.revision,id);view=await f.service.approve('p1',view.revision,id,view.tasks[0]!.digest);
  f.row.fields['小红书发布状态']='待发布';f.due();await f.bridge.start('p1');
  const original=f.bridge.beforeSubmit.bind(f.bridge);let release!:()=>void;const gate=new Promise<void>(r=>release=r);let started!:()=>void;const seen=new Promise<void>(r=>started=r);
  f.bridge.beforeSubmit=async(project,item)=>{started();await gate;return original(project,item);};
  const running=f.service.tick('p1');await seen;f.bridge.stop('p1');release();await running;
  assert.equal(f.submits(),0);assert.equal((await f.service.view('p1')).tasks[0]!.status,'queued');
 }finally{await f.service.dispose();}
});
test('从已有执行器接管后停止，同一项目的飞书队列同样停止',async()=>{
 const f=await fixture();try{
  await f.bridge.attach('p1',f.entry);await f.service.start('p1');await f.bridge.start('p1');f.bridge.stop('p1');
  assert.equal((await f.service.view('p1')).schedulerRunning,false);assert.equal(f.submits(),0);
 }finally{await f.service.dispose();}
});
test('一条飞书内容失配仅暂停本条，其余已确认草稿继续入队',async()=>{
 const f=await fixture();try{
  const first=await f.bridge.attach('p1',f.entry);
  const secondInput={...f.input,title:'另一条图文',body:'另一条正文'};
  const secondFields={...f.fields,'导入指纹':'b'.repeat(64),'标题':secondInput.title,'正文':secondInput.body,'小红书发布状态':'待发布'};
  const secondRow={record_id:'rec-second',fields:secondFields};const rows=[f.row,secondRow];
  const bridge=new FeishuPublishingBridge(f.service,{now:()=>Date.parse('2030-01-01T00:00:00Z'),rows:async()=>rows,updateStatus:async()=>{}});
  const second=await bridge.attach('p1',{...f.entry,input:secondInput,recordId:'rec-second',fields:secondFields});
  const original=f.bridge.beforeSubmit.bind(f.bridge);f.bridge.beforeSubmit=(project,item)=>item.id===second?bridge.beforeSubmit(project,item):original(project,item);
  f.row.fields['标题']='改变了';f.row.fields['小红书发布状态']='待发布';await f.bridge.start('p1');await f.service.tick('p1');
  const state=await f.service.view('p1');assert.equal(state.tasks.find(t=>t.id===first)!.feishuReviewRequired,true);assert.equal(state.tasks.find(t=>t.id===second)!.status,'queued');assert.equal(state.schedulerRunning,true);
 }finally{await f.service.dispose();}
});
test('旧飞书记录的确认不能授权本次不同文案',async()=>{
 const f=await fixture();try{
  await assert.rejects(f.bridge.attach('p1',{...f.entry,input:{...f.input,body:'换掉的正文'}}),/本次文案/);assert.equal((await f.service.view('p1')).tasks.length,0);
 }finally{await f.service.dispose();}
});

test('飞书读取期间人工取消不会被旧队列快照覆盖或重新准备',async()=>{
 const f=await fixture();try{
  const id=await f.bridge.attach('p1',f.entry);f.row.fields['小红书发布状态']='待发布';
  let release!:()=>void;const gate=new Promise<void>(r=>release=r);let entered!:()=>void;const seen=new Promise<void>(r=>entered=r);const original=f.bridge.beforeSubmit.bind(f.bridge);
  f.bridge.beforeSubmit=async(project,item)=>{entered();await gate;return original(project,item);};
  await f.bridge.start('p1');const running=f.service.tick('p1');await seen;
  const view=await f.service.view('p1');await f.service.cancel('p1',view.revision,id);release();await running;
  assert.equal((await f.service.view('p1')).tasks[0]!.status,'cancelled');assert.equal(f.prepares(),0);assert.equal(f.submits(),0);
 }finally{await f.service.dispose();}
});
test('多条未来任务只确认排期，第二条撤回不准备也不影响原编号',async()=>{
 const f=await fixture();try{
  const first=await f.bridge.attach('p1',f.entry),input={...f.input,title:'第二条图文',body:'第二条正文'};
  const fields={...f.fields,'导入指纹':'c'.repeat(64),'标题':input.title,'正文':input.body,'小红书发布状态':'待处理'},row={record_id:'rec-second',fields};
  const bridge=new FeishuPublishingBridge(f.service,{now:()=>Date.parse('2030-01-01T00:00:00Z'),rows:async()=>[f.row,row],updateStatus:async()=>{}});
  const second=await bridge.attach('p1',{...f.entry,input,recordId:row.record_id,fields});const original=f.bridge.beforeSubmit.bind(f.bridge);
  f.bridge.beforeSubmit=(project,item)=>item.id===first?original(project,item):bridge.beforeSubmit(project,item);
  f.row.fields['小红书发布状态']='待发布';await f.bridge.start('p1');await f.service.tick('p1');
  let view=await f.service.view('p1');assert.equal(view.tasks.find(t=>t.id===first)!.status,'queued');assert.equal(view.tasks.find(t=>t.id===second)!.status,'draft');assert.equal(f.prepares(),0);
  row.fields['小红书发布状态']='待发布';await f.service.tick('p1');view=await f.service.view('p1');assert.equal(view.tasks.find(t=>t.id===second)!.status,'queued');assert.equal(f.prepares(),0);assert.equal(f.submits(),0);
 }finally{await f.service.dispose();}
});

test('原发布总览只读显示比特排期，查询不准备，受理后移出即将发布',async()=>{
 const f=await fixture(true);try{
  const id=await f.bridge.attach('p1',f.entry);let view=await f.service.view('p1');
  assert.deepEqual(await f.bridge.status('p1'),{running:false,scheduledTasks:[]});
  view=await f.service.approve('p1',view.revision,id,view.tasks[0]!.digest);
  const revision=view.revision,status=await f.bridge.status('p1');
  assert.deepEqual(status,{running:false,scheduledTasks:[{recordId:'rec-test',title:f.input.title,publishTime:Date.parse(f.input.scheduledAt),remainingMs:Date.parse(f.input.scheduledAt)-Date.parse('2030-01-01T00:00:00Z')}]});
  assert.equal((await f.service.view('p1')).revision,revision);assert.equal(f.prepares(),0);assert.equal(f.submits(),0);
  f.row.fields['小红书发布状态']='待发布';await f.bridge.start('p1');assert.equal((await f.bridge.status('p1')).running,true);
  f.due();await f.service.tick('p1');view=await f.service.view('p1');assert.equal(view.tasks[0]!.record?.evidence?.status,'pending');
  assert.deepEqual(await f.bridge.status('p1'),{running:true,scheduledTasks:[]});assert.equal(f.prepares(),1);assert.equal(f.submits(),1);
 }finally{await f.service.dispose();}
});
