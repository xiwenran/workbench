import {test} from 'node:test';
import assert from 'node:assert/strict';
import {XiaohongshuPublishingAdapter} from './publishing-xiaohongshu.js';
import type {PublishingTask} from './browser-publishing.js';
const postId='a'.repeat(24);
const task:PublishingTask={schemaVersion:1,taskId:'observe',platform:'xiaohongshu',channel:'bitbrowser',profileId:'profile',accountId:'account',title:'标题',content:'正文',images:['/fixture/image.png']};
function fixture(){
 let connections=0;
 const adapter=new XiaohongshuPublishingAdapter({} as any);
 Object.assign(adapter,{connect:async()=>{connections++;throw new Error('不能打开桌面浏览器');}});
 return {adapter,connectionCount:()=>connections};
}
test('人工登记保留待核验状态，作品编号格式错误会拒绝',async()=>{
 const f=fixture();
 assert.deepEqual(await f.adapter.observeManualPublication(task,postId),{status:'pending',postId});
 await assert.rejects(f.adapter.observeManualPublication(task,'invalid'));
 assert.equal(f.connectionCount(),0);
});
test('缺少手机查看入口时明确报错并保留桌面浏览器状态',async()=>{
 const f=fixture();
 await assert.rejects(f.adapter.observeMobilePublication(task,postId),/虚拟手机查看入口尚未接入/);
 assert.equal(f.connectionCount(),0);
});
test('automatic verification still requires observed create receipt before opening any page',async()=>{
 const f=fixture();const result=await f.adapter.verify(task,{} as any);assert.equal(result.status,'unknown');assert.equal(f.connectionCount(),0);
});
