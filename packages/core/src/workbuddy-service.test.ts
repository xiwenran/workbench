import test from 'node:test';
import { request as httpRequest } from 'node:http';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkBuddyService } from './workbuddy-service.js';
import { responsesToChat, responseTools, ResponsesEncoder, chatChunks } from '../../../tools/workbuddy2api/protocol.js';
const session={region:'domestic',auth:{accessToken:'synthetic-access',refreshToken:'synthetic-refresh'},account:{uid:'fixture-user'}};
const stream=()=>new Response('data: '+JSON.stringify({choices:[{index:0,delta:{content:'OK'},finish_reason:'stop'}],usage:{prompt_tokens:4,completion_tokens:1,total_tokens:5}})+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
async function fixture(fetcher?:typeof fetch){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'workbuddy-test-'));let stored:string|null=JSON.stringify(session),busy=false;const calls:Array<{url:string,body:any}>=[],writes:Array<boolean|undefined>=[];
 const service=new WorkBuddyService({appDataDir:dir,vault:{read:async()=>stored,has:async()=>!!stored,write:async(value,remember)=>{stored=value;writes.push(remember);}},busy:()=>busy,restart:async()=>{},pollMs:1,loginTimeoutMs:1000,fetch:fetcher??(async(url,init)=>{calls.push({url:String(url),body:init?.body?JSON.parse(String(init.body)):null});if(String(url).includes('/v3/config'))return Response.json({code:0,data:{models:[{id:'fixture-model',name:'测试模型'}]}});return stream();}) as typeof fetch});
 return {service,dir,calls,writes,get stored(){return stored;},setBusy(value:boolean){busy=value;},async close(){await service.dispose();await fs.rm(dir,{recursive:true,force:true});}};
}
test('Responses 消息、图片与工具结果保持顺序，自定义工具通过函数参数往返',()=>{
 const chat=responsesToChat({model:'fixture-model',input:[{role:'user',content:[{type:'input_text',text:'检查'},{type:'input_image',image_url:'data:image/png;base64,AA=='}]},{type:'custom_tool_call',call_id:'c1',name:'apply_patch',input:'patch'},{type:'custom_tool_call_output',call_id:'c1',output:'done'}],tools:[{type:'custom',name:'apply_patch'}]});
 assert.equal(chat.messages[0].content[1].image_url.url,'data:image/png;base64,AA==');assert.equal(chat.messages[1].tool_calls[0].function.arguments,'{"input":"patch"}');assert.equal(chat.messages[2].tool_call_id,'c1');
 assert.throws(()=>responsesToChat({input:[{type:'compaction',encrypted_content:'fixture'}]}),/暂不支持/);
 const encoder=new ResponsesEncoder('fixture-model',new Set(['apply_patch']));encoder.feed({choices:[{delta:{content:'先检查',tool_calls:[{index:0,id:'c1',function:{name:'apply_patch',arguments:'{"input":"patch"}'}}]},finish_reason:'tool_calls'}]});const final=encoder.finish();const output=final.at(-1)!.response.output;
 assert.equal(output[1].type,'custom_tool_call');assert.equal(output[1].input,'patch');assert.equal(final.find(e=>e.type==='response.output_item.done'&&e.item.type==='custom_tool_call')!.output_index,1);
});
test('截断流与错误不会被报告成完成',async()=>{
 await assert.rejects(async()=>{for await(const _ of chatChunks(new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'))){}},/提前结束/);
 const encoder=new ResponsesEncoder('fixture-model');encoder.feed({choices:[{delta:{content:'partial'},finish_reason:'length'}]});assert.equal(encoder.finish().at(-1)!.type,'response.incomplete');
 await assert.rejects(async()=>{for await(const _ of chatChunks(new Response('data: {"error":{"message":"synthetic-secret"}}\n\n'))){}},e=>e instanceof Error&&!e.message.includes('synthetic-secret'));
});
test('普通状态和模型偏好读取不解密、不联网，显式执行才读取并验证',async()=>{
 const f=await fixture();let reads=0,network=false;
 const service=new WorkBuddyService({...f.service.options,vault:{...f.service.options.vault!,read:async()=>{reads++;return JSON.stringify(session);}},fetch:(async(...args)=>{if(network)throw new Error('synthetic-network-secret');return f.service.options.fetch!(...args);}) as typeof fetch});
 try{
  for(let i=0;i<2;i++){const status=await service.status();assert.equal(status.configured,true);assert.equal(status.state,'unconfigured');}
  assert.equal(reads,0);assert.equal(f.calls.length,0);
  assert.equal((await service.execution()).model,'fixture-model');assert.equal(reads,1);assert.equal(f.calls.length,1);
  await service.status();assert.equal(reads,1);assert.equal(f.calls.length,1);
  await service.test();assert.equal(f.calls.filter(call=>call.url.includes('/v2/chat/completions')).length,1);
  network=true;await assert.rejects(service.refreshModels());const failed=await service.status();assert.equal(failed.state,'error');assert.doesNotMatch(failed.error!,/synthetic-network-secret/);
  network=false;await service.refreshModels();assert.equal((await service.status()).state,'ready');
 }finally{await service.dispose();await f.close();}
});
test('本机代理拒绝无鉴权、错误 Host 与浏览器 Origin，三个协议都可真实触发',async()=>{const f=await fixture();try{
 await f.service.refreshModels();const config=await f.service.launch();const headers={Authorization:`Bearer ${config.apiKey}`,'Content-Type':'application/json'};
 assert.equal((await fetch(config.baseUrl+'/models')).status,401);
 assert.equal((await fetch(config.baseUrl+'/models',{headers:{...headers,Origin:'https://example.invalid'}})).status,401);
 assert.equal(await new Promise<number|undefined>((resolve,reject)=>{const req=httpRequest(config.baseUrl+'/models',{headers:{...headers,Host:'example.invalid'}},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);req.end();}),401);
 assert.equal((await fetch(config.baseUrl+'/models',{headers})).status,200);
 for(const [route,body]of [['responses',{model:'fixture-model',input:'test',stream:true}],['chat/completions',{model:'fixture-model',messages:[{role:'user',content:'test'}]}],['messages',{model:'fixture-model',max_tokens:16,messages:[{role:'user',content:'test'}],stream:true}]] as const){const response=await fetch(config.baseUrl+'/'+route,{method:'POST',headers,body:JSON.stringify(body)});assert.equal(response.status,200);const result=await response.text();assert.match(result,/OK/);assert.doesNotMatch(result,/synthetic-access/);}
 assert.ok(f.calls.filter(c=>c.url.endsWith('/v2/chat/completions')).every(c=>c.body.messages[0].role==='system'));
 const saved=await fs.readFile(f.service.statePath,'utf8');assert.doesNotMatch(saved,/synthetic-access|synthetic-refresh/);
 const models=JSON.parse(await fs.readFile(f.service.catalogPath,'utf8'));assert.equal(models.models[0].slug,'fixture-model');
 f.setBusy(true);await assert.rejects(f.service.disconnect(),/先结束/);f.setBusy(false);await f.service.disconnect();assert.equal(f.stored,null);assert.equal((await f.service.status()).configured,false);
 }finally{await f.close();}});
test('登录仅接受官方地址，取消后迟到结果不能写入，账号由浏览器登录取得',async()=>{
 let mode='evil',polls=0;const f=await fixture((async(url)=>{
 const u=String(url);if(u.includes('/auth/state'))return Response.json({data:{state:'fixture-state',authUrl:mode==='evil'?'https://evil.invalid/login':'https://www.workbuddy.ai/login?state=fixture-state'}});
 if(u.includes('/auth/token?')){if(polls++===0)return Response.json({code:11217,data:null});return Response.json({data:{accessToken:'synthetic-new'}});}
 if(u.includes('/login/account'))return Response.json({data:{uid:'fixture-new-user'}});
 return Response.json({data:{models:[{id:'fixture-model',name:'测试模型'}]}});
 })as typeof fetch);try{
 await assert.rejects(f.service.login('international'),/地址未通过/);mode='good';await f.service.login('international');await f.service.cancel();await new Promise(resolve=>setTimeout(resolve,15));assert.equal(JSON.parse(f.stored!).auth.accessToken,'synthetic-access');
 await f.service.login({region:'international',remember:false});for(let i=0;i<30&&(await f.service.status()).state==='logging-in';i++)await new Promise(resolve=>setTimeout(resolve,5));assert.equal((await f.service.status()).state,'ready');assert.equal(JSON.parse(f.stored!).region,'international');assert.equal(f.writes.at(-1),false);
 }finally{await f.close();}});

test('断开后的空模型设置可再次启动，安全存储故障只禁用 WorkBuddy',async()=>{const f=await fixture();try{await f.service.refreshModels();await f.service.disconnect();const next=new WorkBuddyService({...f.service.options});assert.equal((await next.status()).configured,false);await next.dispose();const broken=new WorkBuddyService({...f.service.options,vault:{read:async()=>{throw new Error('synthetic-store-error');},has:async()=>{throw new Error('synthetic-store-error');},write:async()=>{}}});assert.equal((await broken.status()).state,'unavailable');await broken.dispose();}finally{await f.close();}});

test('取消发生在凭据写入期间仍会回退，会话不能跨 WorkBuddy 账号发送',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'workbuddy-cancel-'));let stored:string|null=JSON.stringify(session),release!:()=>void,writing!:()=>void;
 const started=new Promise<void>(r=>{writing=r;});const blocked=new Promise<void>(r=>{release=r;});let writes=0;
 const service=new WorkBuddyService({appDataDir:root,pollMs:1,loginTimeoutMs:1000,busy:()=>false,restart:async()=>{},vault:{read:async()=>stored,has:async()=>!!stored,write:async value=>{if(writes++===0){writing();await blocked;}stored=value;}},fetch:(async url=>{const u=String(url);return Response.json(u.includes('/auth/state')?{data:{state:'fixture',authUrl:'https://www.workbuddy.ai/login'}}:u.includes('/auth/token?')?{data:{accessToken:'synthetic-new'}}:u.includes('/login/account')?{data:{uid:'new-user'}}:{data:{models:[{id:'fixture-model'}]}});})as typeof fetch});
 try{await service.refreshModels();const old=await service.identity();await service.recordThread('account-a-thread',old);await service.login('international');await started;const cancelled=service.cancel();release();await cancelled;assert.equal(stored,JSON.stringify(session));await service.assertThread('account-a-thread');
 await service.login('international');for(let i=0;i<40&&(await service.status()).state==='logging-in';i++)await new Promise(r=>setTimeout(r,5));assert.notEqual(await service.identity(),old);await assert.rejects(service.assertThread('account-a-thread'),/其他 WorkBuddy 账号/);await assert.rejects(service.recordThread('account-b-thread',old),/账号已切换/);
 const current=await service.identity();await service.recordThread('account-b-thread',current);await service.assertThread('account-b-thread');const receipts=await fs.readFile(path.join(root,'workbuddy-thread-owners.json'),'utf8');assert.doesNotMatch(receipts,/fixture-user|new-user|synthetic/);
 }finally{await service.dispose();await fs.rm(root,{recursive:true,force:true});}
});

test('分组工具保留命名空间，避免同名工具串线',()=>{
 const tools=[{type:'namespace',name:'group_a',tools:[{type:'function',name:'read',parameters:{type:'object'}}]},{type:'namespace',name:'group_b',tools:[{type:'function',name:'read',parameters:{type:'object'}}]}];const mapped=responseTools(tools);assert.notEqual(mapped.tools[0]!.name,mapped.tools[1]!.name);
 const encoder=new ResponsesEncoder('fixture-model',new Set(),tools);encoder.feed({choices:[{delta:{tool_calls:[{index:0,id:'call_namespace',function:{name:mapped.tools[1]!.name,arguments:'{}'}}]},finish_reason:'tool_calls'}]});const call=encoder.finish().at(-1)!.response.output[0];assert.equal(call.name,'read');assert.equal(call.namespace,'group_b');
 const next=responsesToChat({input:[call,{type:'function_call_output',call_id:call.call_id,output:'done'}],tools});assert.equal(next.messages[0].tool_calls[0].function.name,mapped.tools[1]!.name);
});

test('重开只读旧目录，显式刷新升级模型且国际请求身份一致',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'workbuddy-model-upgrade-'));
 await fs.writeFile(path.join(dir,'workbuddy-preferences.json'),JSON.stringify({models:[{id:'completion-1.0',model:'completion-1.0',supportedReasoningEfforts:['none']}],preference:{model:'completion-1.0',effort:'none'}}));
 const calls:Array<{url:string,headers:Headers}>=[];
 const service=new WorkBuddyService({appDataDir:dir,busy:()=>false,restart:async()=>{},
  vault:{read:async()=>JSON.stringify({...session,region:'international'}),has:async()=>true,write:async()=>{}},
  fetch:(async(url,init)=>{calls.push({url:String(url),headers:new Headers(init?.headers)});return Response.json({data:{models:[{id:'default-model',name:'Auto',credits:'x0.79'},{id:'completion-1.0'}]}});})as typeof fetch});
 try{
  const initial=await service.status();assert.equal(initial.state,'unconfigured');assert.equal(Object.hasOwn(initial,'region'),false);assert.equal(calls.length,0);
  await service.refreshModels();const status=await service.status();assert.equal(status.region,'international');assert.equal(status.state,'ready');
  assert.deepEqual(status.models.map(m=>m.model),['default-model']);assert.equal(status.preference!.model,'default-model');
  await service.refreshModels();assert.equal(calls.length,2);
  for(const call of calls){assert.match(call.url,/www\.workbuddy\.ai\/v3\/config/);assert.equal(call.headers.get('User-Agent'),'workbuddy-ai/5.7.6 workbuddy-ai/5.7.6 CLI/2.156.0');assert.equal(call.headers.get('X-IDE-Version'),'5.7.6');}
  const cache=JSON.parse(await fs.readFile(service.statePath,'utf8'));assert.equal(cache.catalogVersion,2);assert.equal(cache.models[0].displayName,'Auto · 0.79x');
  let reads=0;const reopened=new WorkBuddyService({...service.options,vault:{...service.options.vault!,read:async()=>{reads++;throw new Error('must stay lazy');}}});
  try{const restored=await reopened.status();assert.equal(restored.region,'international');assert.equal(restored.state,'unconfigured');assert.equal(restored.configured,true);assert.equal(restored.models[0]!.model,'default-model');assert.equal(reads,0);assert.equal(calls.length,2);}finally{await reopened.dispose();}
 }finally{await service.dispose();await fs.rm(dir,{recursive:true,force:true});}
});

test('登录存储错误保留固定分类，授权恢复后重新读取，不永久锁住模型目录',async()=>{
 const {ProviderStorageError}=await import('./provider-storage-error.js');
 const f=await fixture();let denied=true;
 const service=new WorkBuddyService({...f.service.options,vault:{...f.service.options.vault!,read:async()=>{if(denied)throw new ProviderStorageError('STORAGE_DECRYPT_FAILED');return JSON.stringify(session);}}});
 try{assert.equal((await service.status()).state,'unconfigured');await assert.rejects(service.refreshModels(),/无法解密/);const failed=await service.status();assert.equal(failed.errorCode,'STORAGE_DECRYPT_FAILED');assert.equal(failed.state,'unavailable');
 denied=false;assert.equal((await service.status()).errorCode,'STORAGE_DECRYPT_FAILED');await service.refreshModels();const recovered=await service.status();assert.equal(recovered.state,'ready');assert.equal(recovered.error,undefined);assert.equal(recovered.models[0]!.model,'fixture-model');
 }finally{await service.dispose();await f.close();}
});

test('Hy4 国际请求补齐会话字段，上游拒绝保留固定诊断且不泄露响应正文',async()=>{
 let status=400,payload:unknown={code:11158,message:'synthetic-private-token'};let headers!:Headers,model='';
 const f=await fixture((async(url,init)=>{
  if(String(url).includes('/v3/config'))return Response.json({data:{models:[{id:'hy4-preview',name:'Hy4 preview'}]}});
  headers=new Headers(init?.headers);model=JSON.parse(String(init?.body)).model;
  return Response.json(payload,{status});
 })as typeof fetch);
 const service=new WorkBuddyService({...f.service.options,vault:{...f.service.options.vault!,read:async()=>JSON.stringify({...session,region:'international'})}});
 try{
  const runtime=await service.launch();
  const send=async()=>{const response=await fetch(runtime.baseUrl+'/responses',{method:'POST',headers:{Authorization:`Bearer ${runtime.apiKey}`,'Content-Type':'application/json'},body:JSON.stringify({model:'hy4-preview',input:'仅回复 OK'})});return {status:response.status,text:await response.text()};};
  const rejected=await send();assert.equal(rejected.status,403);assert.match(rejected.text,/无权使用此模型.*11158/);assert.doesNotMatch(rejected.text,/synthetic-private/);assert.equal(model,'hy4-preview');
  assert.equal(headers.get('X-Agent-Purpose'),'conversation');assert.equal(headers.get('X-Agent-Type'),'main');assert.equal(headers.get('X-CodeBuddy-Request'),'1');assert.equal(headers.get('X-Domain'),'www.workbuddy.ai');
  assert.equal(headers.get('Accept'),'application/json');assert.equal(headers.get('X-Product-Version'),null);assert.equal(headers.get('X-Request-Id'),headers.get('X-Conversation-Message-Id'));
  assert.match(headers.get('X-Conversation-Request-Id')!,/^[a-f0-9]{32}$/);
  payload={error:{code:11102,message:'synthetic-private-token'}};assert.match((await send()).text,/已下线.*11102/);
  status=503;payload={code:'synthetic-private-token',message:'synthetic-private-token'};const unknown=await send();assert.match(unknown.text,/HTTP 503/);assert.doesNotMatch(unknown.text,/synthetic-private/);
  status=429;payload={message:'synthetic-private-token'};assert.equal((await send()).status,429);
  status=400;payload={code:11150,message:'synthetic-private-token'};assert.match((await send()).text,/思考设置.*11150/);
 }finally{await service.dispose();await f.close();}
});
