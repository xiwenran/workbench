import { AsyncLocalStorage } from 'node:async_hooks';
import { CodexConversationClient } from './codex-conversation-client.js';
import type { AiProviderId } from './ai-provider-types.js';
import type { ConversationEvent, CodexThread } from './conversation-types.js';
/** Two native connections, one owner of links/queues; async context preserves each RPC's nonce. */
export class ProviderConversationClient extends CodexConversationClient {
  #context=new AsyncLocalStorage<AiProviderId>();
  #threads=new Map<string,AiProviderId>();
  #detach:Array<()=>void>=[];
  constructor(readonly openai:CodexConversationClient,readonly deepseek:CodexConversationClient,readonly workbuddy?:CodexConversationClient,readonly workbuddyOwnership?:{identity:()=>Promise<string>;assertThread:(id:string)=>Promise<void>;recordThread:(id:string,identity:string)=>Promise<void>}){
    super(openai.runtime);
    for(const [provider,client] of [['openai',openai],['deepseek',deepseek],['workbuddy',workbuddy]] as const){
      if(!client)continue;
      const event=(value:ConversationEvent)=>this.run(provider,()=>{
        const thread=value.params.thread as CodexThread|undefined;
        if(thread?.id&&thread.modelProvider===provider)this.#threads.set(thread.id,provider);
        this.emit('event',value);
      });
      const disconnect=(error:Error)=>this.run(provider,()=>this.emit('disconnect',error,provider));
      client.on('event',event);client.on('disconnect',disconnect);
      this.#detach.push(()=>{client.off('event',event);client.off('disconnect',disconnect);});
    }
  }
  get provider():AiProviderId{return this.#context.getStore()??'openai';}
  get current(){if(this.provider==='workbuddy'){if(!this.workbuddy)throw new Error('WorkBuddy 引擎不可用。');return this.workbuddy;}return this.provider==='deepseek'?this.deepseek:this.openai;}
  override get connectionNonce(){return this.current.connectionNonce;}
  override get nativeProcessId(){return this.current.nativeProcessId;}
  run<T>(provider:AiProviderId,action:()=>T):T{return this.#context.run(provider,action);}
  async forThread<T>(id:string,action:()=>Promise<T>):Promise<T>{
    if(!id||id==='global')return this.run('openai',action);
    let provider=this.#threads.get(id);
    if(!provider){const {thread}=await this.openai.request<{thread:CodexThread}>('thread/read',{threadId:id,includeTurns:false});
      if(thread.id!==id||!['openai','deepseek','workbuddy'].includes(String(thread.modelProvider)))throw new Error('会话 AI 服务归属不可确认。');
      provider=thread.modelProvider as AiProviderId;this.#threads.set(id,provider);
    }
    return this.run(provider,action);
  }
  override connect(){return this.current.connect();}
  override async request<T>(method:string,params:object|null={},timeoutMs?:number):Promise<T>{
    const threadId=(params as {threadId?:unknown}|null)?.threadId;
    if(!this.#context.getStore()&&typeof threadId==='string')return this.forThread(threadId,()=>this.request<T>(method,params,timeoutMs));
    let identity:string|undefined;
    if(this.provider==='workbuddy'){
      if(!this.workbuddyOwnership)throw new Error('WorkBuddy 会话归属校验不可用。');
      if(typeof threadId==='string')await this.workbuddyOwnership.assertThread(threadId);
      identity=await this.workbuddyOwnership.identity();
    }
    const value=params as {modelProvider?:unknown}|null;
    if(value?.modelProvider&&value.modelProvider!==this.provider)throw new Error('原生请求与会话 AI 服务不一致。');
    if(method==='thread/start'||method==='thread/fork')params={...params,allowProviderModelFallback:false};
    const result=await this.current.request<T>(method,params,timeoutMs);
    const thread=(result as {thread?:CodexThread}|null)?.thread;
    if(['thread/start','thread/fork','thread/resume'].includes(method)){
      if(!thread?.id||thread.modelProvider!==this.provider)throw new Error('原生返回的 AI 服务归属不匹配，已拒绝继续。');
      if(identity)await this.workbuddyOwnership!.recordThread(thread.id,identity);
      this.#threads.set(thread.id,this.provider);
    }
    if(method==='config/mcpServer/reload'){
      for(const other of [this.openai,this.deepseek,this.workbuddy])if(other&&other!==this.current&&other.connectionNonce)await other.request(method,params,timeoutMs);
    }
    return result;
  }
  override respond(threadId:string,id:string,result:object,nonce?:string){this.current.respond(threadId,id,result,nonce);}
  override respondApproval(threadId:string,id:string,result:object,nonce?:string){this.current.respondApproval(threadId,id,result,nonce);}
  override async dispose(){for(const stop of this.#detach)stop();await Promise.all([this.openai.dispose(),this.deepseek.dispose(),this.workbuddy?.dispose()]);}
}
