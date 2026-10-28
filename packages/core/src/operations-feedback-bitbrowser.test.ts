import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {BitBrowserFeedbackClient,feedbackMetricIcons,feedbackManagerExpression,parseBitbrowserFeedbackPage} from './operations-feedback-bitbrowser.js';
import {creatorAccount} from './publishing-xiaohongshu.js';
import {PublishingLedger} from './publishing-ledger.js';
import {PublishingSafetyStop} from './publishing-safety.js';
import {inspectFeedbackTable,parseFeedbackImport} from './operations-feedback-import.js';
const uid='a'.repeat(24),key='b'.repeat(64),icons=Object.keys(feedbackMetricIcons);
function row(id='c'.repeat(24)){return {postId:id,title:'合成测试',publishedAt:'2026-10-28 13:39',stats:icons.map((icon,i)=>({icon,text:i===0?'1.2万':i===1?'0':i===2?'--':'2'})),status:'列表未标注',visibility:'列表未标注'};}
test('readiness refuses a loading zero placeholder, accepts explicitly empty state',async()=>{
 const expression=feedbackManagerExpression(uid).replace(`(${creatorAccount})`,JSON.stringify(uid));
 const read=new Function('document','location',`return ${expression}`);
 const location={origin:'https://creator.xiaohongshu.com',pathname:'/new/note-manager'};
 assert.equal(await read({body:{innerText:'全部 0\n正在加载中...'},querySelectorAll:()=>[]},location),null);
 assert.deepEqual(await read({body:{innerText:'全部 0\n暂无笔记'},querySelectorAll:()=>[]},location),{accountId:uid,total:0,rows:[]});
});
test('strict identity, IDs, icon semantics, date, duplicate and metric format checks',()=>{
 const valid={accountId:uid,total:1,rows:[row()]};assert.equal(parseBitbrowserFeedbackPage(valid,uid).rows.length,1);
 for(const value of [{...valid,accountId:'d'.repeat(24)},{...valid,total:1001},{...valid,rows:[row(),row()],total:2},{...valid,rows:[{...row(),publishedAt:'2026-02-30 12:00'}]},{...valid,rows:[{...row(),stats:[{icon:'unknown',text:'10'}]}]},{...valid,rows:[{...row(),stats:[{icon:icons[0],text:'1,,2'}]}]}])assert.throws(()=>parseBitbrowserFeedbackPage(value,uid));
});
async function fixture(failure?:Error){
 let step=0,closed=0,connected=0,binding=key;
 const ledger=new PublishingLedger(path.join(await mkdtemp(path.join(tmpdir(),'bit-feedback-test-')),'ledger'));
 const page={navigate:async()=>{},wait:async(expression:string)=>{
  if(expression===creatorAccount)return uid;
  if(expression.includes(').then('))return true;
  if(failure)throw failure;
  return {accountId:uid,total:2,rows:[row(),...(step?[row('d'.repeat(24))]:[])]};
 },evaluate:async(expression:string)=>{if(expression===creatorAccount)return uid;step++;return true;},assertSafe:async()=>{},closeOwnTab:async()=>{closed++;}};
 const client=new BitBrowserFeedbackClient({ledger,resolveBinding:async()=>({profileId:'fixture',bindingKey:binding}),connect:async()=>{connected++;return {page:async()=>page,close:()=>{}} as any;}});
 return {client,page,ledger,stats:()=>({closed,connected}),changeBinding:()=>{binding='e'.repeat(64);}};
}
test('normal scrolling collects every unique ID, import retains Beijing dates, exact zero and unknown',async()=>{
 const f=await fixture();const batch=await f.client.fetchContents({projectId:'fixture',platform:'xhs',platformAccountId:uid});
 const table=inspectFeedbackTable({text:batch.text,format:'json'}),parsed=parseFeedbackImport({...batch,format:'json',mapping:table.suggestedMapping,basis:'lifetime'});
 assert.equal(parsed.rows.length,2);assert.equal(parsed.rows[0]!.publishedAt,'2026-10-28T05:39:00.000Z');
 assert.equal(parsed.rows[0]!.metrics.views?.value,12000);assert.equal(parsed.rows[0]!.metrics.views?.exact,false);
 assert.equal(parsed.rows[0]!.metrics.comments?.value,0);assert.equal(parsed.rows[0]!.metrics.likes?.value,null);assert.equal(f.stats().closed,1);
});
test('binding change, cancellation, challenge and partial list never return a batch',async()=>{
 const changed=await fixture();changed.changeBinding();await assert.rejects(changed.client.fetchContents({projectId:'fixture',platform:'xhs',platformAccountId:uid,expectedBindingKey:key}),{code:'BINDING_CHANGED'});assert.equal(changed.stats().connected,0);
 const aborted=await fixture();const controller=new AbortController();controller.abort();await assert.rejects(aborted.client.fetchContents({projectId:'fixture',platform:'xhs',platformAccountId:uid,signal:controller.signal}),/取消/);assert.equal(aborted.stats().connected,0);
 const challenge=await fixture(new PublishingSafetyStop('challenge'));await assert.rejects(challenge.client.fetchContents({projectId:'fixture',platform:'xhs',platformAccountId:uid}),PublishingSafetyStop);assert.equal(challenge.stats().closed,0);
 await assert.rejects(challenge.ledger.assertAvailable('xiaohongshu',uid),/暂停/);
 const partial=await fixture();partial.page.evaluate=async(expression:string)=>expression===creatorAccount?uid:false as any;
 await assert.rejects(partial.client.fetchContents({projectId:'fixture',platform:'xhs',platformAccountId:uid}),/未能完整读取/);
});
test('same total with deleted and newly inserted IDs between complete traversals is rejected',async()=>{
 const f=await fixture();let navigation=0;f.page.navigate=async()=>{navigation++;};
 f.page.wait=async(expression:string)=>expression===creatorAccount?uid:expression.includes(').then(')?true:{accountId:uid,total:2,rows:[row(),row((navigation===1?'d':'e').repeat(24))]} as any;
 await assert.rejects(f.client.fetchContents({projectId:'fixture',platform:'xhs',platformAccountId:uid}),/未能完整读取/);assert.equal(navigation,2);
});
