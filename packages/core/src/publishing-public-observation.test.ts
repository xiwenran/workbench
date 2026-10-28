import {test} from 'node:test';
import assert from 'node:assert/strict';
import {XiaohongshuPublishingAdapter} from './publishing-xiaohongshu.js';
import {PublishingSafetyStop} from './publishing-safety.js';
import type {PublishingTask} from './browser-publishing.js';
const postId='a'.repeat(24);
const task:PublishingTask={schemaVersion:1,taskId:'observe',platform:'xiaohongshu',channel:'bitbrowser',profileId:'profile',accountId:'account',title:'标题',content:'正文',images:['/fixture/image.png']};
function fixture(error?:Error){
 let closed=0,reads=0,identity=0,expression='';
 const adapter=new XiaohongshuPublishingAdapter({} as any);
 const page={navigate:async()=>{},wait:async(expr:string)=>{reads++;expression=expr;if(error)throw error;return {postId,accountId:'account',title:'标题',content:'正文',imageCount:1,imageHashes:[],imageIdentities:[]};},closeOwnTab:async()=>{closed++;}};
 Object.assign(adapter,{requireAccount:async()=>{identity++;},connect:async()=>({page:async()=>page})});
 return {adapter,state:()=>({closed,reads,identity,expression})};
}
test('manual observation uses independent public note and account read without image fetching or submission',async()=>{
 const f=fixture();const result=await f.adapter.observeManualPublication(task,postId);
 assert.equal(result.status,'available');assert.equal(f.state().identity,1);assert.equal(f.state().closed,1);assert.match(f.state().expression,/if\(!false\)return/);
 await assert.rejects(f.adapter.observeManualPublication(task,'invalid'));assert.equal(f.state().reads,1);
});
test('unreadable public note stays pending; safety challenge keeps its tab for human handling',async()=>{
 const pending=fixture(Error('timeout'));assert.deepEqual(await pending.adapter.observeManualPublication(task,postId),{status:'pending',postId});assert.equal(pending.state().closed,1);
 const challenge=fixture(new PublishingSafetyStop('challenge'));await assert.rejects(challenge.adapter.observeManualPublication(task,postId),PublishingSafetyStop);assert.equal(challenge.state().closed,0);
});
test('automatic verification still requires observed create receipt before opening any page',async()=>{
 const f=fixture();const result=await f.adapter.verify(task,{} as any);assert.equal(result.status,'unknown');assert.equal(f.state().reads,0);assert.equal(f.state().identity,0);
});
