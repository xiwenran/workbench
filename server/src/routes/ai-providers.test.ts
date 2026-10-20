import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createAiProvidersRouter } from './ai-providers.js';
import { AiProviderService } from '../../../packages/core/src/ai-provider-service.js';
import { CodexConversationClient } from '../../../packages/core/src/codex-conversation-client.js';
test('服务接口校验会话、跨源、请求大小及密钥不回显',async()=>{
 const root=await fs.mkdtemp(path.resolve('.tmp/provider-route-test-'));let key:string|null=null,writes=0;
 const client=new CodexConversationClient();client.restart=async()=>{};
 const service=new AiProviderService({appDataDir:root,client,busy:()=>false,vault:{read:async()=>key,has:async()=>!!key,write:async value=>{key=value;writes++;}}});
 const app=createAiProvidersRouter(service,{port:3722,sessionToken:'fixture-session'}),base='http://127.0.0.1:3722/ai/providers';
 assert.equal((await app.request(base)).status,401);
 const headers={host:'127.0.0.1:3722','x-tuyan-session':'fixture-session','content-type':'application/json'};
 const cross=await app.request(base+'/deepseek/key',{method:'PUT',headers:{...headers,origin:'https://foreign.example'},body:JSON.stringify({apiKey:'synthetic-private-key'})});assert.equal(cross.status,403);assert.equal(writes,0);
 const large=await app.request(base+'/deepseek/key',{method:'PUT',headers,body:JSON.stringify({apiKey:'x'.repeat(20000)})});assert.equal(large.status,413);assert.equal(writes,0);
 const saved=await app.request(base+'/deepseek/key',{method:'PUT',headers,body:JSON.stringify({apiKey:'synthetic-private-key'})});assert.equal(saved.status,200);assert.equal(writes,1);const text=await saved.text();assert.doesNotMatch(text,/synthetic-private-key|apiKey/);assert.equal(JSON.parse(text).providers[1].state,'unconfigured');
 const invalid=await app.request(base+'/default',{method:'PUT',headers,body:JSON.stringify({provider:'other'})});assert.equal(invalid.status,400);
});
