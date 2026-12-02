import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AiProviderService, AiProviderError } from './ai-provider-service.js';
import { CodexConversationClient } from './codex-conversation-client.js';
class Client extends CodexConversationClient { restarts=0; override async restart(){this.restarts++;} }
test('首次状态和准备不读取 DeepSeek 密钥，显式验证解密失败可恢复',async()=>{
 const {ProviderStorageError}=await import('./provider-storage-error.js');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ai-provider-lazy-'));let reads=0,requests=0,denied=true;
 const service=new AiProviderService({appDataDir:dir,client:new Client(),busy:()=>false,vault:{has:async()=>true,write:async()=>{},read:async()=>{reads++;if(denied)throw new ProviderStorageError('STORAGE_DECRYPT_FAILED');return 'synthetic-key';}},fetch:async()=>{requests++;return Response.json({data:[{id:'deepseek-flash'}]});}});
 await service.prepare();for(let i=0;i<2;i++)assert.equal((await service.status()).providers[1]!.state,'unconfigured');
 assert.equal(reads,0);assert.equal(requests,0);
 await assert.rejects(service.test(),/无法解密/);assert.equal((await service.status()).providers[1]!.errorCode,'STORAGE_DECRYPT_FAILED');assert.equal(reads,1);assert.equal(requests,0);
 denied=false;await service.execution(undefined,'deepseek');assert.equal(reads,2);assert.equal(requests,1);assert.equal((await service.status()).providers[1]!.state,'ready');
});
test('DeepSeek保存未验证、鉴权测试、忙时拒绝与非敏感持久化',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ai-provider-test-'));const client=new Client();let key:string|null=null,busy=false,valid=true;
 const service=new AiProviderService({appDataDir:dir,client,busy:()=>busy,vault:{read:async()=>key,has:async()=>!!key,write:async value=>{key=value;}},fetch:async(input,init)=>{assert.equal(input,'https://api.deepseek.com/models');assert.equal(new Headers(init?.headers).get('Authorization'),['Bearer',key].join(' '));return Response.json(valid?{data:[{id:'deepseek-flash'}]}:{error:'private error'},{status:valid?200:401});}});
 await service.saveKey('synthetic-key-123456');assert.equal(client.restarts,1);assert.equal((await service.status()).providers[1].state,'unconfigured');assert.equal((await service.execution(undefined,'deepseek')).model,'deepseek-flash');
 await service.test();assert.equal((await service.execution(undefined,'deepseek')).model,'deepseek-flash');await service.setDefault('deepseek');await service.setPreference('deepseek',{model:'deepseek-v4-pro',effort:'max'});assert.equal((await service.execution(undefined,'deepseek')).effort,'max');
 await assert.rejects(service.execution({model:'gpt-6-sol',effort:'medium'},'deepseek'),/支持/);
 busy=true;await assert.rejects(service.disconnect(),e=>e instanceof AiProviderError&&e.status===409);assert.ok(key);assert.equal(client.restarts,1);busy=false;
 const state=await fs.readFile(service.statePath,'utf8');assert.doesNotMatch(state,/synthetic-key|Bearer/);assert.doesNotMatch(JSON.stringify(await service.status()),/synthetic-key|Bearer/);
 const config=await service.config('deepseek');assert.equal((config.model_providers as any).deepseek.base_url,'https://api.deepseek.com/');assert.doesNotMatch(JSON.stringify(config),/synthetic-key/);
 const restored=new AiProviderService({...service.options,client:new Client()});assert.equal((await restored.execution(undefined,'deepseek')).model,'deepseek-v4-pro');assert.equal((await restored.status()).providers[1].state,'ready');
 valid=false;await assert.rejects(service.test(),{code:'DEEPSEEK_KEY_REJECTED'});assert.equal((await service.status()).providers[1].state,'error');
 await service.disconnect();assert.equal(key,null);
});

test('存储告警恢复后清除，独立连接错误保留，未知错误不回显',async()=>{
 const {ProviderStorageError}=await import('./provider-storage-error.js');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ai-provider-recovery-'));
 let failed=true,valid=true;
 const service=new AiProviderService({appDataDir:dir,client:new Client(),busy:()=>false,
  vault:{read:async()=> 'synthetic-key',write:async()=>{},has:async()=>{if(failed)throw new ProviderStorageError('STORAGE_ACCESS_DENIED');return true;}},
  fetch:async()=>Response.json(valid?{data:[{id:'deepseek-flash'}]}:{},{status:valid?200:401})});
 const read=async()=>(await service.status()).providers[1]!;
 assert.equal((await read()).errorCode,'STORAGE_ACCESS_DENIED');
 failed=false;assert.equal((await read()).error,undefined);
 await service.test();assert.equal((await read()).state,'ready');
 valid=false;await assert.rejects(service.test(),{code:'DEEPSEEK_KEY_REJECTED'});
 failed=true;assert.equal((await read()).errorCode,'STORAGE_ACCESS_DENIED');
 failed=false;assert.match((await read()).error!,/拒绝了已保存/);assert.equal((await read()).errorCode,undefined);
 const broken=new AiProviderService({...service.options,vault:{...service.options.vault!,has:async()=>{throw new Error('synthetic-private');}}});
 assert.doesNotMatch(JSON.stringify(await broken.status()),/synthetic-private/);
});
test('默认服务保存失败时当前进程继续使用旧设置',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ai-provider-save-fail-'));
 const service=new AiProviderService({appDataDir:dir,client:new Client(),busy:()=>false});
 const before=(await service.status()).defaultProvider;
 await fs.chmod(dir,0o500);
 try{await assert.rejects(service.setDefault(before==='deepseek'?'openai':'deepseek'),{code:'PROVIDER_SETTINGS_WRITE_FAILED'});}
 finally{await fs.chmod(dir,0o755);}
 assert.equal((await service.status()).defaultProvider,before);
});
