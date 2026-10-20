import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkBuddyService } from './workbuddy-service.js';
import { CodexConversationClient } from './codex-conversation-client.js';
import type { ConversationEvent } from './conversation-types.js';
/** Explicit opt-in: launches the bundled engine and a fixed harmless shell command, with a synthetic upstream. */
test('内置引擎通过 WorkBuddy 代理完成工具往返，工具环境无代理密钥', {skip:process.env.RUN_WORKBUDDY_NATIVE_SMOKE!=='1'||process.platform!=='darwin'||process.arch!=='arm64'},async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'workbuddy-native-'));const codexHome=path.join(root,'codex');await fs.mkdir(codexHome);let calls=0,toolResult=false;
 const service=new WorkBuddyService({appDataDir:root,busy:()=>false,restart:async()=>{},vault:{read:async()=>JSON.stringify({region:'domestic',auth:{accessToken:'synthetic-only'},account:{uid:'fixture'}}),write:async()=>{},has:async()=>true},fetch:(async(url,init)=>{
  if(String(url).includes('/v3/config'))return Response.json({data:{models:[{id:'fixture-model',name:'测试模型'}]}});
  const body=JSON.parse(String(init?.body));calls++;toolResult ||= body.messages.some((m:{role:string;content:unknown})=>m.role==='tool'&&String(m.content).includes('WORKBUDDY_TOOL_OK'));
  const chunk=calls===1?{choices:[{index:0,delta:{tool_calls:[{index:0,id:'call_fixture',type:'function',function:{name:'exec_command',arguments:JSON.stringify({cmd:'test -z "$WORKBUDDY_PROXY_KEY" && printf WORKBUDDY_TOOL_OK',yield_time_ms:1000,max_output_tokens:200})}}]},finish_reason:'tool_calls'}]}:{choices:[{index:0,delta:{content:'WORKBUDDY_NATIVE_OK'},finish_reason:'stop'}]};
  return new Response('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
 }) as typeof fetch});
 const client=new CodexConversationClient({source:'bundled',platform:'darwin',arch:'arm64',executablePath:fileURLToPath(new URL('../../../vendor/codex/darwin-arm64/bin/codex',import.meta.url)),codexHome,version:'0.160.0'},{getWorkBuddyRuntime:()=>service.launch()});
 const events:ConversationEvent[]=[];client.on('event',event=>events.push(event));
 try{await client.connect();const {thread}=await client.request<{thread:{id:string;modelProvider:string}}>('thread/start',{cwd:root,model:'fixture-model',modelProvider:'workbuddy',approvalPolicy:'never',sandbox:'danger-full-access',config:await service.config(),allowProviderModelFallback:false});assert.equal(thread.modelProvider,'workbuddy');
 await client.request('turn/start',{threadId:thread.id,input:[{type:'text',text:'Run the provided tool then reply.'}],model:'fixture-model',effort:'none'});
 const deadline=Date.now()+20000;while(Date.now()<deadline&&!events.some(e=>e.method==='turn/completed'))await new Promise(r=>setTimeout(r,50));
 const done=events.find(e=>e.method==='turn/completed');assert.equal((done?.params.turn as {status?:string})?.status,'completed');assert.equal(calls,2);assert.equal(toolResult,true);
 }finally{await client.dispose();await service.dispose();await fs.rm(root,{recursive:true,force:true});}
});
