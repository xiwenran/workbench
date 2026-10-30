import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {parseHTML} from 'linkedom';
import {XiaohongshuPublishingAdapter} from './publishing-xiaohongshu.js';
import {PublishingSafetyStop} from './publishing-safety.js';
import type {PublishingTask} from './browser-publishing.js';

const uid='a'.repeat(24);
function fixture(options:{auth?:object;initial?:object;origin?:string;error?:Error;headerUid?:string}={}) {
  const {document}=parseHTML('<html><body><div id="app"></div></body></html>');
  if(options.headerUid){const header=document.createElement('header');const link=document.createElement('a');link.href=`https://www.xiaohongshu.com/user/profile/${options.headerUid}`;header.append(link);document.body.append(header);}
  (document.querySelector('#app') as any).__vue_app__={config:{globalProperties:{$store:{state:{Auth:{userInfo:options.auth??{userId:uid,nickname:'西里同学'}}}}}}};
  const context={document,URL,location:{origin:options.origin??'https://creator.xiaohongshu.com'},window:{__INITIAL_STATE__:{user:{userInfo:options.initial??{guest:true,userId:'b'.repeat(24)}}}}};
  let closed=0;const navigations:string[]=[];
  const page={
    navigate:async(url:string)=>{navigations.push(url);assert.equal(new URL(url).origin,'https://creator.xiaohongshu.com');},
    wait:async(expression:string)=>{if(options.error)throw options.error;const value=runInNewContext(expression,context);if(!value)throw Error('无法核对创作者账号');return JSON.parse(JSON.stringify(value));},
    closeOwnTab:async()=>{closed++;},
  };
  const adapter=new XiaohongshuPublishingAdapter({} as any);
  Object.assign(adapter,{connect:async()=>({page:async()=>page})});
  return {adapter,state:()=>({closed,navigations})};
}

test('社区游客不阻塞创作者中心账号核对，成功后只关闭自建核对页',async()=>{
  const f=fixture();assert.deepEqual(await f.adapter.account('profile'),{id:uid,name:'西里同学'});
  assert.equal(f.state().closed,1);assert.deepEqual(f.state().navigations,['https://creator.xiaohongshu.com/new/note-manager']);
});
test('创作者中心缺少昵称仍按实际UID核对，不用昵称或期望值代替身份',async()=>{
  const f=fixture({auth:{userId:uid}});assert.deepEqual(await f.adapter.account('profile'),{id:uid,name:''});
});
test('有效创作者头像链接可提供真实UID，验证链接分支确实参与核对',async()=>{
  const f=fixture({auth:{},headerUid:uid});assert.deepEqual(await f.adapter.account('profile'),{id:uid,name:''});
});
test('创作者游客、无UID、无效UID、身份冲突及错误站点均不返回可用账号',async()=>{
  for(const options of [
    {auth:{userId:uid,guest:true}}, {auth:{userId:uid,guest:true},headerUid:uid}, {auth:{nickname:'西里同学'}}, {auth:{userId:'invalid'}},
    {initial:{userId:'c'.repeat(24)}}, {origin:'https://www.xiaohongshu.com'},
  ]){const f=fixture(options);await assert.rejects(f.adapter.account('profile'));assert.equal(f.state().closed,0);}
});
test('创作者实际UID与目标不符仍阻止后续发布，验证提示保留现场',async()=>{
  const f=fixture();await assert.rejects((f.adapter as any).requireAccount({profileId:'profile',accountId:'c'.repeat(24)} as PublishingTask),PublishingSafetyStop);
  const challenge=fixture({error:new PublishingSafetyStop('challenge')});
  await assert.rejects(challenge.adapter.account('profile'),PublishingSafetyStop);assert.equal(challenge.state().closed,0);
});
