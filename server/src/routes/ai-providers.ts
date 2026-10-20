import { ProviderStorageError } from '../../../packages/core/src/provider-storage-error.js';
import { WorkBuddyError } from '../../../packages/core/src/workbuddy-service.js';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { localSessionGuard } from '../local-session.js';
import { AiProviderError, aiProviderId, type AiProviderService } from '../../../packages/core/src/ai-provider-service.js';
export function createAiProvidersRouter(service:AiProviderService|undefined,options:{port:number;sessionToken?:string}){
 const app=new Hono();app.use('/ai/providers/*',localSessionGuard(options));app.use('/ai/providers',localSessionGuard(options));
 app.use('/ai/providers/*',bodyLimit({maxSize:16384}));
 app.get('/ai/providers',async c=>service?c.json(await service.status()):c.json({error:'此入口需要内置引擎。'},503));
 app.get('/ai/providers/events',c=>{if(!service)return c.json({error:'此入口需要内置引擎。'},503);return streamSSE(c,async stream=>{let closed=false;const send=async(snapshot:Awaited<ReturnType<AiProviderService['status']>>)=>{if(!closed)await stream.writeSSE({event:'status',data:JSON.stringify(snapshot)});};const stop=service.subscribe(value=>{void send(value).catch(()=>{closed=true;});});try{await send(await service.status());await new Promise<void>(resolve=>stream.onAbort(()=>{closed=true;resolve();}));}finally{closed=true;stop();}});});
 app.onError((error,c)=>c.json({error:(error instanceof AiProviderError||error instanceof WorkBuddyError||error instanceof ProviderStorageError)?error.message:error instanceof SyntaxError?'请求格式无效。':'AI 服务操作失败，请重试。',...(error instanceof AiProviderError||error instanceof ProviderStorageError?{code:error.code}:{})},((error instanceof AiProviderError||error instanceof WorkBuddyError||error instanceof ProviderStorageError)?(error instanceof ProviderStorageError?503:error.status):error instanceof HTTPException?error.status:error instanceof SyntaxError?400:500) as 400));
 app.put('/ai/providers/default',async c=>{if(!service)throw new AiProviderError('内置引擎不可用。',503);const input=await c.req.json();return c.json(await service.setDefault(aiProviderId(input.provider)));});
 app.put('/ai/providers/deepseek/key',async c=>{if(!service)throw new AiProviderError('内置引擎不可用。',503);if(Number(c.req.header('content-length')??0)>16384)throw new AiProviderError('密钥请求过长。',413);const input=await c.req.json();if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!['apiKey','remember'].includes(key))||input.remember!==undefined&&typeof input.remember!=='boolean')throw new AiProviderError('密钥保存方式无效。');return c.json(await service.saveKey(input.apiKey,input.remember));});
 app.post('/ai/providers/deepseek/disconnect',async c=>{if(!service)throw new AiProviderError('内置引擎不可用。',503);return c.json(await service.disconnect());});
 app.post('/ai/providers/deepseek/test',async c=>{if(!service)throw new AiProviderError('内置引擎不可用。',503);return c.json(await service.test());});
 app.post('/ai/providers/workbuddy/login',async c=>{if(!service)throw new AiProviderError('内置引擎不可用。',503);const input=await c.req.json();if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!['region','remember'].includes(key))||input.remember!==undefined&&typeof input.remember!=='boolean')throw new AiProviderError('登录信息保存方式无效。');return c.json(await service.workbuddyAction('login',{region:input.region,remember:input.remember??true}));});
 for(const action of ['cancel','disconnect','test','models'] as const)app.post(`/ai/providers/workbuddy/${action}`,async c=>{if(!service)throw new AiProviderError('内置引擎不可用。',503);return c.json(await service.workbuddyAction(action));});
 app.put('/ai/providers/:provider/preference',async c=>{if(!service)throw new AiProviderError('内置引擎不可用。',503);return c.json(await service.setPreference(aiProviderId(c.req.param('provider')),await c.req.json()));});
 return app;
}
