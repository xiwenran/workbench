import { storageError, type ProviderStorageError } from './provider-storage-error.js';
import type { WorkBuddyService } from './workbuddy-service.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import catalog from './deepseek-model-catalog.json' with { type: 'json' };
import { aiProviderActionErrors, type AiProviderId, type AiExecution, type AiProviderStatus, type AiProvidersSnapshot } from './ai-provider-types.js';
import type { CodexAccountService } from './codex-account-service.js';
import type { CodexConversationClient } from './codex-conversation-client.js';
export interface ProviderKeyVault { read(): Promise<string | null>; write(key: string | null, remember?: boolean): Promise<void>; has(): Promise<boolean>; remembered?(): Promise<boolean> }
export class AiProviderError extends Error { constructor(message: string, readonly status = 400, readonly code = 'PROVIDER_INVALID') { super(message); } }
export function aiProviderId(value: unknown): AiProviderId { if (value !== 'openai' && value !== 'deepseek' && value !== 'workbuddy') throw new AiProviderError('AI 服务无效'); return value; }
const models = catalog.models.map((m,index) => ({ id:m.slug, model:m.slug, displayName:m.display_name, isDefault:index === 0, defaultReasoningEffort:m.default_reasoning_level, supportedReasoningEfforts:m.supported_reasoning_levels.map(e=>e.effort), inputModalities:m.input_modalities }));
export function deepseekCatalogPath(directory:string){return path.join(directory,`deepseek-models-${createHash('sha256').update(JSON.stringify(catalog)).digest('hex').slice(0,16)}.json`);}
/** The catalog is a fixed snapshot of DeepSeek's official Codex integration, not fetched at runtime. */
export class AiProviderService {
  #default: AiProviderId = 'openai';
  #preference = { model:'deepseek-flash', effort:'high' };
  #verified = false;
  #error = '';
  #storageFailure?: ProviderStorageError;
  #loaded?: Promise<void>;
  #mutation: Promise<unknown> = Promise.resolve();
  #updating = false;
  #listeners = new Set<(snapshot: AiProvidersSnapshot) => void>();
  readonly statePath: string;
  readonly catalogPath: string;
  constructor(readonly options: { appDataDir:string; client:CodexConversationClient; account?:CodexAccountService; vault?:ProviderKeyVault; workbuddy?:WorkBuddyService; busy:()=>boolean; fetch?:typeof fetch }) {
    this.statePath=path.join(options.appDataDir,'ai-provider-preferences.json');
    this.catalogPath=deepseekCatalogPath(options.appDataDir);
    options.workbuddy?.on("change",()=>{ void this.#publish().catch(error=>console.error("WorkBuddy 状态更新失败", error instanceof Error ? error.message : "未知错误")); });
  }
  async #load() { return this.#loaded ??= (async()=>{
    try { const state=JSON.parse(await fs.readFile(this.statePath,'utf8')); this.#default=aiProviderId(state.defaultProvider); this.#preference=this.#validate(state.preference); }
    catch(error) { if ((error as NodeJS.ErrnoException).code!=='ENOENT') { this.#loaded=undefined; throw new AiProviderError('AI 服务设置读取失败，请检查应用数据。',500); } }
    await fs.mkdir(path.dirname(this.catalogPath),{recursive:true});
    const bytes=JSON.stringify(catalog);
    try { if(await fs.readFile(this.catalogPath,'utf8')===bytes)return; throw new AiProviderError('模型目录校验失败。',500); }
    catch(error) { if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error; }
    await fs.writeFile(this.catalogPath,bytes,{flag:'wx',mode:0o600});
  })(); }
  #validate(value: {model?:unknown;effort?:unknown}) {
    const model=models.find(m=>m.model===value?.model);
    if(!model || typeof value?.effort!=='string' || !model.supportedReasoningEfforts.includes(value.effort))throw new AiProviderError('请选择该服务支持的模型与思考强度。');
    return {model:model.model,effort:value.effort};
  }
  async defaultProvider(){await this.#load();return this.#default;}
  async prepare(){await this.#load();}
  async config(provider:AiProviderId):Promise<Record<string,unknown>> {await this.#load();if(provider==='workbuddy'){if(!this.options.workbuddy)throw new AiProviderError('WorkBuddy 不可用。',503);return this.options.workbuddy.config();}return provider==='deepseek'?{model_catalog_json:this.catalogPath,model_providers:{deepseek:{name:'DeepSeek',base_url:'https://api.deepseek.com/',wire_api:'responses',env_key:'DEEPSEEK_API_KEY',requires_openai_auth:false,supports_websockets:false}},web_search:'disabled'}:{};}
  async execution(override?:{model:string;effort:string},provider:AiProviderId='openai'):Promise<AiExecution>{
    await this.#load(); if(this.#updating)throw new AiProviderError('AI 服务正在更新，请稍后重试。',409,'PROVIDER_BUSY');
    if(provider==='workbuddy'){if(!this.options.workbuddy)throw new AiProviderError('WorkBuddy 不可用。',503);return this.options.workbuddy.execution(override);}
    if(provider==='openai'){if(!this.options.account)throw new AiProviderError('内置引擎不可用。',503);return {provider,...await this.options.account.getExecutionConfig(override)};}
    if(!this.options.vault || !await this.options.vault.has())throw new AiProviderError('请先在 AI 服务中保存 DeepSeek 密钥。',409);
    if(!this.#verified)await this.test();
    return {provider,...this.#validate(override??this.#preference)};
  }
  async status():Promise<AiProvidersSnapshot>{
    await this.#load();const a=this.options.account?.readStatus();let configured=false;
    let storageFailure=this.#storageFailure;
    try{configured=await this.options.vault?.has()??false;}catch(error){storageFailure=storageError(error);}
    const openai:AiProviderStatus={id:'openai',label:'ChatGPT',state:a?.state==='ready'?'ready':a?.engine.available?'unconfigured':'unavailable',configured:a?.state==='ready',models:a?.models??[],preference:a?.preference?{provider:'openai',...a.preference}:null,quota:{state:a?.rateLimits.length?'available':'unavailable'},capabilities:{imageGeneration:a?.imageGeneration==='available',realtime:true,webSearch:true}};
    const deepseek:AiProviderStatus={id:'deepseek',label:'DeepSeek',state:!this.options.vault?'unavailable':storageFailure||this.#error?'error':configured&&this.#verified?'ready':'unconfigured',configured,models:structuredClone(models),preference:{provider:'deepseek',...this.#preference},quota:{state:'unsupported'},capabilities:{imageGeneration:false,realtime:false,webSearch:false},...(storageFailure?{error:storageFailure.message,errorCode:storageFailure.code}:this.#error?{error:this.#error}:{})};
    return {defaultProvider:this.#default,providers:[openai,deepseek,...(this.options.workbuddy?[await this.options.workbuddy.status()]:[])]};
  }
  subscribe(listener:(snapshot:AiProvidersSnapshot)=>void){this.#listeners.add(listener);return()=>this.#listeners.delete(listener);}
  async #publish(){const snapshot=await this.status();for(const listener of this.#listeners)listener(snapshot);return snapshot;}
  // 先持久化候选值，成功后再切换内存，保存失败时当前进程继续使用旧设置。
  async #save(next = { defaultProvider: this.#default, preference: this.#preference }) {
    const temp = `${this.statePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, JSON.stringify(next), { mode: 0o600 });
      await fs.rename(temp, this.statePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code === 'ENOSPC'
        ? 'PROVIDER_SETTINGS_DISK_FULL' : 'PROVIDER_SETTINGS_WRITE_FAILED';
      throw new AiProviderError(aiProviderActionErrors[code], 500, code);
    }
    this.#default = next.defaultProvider;
    this.#preference = next.preference;
  }
  #change(action:()=>Promise<void>,idle=false){const next=this.#mutation.then(async()=>{await this.#load();this.#updating=idle;try{if(idle&&this.options.busy())throw new AiProviderError('请先结束正在执行或排队的任务。',409,'PROVIDER_BUSY');await action();return await this.#publish();}catch(error){await this.#publish();throw error;}finally{this.#updating=false;}});this.#mutation=next.catch(()=>undefined);return next;}
  setDefault(provider:AiProviderId){return this.#change(async()=>{await this.#save({defaultProvider:provider,preference:this.#preference});});}
  setPreference(provider:AiProviderId,value:{model:string;effort:string}){return this.#change(async()=>{if(provider==='workbuddy'){if(!this.options.workbuddy)throw new AiProviderError('WorkBuddy 不可用。',503);await this.options.workbuddy.preference(value);}else if(provider==='openai'){if(!this.options.account)throw new AiProviderError('账户不可用。',503);await this.options.account.setPreference(value);}else{await this.#save({defaultProvider:this.#default,preference:this.#validate(value)});}});}
  workbuddyAction(action:'login'|'cancel'|'disconnect'|'test'|'models',value?:unknown){
    const service=this.options.workbuddy;if(!service)throw new AiProviderError('WorkBuddy 不可用。',503);
    if(action==='login'){let result:Awaited<ReturnType<WorkBuddyService['login']>>;return this.#change(async()=>{result=await service.login(value);},true).then(()=>result!);}
    return this.#change(async()=>{if(action==='cancel')await service.cancel();else if(action==='disconnect')await service.disconnect();else if(action==='models')await service.refreshModels();else await service.test();},action!=='cancel');
  }
  saveKey(key:unknown,remember=true){return this.#change(async()=>{if(!this.options.vault)throw new AiProviderError('请在桌面版保存密钥。',503);if(typeof key!=='string'||!key.trim()||key.length>8192||/[\x00-\x20\x7f]/.test(key.trim()))throw new AiProviderError('密钥格式无效。');await this.options.vault.write(key.trim(),remember);this.#storageFailure=undefined;this.#verified=false;this.#error='';await this.options.client.restart();},true);}
  disconnect(){return this.#change(async()=>{if(!this.options.vault)throw new AiProviderError('安全存储不可用。',503);await this.options.vault.write(null);this.#storageFailure=undefined;this.#verified=false;this.#error='';await this.options.client.restart();},true);}
  test(){return this.#change(async()=>{
    let key:string|null|undefined;
    try{key=await this.options.vault?.read();this.#storageFailure=undefined;}
    catch(error){this.#verified=false;this.#storageFailure=storageError(error);throw this.#storageFailure;}
    if(!key)throw new AiProviderError('请先保存 DeepSeek 密钥。');
    const fail = (code: keyof typeof aiProviderActionErrors): never => {
      this.#verified = false;
      this.#error = aiProviderActionErrors[code];
      throw new AiProviderError(this.#error, 502, code);
    };
    const response = await (this.options.fetch ?? fetch)('https://api.deepseek.com/models', {
      headers: { Authorization: `Bearer ${key}` },
      redirect: 'error', signal: AbortSignal.timeout(15000)
    }).catch(() => fail('DEEPSEEK_NETWORK_ERROR'));
    if (response.status === 401 || response.status === 403) fail('DEEPSEEK_KEY_REJECTED');
    if (response.status === 402) fail('DEEPSEEK_BALANCE_REQUIRED');
    if (response.status === 429) fail('DEEPSEEK_RATE_LIMITED');
    if (!response.ok) fail('DEEPSEEK_SERVICE_ERROR');

    const value = await response.json().catch(() => fail('DEEPSEEK_SERVICE_ERROR')) as { data?: Array<{ id?: string } | null> } | null;
    if (!Array.isArray(value?.data) || !value.data.some(entry => models.some(model => model.model === entry?.id))) {
      fail('DEEPSEEK_MODEL_UNAVAILABLE');
    }
    this.#verified = true;
    this.#error = '';
  });}
}
