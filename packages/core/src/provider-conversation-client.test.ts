import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CodexConversationClient } from './codex-conversation-client.js';
import { ProviderConversationClient } from './provider-conversation-client.js';
import { ConversationService } from './conversation-service.js';
import type { CodexThread } from './conversation-types.js';
class Fake extends CodexConversationClient {
 calls:Array<{method:string;params:any}>=[];counter=0;fallback=false;
 constructor(readonly provider:'openai'|'deepseek'|'workbuddy',readonly threads:Map<string,CodexThread>){super();}
 override get connectionNonce(){return this.provider+'-nonce';}
 override async connect(){}
 override async dispose(){}
 override async request<T>(method:string,params:any={}):Promise<T>{this.calls.push({method,params});let result:any={};
  if(method==='thread/start'){const thread={id:this.provider+'-'+(++this.counter),cwd:params.cwd,modelProvider:this.fallback?'openai':this.provider,model:params.model,status:{type:'idle'},turns:[]};this.threads.set(thread.id,thread);result={thread};}
  else if(method==='thread/read'||method==='thread/resume')result={thread:this.threads.get(params.threadId)};
  else if(method==='thread/list')result={data:[...this.threads.values()],nextCursor:null};
  else if(method==='thread/turns/list')result={data:[],nextCursor:null};
  else if(method==='turn/start')result={turn:{id:'turn-'+params.threadId}};
  return result as T;
 }
 override respondApproval(threadId:string,id:string,result:object,nonce?:string){this.calls.push({method:'approve',params:{threadId,id,result,nonce}});}
}
test('并发会话保持服务与nonce隔离、冷路由及禁止服务回退',async()=>{
 const threads=new Map<string,CodexThread>();const openai=new Fake('openai',threads),deepseek=new Fake('deepseek',threads),routed=new ProviderConversationClient(openai,deepseek);
 await Promise.all(['openai','deepseek'].map(provider=>routed.run(provider as 'openai'|'deepseek',async()=>{await new Promise(r=>setTimeout(r,5));assert.equal(routed.connectionNonce,provider+'-nonce');await routed.request('thread/start',{cwd:'/fixture',modelProvider:provider});routed.respondApproval(provider+'-1','same-id',{},provider+'-nonce');})));
 assert.equal(deepseek.calls.filter(c=>c.method==='approve')[0].params.nonce,'deepseek-nonce');assert.equal(openai.calls.filter(c=>c.method==='approve')[0].params.nonce,'openai-nonce');assert.equal(deepseek.calls[0].params.allowProviderModelFallback,false);
 threads.set('cold',{id:'cold',modelProvider:'deepseek'});await routed.forThread('cold',()=>routed.request('turn/start',{threadId:'cold'}));assert.ok(deepseek.calls.some(c=>c.params.threadId==='cold'&&c.method==='turn/start'));
 await routed.run('deepseek',()=>routed.request('config/mcpServer/reload',null));assert.equal(openai.calls.filter(c=>c.method==='config/mcpServer/reload').length,1);assert.equal(deepseek.calls.filter(c=>c.method==='config/mcpServer/reload').length,1);
 deepseek.fallback=true;await assert.rejects(routed.run('deepseek',()=>routed.request('thread/start',{modelProvider:'deepseek'})),/归属不匹配/);await routed.dispose();
});
test('会话服务开始、首轮与断连清理不串服务',async()=>{
 const root=await fs.mkdtemp(path.resolve('.tmp/provider-service-test-'));const threads=new Map<string,CodexThread>();const openai=new Fake('openai',threads),deepseek=new Fake('deepseek',threads),routed=new ProviderConversationClient(openai,deepseek);
 const service=new ConversationService(root,routed,undefined,{ownsClient:false,providerConfig:async()=>({}),getExecutionConfig:async(_override,provider='openai')=>({provider,model:provider==='deepseek'?'deepseek-flash':'gpt-6.1-sol',effort:provider==='deepseek'?'high':'medium'})});
 try{const [a,b]=await Promise.all([service.start({cwd:root,provider:'openai'}),service.start({cwd:root,provider:'deepseek'})]);assert.equal(a.link.provider,'openai');assert.equal(b.link.provider,'deepseek');await service.startTurn(a.thread.id,{text:'hello'});await service.startTurn(b.thread.id,{text:'hello'});assert.ok(service.hasActiveWork());deepseek.emit('disconnect',new Error('fixture'));await service.interrupt(a.thread.id);assert.ok(openai.calls.some(c=>c.method==='turn/interrupt'&&c.params.threadId===a.thread.id));
  deepseek.fallback=true;await assert.rejects(service.start({cwd:root,provider:'deepseek'}),/归属不匹配/);const saved=await fs.readFile(path.join(root,'conversation-links.json'),'utf8');assert.equal(saved.includes('deepseek-2'),false);
 }finally{await service.dispose();await routed.dispose();}
});

test('WorkBuddy 新建、恢复与审批绑定独立连接，归属拒绝发生在原生请求之前',async()=>{
 const threads=new Map<string,CodexThread>(),openai=new Fake('openai',threads),deepseek=new Fake('deepseek',threads),workbuddy=new Fake('workbuddy',threads);let account='account-a';const owners=new Map<string,string>();
 const client=new ProviderConversationClient(openai,deepseek,workbuddy,{identity:async()=>account,assertThread:async id=>{if(owners.get(id)!==account)throw new Error('账号不一致');},recordThread:async(id,owner)=>{if(owner!==account)throw new Error('账号切换');owners.set(id,owner);}});
 try{const result=await client.run('workbuddy',()=>client.request<{thread:CodexThread}>('thread/start',{cwd:'/fixture',modelProvider:'workbuddy'}));assert.equal(result.thread.modelProvider,'workbuddy');assert.equal(owners.get(result.thread.id),'account-a');await client.forThread(result.thread.id,async()=>{assert.equal(client.connectionNonce,'workbuddy-nonce');await client.request('turn/start',{threadId:result.thread.id});client.respondApproval(result.thread.id,'approval',{},'workbuddy-nonce');});
 account='account-b';const before=workbuddy.calls.length;await assert.rejects(client.forThread(result.thread.id,()=>client.request('turn/start',{threadId:result.thread.id})),/账号不一致/);assert.equal(workbuddy.calls.length,before);
 }finally{await client.dispose();}
});
