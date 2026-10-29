import { workbuddyModels } from './workbuddy-models.js';
import { ProviderStorageError, storageError } from './provider-storage-error.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import catalog from './deepseek-model-catalog.json' with { type:'json' };
import type { AiProviderStatus } from './ai-provider-types.js';
import type { CodexModelOption } from './codex-account-types.js';
import type { ProviderKeyVault } from './ai-provider-service.js';
import { responsesToChat, anthropicToChat, chatChunks, ResponsesEncoder, collectChat, chatToAnthropic, WorkBuddyProtocolError } from '../../../tools/workbuddy2api/protocol.js';
type Value=Record<string,any>;
export type WorkBuddyRegion='domestic'|'international';
const endpoints={domestic:'https://copilot.tencent.com',international:'https://www.workbuddy.ai'};
const clientIdentity={
  domestic:{'User-Agent':'CodeBuddyIDE/4.12.0 CodeBuddy/4.12.0','X-IDE-Type':'CodeBuddyIDE','X-IDE-Name':'CodeBuddyIDE','X-IDE-Version':'4.12.0','X-Product-Version':'4.12.0'},
  international:{'User-Agent':'workbuddy-ai/5.7.6 workbuddy-ai/5.7.6 CLI/2.156.0','X-IDE-Type':'WorkBuddy','X-IDE-Name':'WorkBuddy','X-IDE-Version':'5.7.6'}
};
const platform={domestic:'VSCode',international:'workbuddy-ai'};
const noAuth={'X-No-Authorization':'true','X-No-User-Id':'true','X-No-Enterprise-Id':'true','X-No-Department-Info':'true'};
export class WorkBuddyError extends Error { constructor(message:string,readonly status=400){super(message);} }
function unwrap(value:Value):Value {return value?.data?.data??value?.data??value;}
async function upstreamFailure(response:Response){
  let code:number|undefined;
  // Only bounded numeric service codes leave this boundary. Never echo response bodies.
  const reader=response.body?.getReader();
  try{
    const chunks:Uint8Array[]=[];let length=0;
    if(reader)while(true){const {value,done}=await reader.read();if(done)break;length+=value.length;if(length>65536)throw new Error('error response too large');chunks.push(value);}
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const candidate=body?.code??body?.error?.code??body?.data?.code;
    if((typeof candidate==='number'||typeof candidate==='string')&&/^\d{1,6}$/.test(String(candidate)))code=Number(candidate);
  }catch{/* Unknown/invalid error bodies keep the fixed HTTP diagnosis. */}
  finally{if(reader){await reader.cancel().catch(()=>undefined);reader.releaseLock();}}
  const detail=`（HTTP ${response.status}${code===undefined?'':`，服务码 ${code}`}）`;
  if(code===11158)return new WorkBuddyError(`当前 WorkBuddy 账号无权使用此模型，请选择账号有权限的模型${detail}。`,403);
  if(code===11102)return new WorkBuddyError(`此 WorkBuddy 模型已下线，请刷新模型列表后重新选择${detail}。`,502);
  if(code===11150)return new WorkBuddyError(`此 WorkBuddy 模型不接受当前思考设置${detail}。`,502);
  if(response.status===401)return new WorkBuddyError(`WorkBuddy 登录已失效，请重新连接${detail}。`,401);
  if(response.status===429)return new WorkBuddyError(`WorkBuddy 请求受限或额度不足，请稍后重试${detail}。`,429);
  if(response.status===403)return new WorkBuddyError(`WorkBuddy 拒绝访问，请检查账号授权${detail}。`,403);
  return new WorkBuddyError(`WorkBuddy 未接受模型请求${detail}，请稍后重试或检查连接。`,502);
}
export class WorkBuddyService extends EventEmitter {
  #session?:Value;#loaded?:Promise<void>;#server?:Server;#starting?:Promise<string>;#origin?:string;#localKey=randomBytes(32).toString('hex');
  #login?:AbortController;#loginId?:string;#loginRegion?:WorkBuddyRegion;#error='';#disposed=false;#refreshing?:Promise<void>;#finishing?:Promise<void>;
  #sessionLoading?:Promise<void>;#sessionFailure?:ProviderStorageError;#verified=false;#region?:WorkBuddyRegion;#modelRefresh?:Promise<void>;
  #models:CodexModelOption[]=[];#preference={model:'',effort:'none'};#active=new Set<AbortController>();#owners?:Promise<Record<string,string>>;#ownershipMutation:Promise<unknown>=Promise.resolve();
  readonly catalogPath:string;readonly statePath:string;
  constructor(readonly options:{appDataDir:string;vault?:ProviderKeyVault;fetch?:typeof fetch;busy:()=>boolean;restart:()=>Promise<void>;pollMs?:number;loginTimeoutMs?:number}) {
    super();this.catalogPath=path.join(options.appDataDir,'workbuddy-model-catalog.json');this.statePath=path.join(options.appDataDir,'workbuddy-preferences.json');
  }
  async #load(){return this.#loaded??=(async()=>{
    try{const state=JSON.parse(await fs.readFile(this.statePath,'utf8'));if(!Array.isArray(state.models)||!state.models.every((m:Value)=>typeof m?.model==='string'&&/^[a-zA-Z0-9._:-]{1,160}$/.test(m.model)&&Array.isArray(m.supportedReasoningEfforts)))throw new Error('invalid');this.#models=state.models;this.#preference=state.models.length?this.#validate(state.preference):{model:'',effort:'none'};if(state.catalogVersion!==2)this.#models=[];if(state.region==='domestic'||state.region==='international')this.#region=state.region;}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw new WorkBuddyError('WorkBuddy 模型设置无法读取。',500);}
  })().catch(error=>{this.#loaded=undefined;throw error;});}
  async #loadSession(){
    await this.#load();if(this.#session)return;
    return this.#sessionLoading??=(async()=>{
      let raw:string|null|undefined;
      try{raw=await this.options.vault?.read();this.#sessionFailure=undefined;}
      catch(error){this.#sessionFailure=storageError(error);throw this.#sessionFailure;}
      if(raw){try{const session=JSON.parse(raw);if(!Object.hasOwn(endpoints,session.region)||!session.auth?.accessToken||!session.account?.uid)throw new Error('invalid');this.#session=session;this.#region=session.region;}
        catch{this.#sessionFailure=new ProviderStorageError('STORAGE_INVALID_DATA');throw this.#sessionFailure;}}
    })().finally(()=>{this.#sessionLoading=undefined;});
  }
  #idle(){if(this.#modelRefresh)throw new WorkBuddyError('模型列表正在刷新，请稍后重试。',409);if(this.options.busy()||this.#active.size)throw new WorkBuddyError('请先结束正在执行或排队的任务。',409);}
  #notify(){this.emit('change');}
  async status():Promise<AiProviderStatus>{
    let configured=false,failure=this.#sessionFailure;
    try{await this.#load();configured=await this.options.vault?.has()??false;}
    catch(error){return {id:'workbuddy',label:'WorkBuddy',state:'unavailable',configured:false,models:[],preference:null,quota:{state:'unsupported'},capabilities:{imageGeneration:false,realtime:false,webSearch:false},...(error instanceof ProviderStorageError?{error:error.message,errorCode:error.code}:{error:'WorkBuddy 登录或模型设置无法读取，请检查后重试。'})};}
    const region=this.#session?.region??this.#loginRegion??this.#region;
    return {id:'workbuddy',label:'WorkBuddy',state:!this.options.vault||failure?'unavailable':this.#login?'logging-in':this.#error?'error':configured&&this.#verified&&this.#models.length?'ready':'unconfigured',configured,...(region?{region}:{}),models:configured?structuredClone(this.#models):[],preference:configured&&this.#preference.model?{provider:'workbuddy',...this.#preference}:null,quota:{state:'unsupported'},capabilities:{imageGeneration:false,realtime:false,webSearch:false},...(failure?{error:failure.message,errorCode:failure.code}:this.#error?{error:this.#error}:{})};
  }
  async #json(region:WorkBuddyRegion,method:string,route:string,headers:Record<string,string>={},body?:Value,signal?:AbortSignal){
    const response=await(this.options.fetch??fetch)(endpoints[region]+route,{method,headers:{...clientIdentity[region],'Content-Type':'application/json',...headers},...(body?{body:JSON.stringify(body)}:{}),redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(20000)]):AbortSignal.timeout(20000)});
    if(!response.ok)throw new WorkBuddyError(response.status===401?'WorkBuddy 登录已失效，请重新连接。':response.status===429?'WorkBuddy 请求过于频繁，请稍后重试。':'WorkBuddy 服务请求失败，请检查网络和账号。',response.status===401?401:502);
    const raw=await response.text();if(raw.length>4*1024*1024)throw new WorkBuddyError('WorkBuddy 返回的数据过大。',502);
    let value:Value;try{value=JSON.parse(raw);}catch{throw new WorkBuddyError('WorkBuddy 返回了无效数据。',502);}
    if(route.startsWith('/v2/plugin/auth/token?')&&value.code===11217)return {};
    if(value.code!==undefined&&value.code!==0)throw new WorkBuddyError('WorkBuddy 未接受请求，请检查账号状态。',502);
    return unwrap(value);
  }
  async login(input:unknown){
    await this.#loadSession();this.#idle();
    const options = typeof input === 'string' ? { region: input, remember: true } : input as { region?: unknown; remember?: unknown } | null;
    const region = options?.region, remember = options?.remember ?? true;
    if(region!=='domestic'&&region!=='international')throw new WorkBuddyError('请选择国内版或国际版。');
    if(typeof remember!=='boolean')throw new WorkBuddyError('登录信息保存方式无效。');
    if(!this.options.vault)throw new WorkBuddyError('请在桌面版连接 WorkBuddy。',503);
    const previousRemember = await this.options.vault.remembered?.() ?? true;
    if(this.#login)throw new WorkBuddyError('已有登录正在进行，请完成或取消。',409);
    const controller=new AbortController(),id=randomUUID();this.#login=controller;this.#loginId=id;this.#loginRegion=region;this.#error='';
    try {
      const result=await this.#json(region,'POST',`/v2/plugin/auth/state?platform=${platform[region]}`,noAuth,{},controller.signal);
      if(typeof result.state!=='string'||typeof result.authUrl!=='string')throw new WorkBuddyError('WorkBuddy 登录入口无效。',502);
      const url=new URL(result.authUrl);const hosts=region==='domestic'?['copilot.tencent.com','www.codebuddy.cn','codebuddy.cn']:['www.workbuddy.ai','workbuddy.ai','www.codebuddy.ai','codebuddy.ai'];
      if(url.protocol!=='https:'||!hosts.includes(url.hostname)||url.username||url.password||url.port)throw new WorkBuddyError('WorkBuddy 登录地址未通过校验。',502);
      void this.#poll(region,result.state,id,controller,remember,previousRemember).catch(()=>{});this.#notify();return {loginId:id,authUrl:url.href};
    } catch(error){if(this.#login===controller){this.#login=undefined;this.#loginId=undefined;this.#error='WorkBuddy 登录启动失败，请重试。';this.#notify();}throw error;}
  }
  async #poll(region:WorkBuddyRegion,state:string,id:string,controller:AbortController,remember:boolean,previousRemember:boolean){
    const deadline=Date.now()+(this.options.loginTimeoutMs??300000);
    try {
      while(Date.now()<deadline){await delay(this.options.pollMs??1500,undefined,{signal:controller.signal,ref:false});
        const token=await this.#json(region,'GET',`/v2/plugin/auth/token?state=${encodeURIComponent(state)}`,noAuth,undefined,controller.signal);
        if(!token?.accessToken)continue;
        const account=await this.#json(region,'GET',`/v2/plugin/login/account?state=${encodeURIComponent(state)}`,{'X-No-User-Id':'true','X-No-Enterprise-Id':'true','X-No-Department-Info':'true',Authorization:`Bearer ${token.accessToken}`,...(token.domain?{'X-Domain':String(token.domain)}:{})},undefined,controller.signal);
        if(!account?.uid)throw new WorkBuddyError('WorkBuddy 账号信息不完整。');
        if(controller.signal.aborted||id!==this.#loginId||this.#disposed)return;
        // Account switches are serialized by the AI service; late completions cannot replace a cancelled login.
        const session={region,auth:token,account:{uid:account.uid,enterpriseId:account.enterpriseId}};
        const previous={session:this.#session,models:this.#models,preference:this.#preference};
        this.#finishing=(async()=>{
          const current=()=>!controller.signal.aborted&&id===this.#loginId&&!this.#disposed;
          const restore=async()=>{await this.options.vault!.write(previous.session?JSON.stringify(previous.session):null,previousRemember);this.#session=previous.session;this.#models=previous.models;this.#preference=previous.preference;await this.#save();await this.options.restart();};
          await this.options.vault!.write(JSON.stringify(session),remember);
          if(!current()){await restore();return;}
          this.#session=session;this.#models=[];this.#preference={model:'',effort:'none'};
          try{await this.refreshModels();if(!current()){await restore();return;}await this.options.restart();if(!current()){await restore();return;}this.#error='';}
          catch(error){await restore();throw error;}
        })();
        try{await this.#finishing;}finally{this.#finishing=undefined;}return;
      }
      throw new WorkBuddyError('WorkBuddy 登录超时，请重试。');
    } catch(error){if(!controller.signal.aborted)this.#error=error instanceof WorkBuddyError?error.message:'WorkBuddy 登录失败，请检查网络后重试。';}
    finally{if(this.#login===controller){this.#login=undefined;this.#loginId=undefined;this.#notify();}}
  }
  async cancel(){this.#login?.abort();await this.#finishing;this.#login=undefined;this.#loginId=undefined;this.#notify();}
  async disconnect(){await this.#load();this.#idle();await this.cancel();await this.options.vault?.write(null);this.#session=undefined;this.#sessionFailure=undefined;this.#verified=false;this.#models=[];this.#preference={model:'',effort:'none'};this.#error='';await this.#save();await this.options.restart();this.#notify();}
  #headers(refresh=false):Record<string,string>{const s=this.#session;if(!s)throw new WorkBuddyError('请先连接 WorkBuddy。',409);return {'X-User-Id':String(s.account.uid),...(refresh?{'X-Refresh-Token':String(s.auth.refreshToken??'')}:{Authorization:`Bearer ${s.auth.accessToken}`}),...(s.account.enterpriseId?{'X-Enterprise-Id':String(s.account.enterpriseId),'X-Tenant-Id':String(s.account.enterpriseId)}:{}),...(s.auth.domain?{'X-Domain':String(s.auth.domain)}:{})};}
  async #refresh(){if(this.#refreshing)return this.#refreshing;return this.#refreshing=(async()=>{const s=this.#session;if(!s?.auth.refreshToken)throw new WorkBuddyError('WorkBuddy 登录已过期，请重新连接。',401);const token=await this.#json(s.region,'POST','/v2/plugin/auth/token/refresh',{...this.#headers(true),'X-Auth-Refresh-Source':'plugin'},{});if(!token.accessToken)throw new WorkBuddyError('WorkBuddy 登录刷新失败，请重新连接。',401);const session={...s,auth:{...s.auth,...token}};await this.options.vault!.write(JSON.stringify(session));this.#session=session;})().finally(()=>{this.#refreshing=undefined;});}
  async #authenticated(){await this.#loadSession();if(!this.#session)throw new WorkBuddyError('请先连接 WorkBuddy。',409);const expires=Number(this.#session.auth.expiresAt);if(expires&&expires<Date.now()+60000)await this.#refresh();}
  async refreshModels(){return this.#modelRefresh??=(this.#fetchModels()).catch(error=>{this.#verified=false;if(!(error instanceof ProviderStorageError))this.#error=error instanceof WorkBuddyError?error.message:'WorkBuddy 模型列表刷新失败，请检查网络后点击刷新模型列表。';this.#notify();throw error;}).finally(()=>{this.#modelRefresh=undefined;});}
  async #fetchModels(){await this.#authenticated();const s=this.#session!;
    const value=await this.#json(s.region,'GET','/v3/config?repos=',{...this.#headers(),...clientIdentity[s.region as WorkBuddyRegion],'Accept':'application/json','X-Product':'SaaS'});
    if(!Array.isArray(value.models))throw new WorkBuddyError('WorkBuddy 模型列表暂不可用。',502);
    const nextModels=workbuddyModels(value.models);
    if(!nextModels.length)throw new WorkBuddyError('此账号没有返回可用聊天模型。',502);
    await this.#commit(nextModels,nextModels.some(m=>m.model===this.#preference.model)?this.#preference:{model:nextModels[0]!.model,effort:'none'});
    this.#verified=true;this.#error='';this.#notify();
  }
  #validate(value:{model?:unknown;effort?:unknown}){if(typeof value?.model!=='string'||!this.#models.some(m=>m.model===value.model)||value.effort!=='none')throw new WorkBuddyError('请选择账号返回的 WorkBuddy 模型。');return {model:value.model,effort:'none'};}
  async preference(value:{model:string;effort:string}){await this.#load();this.#idle();await this.#commit(this.#models,this.#validate(value));this.#notify();}
  // 两个文件需一起生效：保存失败时恢复内存，并尽量把两个文件写回原值，避免只提交其中一个。
  async #commit(models:CodexModelOption[],preference:{model:string;effort:string}){
    const previous={models:this.#models,preference:this.#preference};
    this.#models=models;this.#preference=preference;
    try{await this.#save();}
    catch(error){this.#models=previous.models;this.#preference=previous.preference;await this.#save().catch(()=>undefined);throw error;}
  }
  async #save(){await fs.mkdir(this.options.appDataDir,{recursive:true});for(const [file,value] of [[this.statePath,{catalogVersion:2,region:this.#session?.region??this.#region,models:this.#models,preference:this.#preference}],[this.catalogPath,{models:this.#models.map((m,index)=>({...catalog.models[0],slug:m.model,display_name:m.displayName,description:'WorkBuddy 账号模型',base_instructions:'You are a helpful assistant. Follow the user instructions and use available tools when needed.',model_messages:undefined,default_reasoning_level:'none',supported_reasoning_levels:[{effort:'none',description:'由服务决定'}],input_modalities:['text'],context_window:32768,max_context_window:32768,auto_compact_token_limit:24576,supports_reasoning_summaries:false,support_verbosity:false,include_skills_usage_instructions:false,web_search_tool_type:'text',supports_search_tool:false,prefer_websockets:false,use_responses_lite:false,priority:index}))}]] as const){const temp=`${file}.${randomUUID()}.tmp`;await fs.writeFile(temp,JSON.stringify(value),{mode:0o600,flag:'wx'});await fs.rename(temp,file);}}
  async identity(){await this.#authenticated();if(this.#login)throw new WorkBuddyError('请先完成或取消 WorkBuddy 登录。',409);const s=this.#session!;return createHash('sha256').update(JSON.stringify([s.region,s.account.uid,s.account.enterpriseId??''])).digest('hex');}
  async #threadOwners(){return this.#owners??=(async()=>{try{const data=JSON.parse(await fs.readFile(path.join(this.options.appDataDir,'workbuddy-thread-owners.json'),'utf8'));if(!data||Array.isArray(data)||typeof data!=='object'||Object.values(data).some(v=>typeof v!=='string'||!/^[a-f0-9]{64}$/.test(v)))throw new Error('invalid');return data as Record<string,string>;}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return Object.create(null) as Record<string,string>;throw new WorkBuddyError('WorkBuddy 会话归属记录无法读取。',500);}})();}
  async assertThread(id:string){const identity=await this.identity(),owners=await this.#threadOwners();if(!Object.hasOwn(owners,id)||owners[id]!==identity)throw new WorkBuddyError('该会话属于其他 WorkBuddy 账号或归属无法确认，请切换原账号或新建聊天。',409);}
  recordThread(id:string,identity:string){const action=this.#ownershipMutation.then(async()=>{if(identity!==await this.identity())throw new WorkBuddyError('WorkBuddy 账号已切换，请重新新建聊天。',409);const owners=await this.#threadOwners();if(Object.hasOwn(owners,id)&&owners[id]!==identity)throw new WorkBuddyError('WorkBuddy 会话归属不一致。',409);Object.defineProperty(owners,id,{value:identity,writable:true,enumerable:true,configurable:true});const file=path.join(this.options.appDataDir,'workbuddy-thread-owners.json'),temp=`${file}.${randomUUID()}.tmp`;await fs.writeFile(temp,JSON.stringify(owners),{flag:'wx',mode:0o600});await fs.rename(temp,file);});this.#ownershipMutation=action.catch(()=>undefined);return action;}
  async execution(override?:{model:string;effort:string}){if(this.#login)throw new WorkBuddyError('请先完成或取消 WorkBuddy 登录。',409);await this.#authenticated();if(!this.#verified||!this.#models.length)await this.refreshModels();return {provider:'workbuddy' as const,...this.#validate(override??this.#preference)};}
  async launch(){await this.#authenticated();if(!this.#verified||!this.#models.length)await this.refreshModels();await this.#save();return {id:'workbuddy',baseUrl:await this.start(),apiKey:this.#localKey,catalogPath:this.catalogPath};}
  async config(){const runtime=await this.launch();return {model_catalog_json:runtime.catalogPath,model_providers:{workbuddy:{name:'WorkBuddy',base_url:runtime.baseUrl,wire_api:'responses',env_key:'WORKBUDDY_PROXY_KEY',requires_openai_auth:false,supports_websockets:false}},web_search:'disabled'};}
  async test(){await this.#load();this.#idle();try{await this.refreshModels();const response=await this.#chat({model:this.#preference.model,messages:[{role:'user',content:'Reply with OK.'}],max_tokens:16});const chat=await collectChat(chatChunks(response),this.#preference.model);if(!chat.choices[0]?.message?.content)throw new WorkBuddyError('模型未返回测试回复。',502);this.#error='';await this.options.restart();}catch(error){this.#error=error instanceof WorkBuddyError||error instanceof WorkBuddyProtocolError?error.message:'WorkBuddy 模型验证失败，请检查账号和网络。';throw new WorkBuddyError(this.#error,502);}finally{this.#notify();}}
  async #chat(body:Value,signal?:AbortSignal){await this.#authenticated();const region=this.#session!.region as WorkBuddyRegion;
    if(!this.#models.some(m=>m.model===body.model))throw new WorkBuddyError('模型不在此账号返回的列表中。');
    if(!Array.isArray(body.messages)||!body.messages.length)throw new WorkBuddyError('消息不能为空。');
    const messages=body.messages[0]?.role==='system'?body.messages:[{role:'system',content:'You are a helpful assistant.'},...body.messages];
    const messageId=randomBytes(16).toString('hex'),requestId=randomBytes(16).toString('hex');
    const headers={
      ...clientIdentity[region],'X-Domain':region==='international'?'www.workbuddy.ai':'www.codebuddy.cn',...this.#headers(),
      'Content-Type':'application/json','Accept':region==='international'?'application/json':'*/*','X-Product':'SaaS',
      'X-Agent-Intent':'craft','X-Conversation-Id':randomUUID(),'X-Requested-With':'XMLHttpRequest',
      'X-Conversation-Message-Id':messageId,'X-Conversation-Request-Id':requestId,'X-Request-Id':region==='international'?messageId:requestId,
      ...(region==='international'?{'X-Agent-Purpose':'conversation','X-Agent-Type':'main','X-Private-Data':'true','X-CodeBuddy-Request':'1'}:{'X-Product-Code':'codebuddy','X-Env-Id':'production','X-Model-Id':String(body.model)})
    };
    const request=()=> (this.options.fetch??fetch)(endpoints[region]+'/v2/chat/completions',{method:'POST',headers:{...headers,...this.#headers()},body:JSON.stringify({...body,messages,stream:true,stream_options:{include_usage:true}}),redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(180000)]):AbortSignal.timeout(180000)});
    let result=await request();if(result.status===401){await result.body?.cancel();await this.#refresh();result=await request();}
    if(!result.ok)throw await upstreamFailure(result);return result;
  }
  start():Promise<string>{if(this.#disposed)return Promise.reject(new WorkBuddyError('WorkBuddy 服务已关闭。',503));if(this.#origin)return Promise.resolve(this.#origin+'/v1');return this.#starting??=(async()=>{
    const server=createServer((req,res)=>{void this.#handle(req,res);});this.#server=server;server.requestTimeout=200000;server.headersTimeout=10000;
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});const address=server.address();if(!address||typeof address==='string')throw new WorkBuddyError('本机连接启动失败。',503);this.#origin=`http://127.0.0.1:${address.port}`;return this.#origin+'/v1';})().finally(()=>{this.#starting=undefined;});}
  async #handle(req:import('node:http').IncomingMessage,res:import('node:http').ServerResponse){
    const controller=new AbortController();this.#active.add(controller);res.on('close',()=>controller.abort());
    const fail=(status:number,message:string)=>{if(res.destroyed)return;if(res.headersSent){res.write(`event: error\ndata: ${JSON.stringify({type:'error',error:{message}})}\n\n`);res.end();}else{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message}}));}};
    try {
      const expected=new URL(this.#origin!).host;const key=req.headers.authorization?.replace(/^Bearer /,'')??'';
      if(req.headers.host!==expected||req.headers.origin||key.length!==this.#localKey.length||!timingSafeEqual(Buffer.from(key),Buffer.from(this.#localKey)))return fail(401,'此连接仅供工作台使用。');
      if(req.method==='GET'&&req.url==='/v1/models'){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({object:'list',data:this.#models.map(m=>({id:m.model,object:'model',owned_by:'workbuddy'}))}));return;}
      if(req.method!=='POST'||!['/v1/responses','/v1/chat/completions','/v1/messages'].includes(req.url??''))return fail(404,'接口不存在。');
      let length=0;const chunks:Buffer[]=[];for await(const chunk of req){length+=chunk.length;if(length>16*1024*1024)throw new WorkBuddyError('请求内容过大。',413);chunks.push(chunk);}
      let original:Value;try{original=JSON.parse(Buffer.concat(chunks).toString());if(!original||typeof original!=='object'||Array.isArray(original))throw new Error('invalid');}catch{throw new WorkBuddyError('请求格式无效。');}
      const kind=req.url==='/v1/responses'?'responses':req.url==='/v1/messages'?'anthropic':'chat';const body=kind==='responses'?responsesToChat(original):kind==='anthropic'?anthropicToChat(original):original;
      const upstream=await this.#chat(body,controller.signal);
      if(original.stream){res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});const write=async(value:string)=>{if(controller.signal.aborted)throw new Error('cancelled');if(!res.write(value))await new Promise<void>((resolve,reject)=>{const close=()=>{cleanup();reject(new Error('closed'));},drain=()=>{cleanup();resolve();},cleanup=()=>{res.off('close',close);res.off('drain',drain);};res.once('close',close);res.once('drain',drain);});};
        const event=async(value:Value)=>write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`);
        if(kind==='responses'){const encoder=new ResponsesEncoder(body.model,new Set((original.tools??[]).filter((t:Value)=>t.type==='custom').map((t:Value)=>t.name)),original.tools??[]);for(const e of encoder.start())await event(e);for await(const chunk of chatChunks(upstream))for(const e of encoder.feed(chunk))await event(e);for(const e of encoder.finish())await event(e);}
        else if(kind==='chat'){for await(const chunk of chatChunks(upstream))await write(`data: ${JSON.stringify(chunk)}\n\n`);await write('data: [DONE]\n\n');}
        else {const message=chatToAnthropic(await collectChat(chatChunks(upstream),body.model));await event({type:'message_start',message:{...message,content:[],stop_reason:null}});for(const [index,part]of message.content.entries()){await event({type:'content_block_start',index,content_block:part.type==='text'?{type:'text',text:''}:{...part,input:{}}});await event({type:'content_block_delta',index,delta:part.type==='text'?{type:'text_delta',text:part.text}:{type:'input_json_delta',partial_json:JSON.stringify(part.input)}});await event({type:'content_block_stop',index});}await event({type:'message_delta',delta:{stop_reason:message.stop_reason,stop_sequence:null},usage:message.usage});await event({type:'message_stop'});}
        res.end();
      }else {let result:Value;if(kind==='responses'){const encoder=new ResponsesEncoder(body.model,new Set((original.tools??[]).filter((t:Value)=>t.type==='custom').map((t:Value)=>t.name)),original.tools??[]);for await(const chunk of chatChunks(upstream))encoder.feed(chunk);result=encoder.finish().at(-1)!.response;}else{const chat=await collectChat(chatChunks(upstream),body.model);result=kind==='anthropic'?chatToAnthropic(chat):chat;}res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(result));}
    }catch(error){fail(error instanceof WorkBuddyError?error.status:error instanceof WorkBuddyProtocolError?400:502,error instanceof WorkBuddyError||error instanceof WorkBuddyProtocolError?error.message:'WorkBuddy 请求失败，请检查连接后重试。');}
    finally{this.#active.delete(controller);}
  }
  async dispose(){this.#disposed=true;await this.cancel();for(const controller of this.#active)controller.abort();await this.#starting?.catch(()=>{});const server=this.#server;if(server)await new Promise<void>((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeAllConnections();});this.#server=undefined;this.#origin=undefined;}
}
