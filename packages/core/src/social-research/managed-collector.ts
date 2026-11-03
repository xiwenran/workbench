import type {RuntimeComponentHost} from '../runtime-component-host.js';
import {OpenSourceResearchCollector,ResearchRuntimeError,type ResearchCollector} from './open-source.js';
import {resolveResearchRuntimeBundle} from './runtime-bundle.js';

/** 按实际准备状态加载，组件下载后不需重启服务。 */
export function managedResearchCollector(resourceRoot:string,components?:RuntimeComponentHost):ResearchCollector {
  async function load(){return new OpenSourceResearchCollector(await resolveResearchRuntimeBundle(resourceRoot))}
  async function prepare(signal?:AbortSignal){
    if(!components)return;
    const pending=components.ensure('social-research');
    if(!signal){await pending;return}
    let abort!:()=>void;
    try{await Promise.race([pending,new Promise<never>((_resolve,reject)=>{abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort()})])}
    finally{signal.removeEventListener('abort',abort)}
  }
  return {
    async environment(platform){
      try{
        if(components){
          const component=(await components.status()).components.find(item=>item.id==='social-research');
          if(!component?.supported||component.state!=='ready')return {platform,available:false,state:component?.state??'unsupported',busy:['downloading','verifying','configuring'].includes(component?.state??''),mode:'isolated-visitor',message:component?.supported?component.message:'当前组件目录未提供内容雷达采集'};
        }
        return await (await load()).environment(platform);
      }catch(error){return {platform,available:false,state:'unavailable',busy:false,mode:'isolated-visitor',message:error instanceof Error?error.message:'独立采集组件校验失败'}}
    },
    async collect(platform,operation,input,maxPages,signal){
      signal?.throwIfAborted();
      try{
        await prepare(signal);
        signal?.throwIfAborted();
        const collector=await load();return await collector.collect(platform,operation,input,maxPages,signal);
      }catch(error){
        if(signal?.aborted||error instanceof ResearchRuntimeError)throw error;
        throw new ResearchRuntimeError('runtime_unavailable',error instanceof Error?error.message:'独立采集组件尚未就绪');
      }
    }
  };
}
