import { useEffect, useRef, useState } from 'react';
import type { AiProvidersSnapshot } from '@core/ai-provider-types.js';
import { aiProviderApi, providerStateLabel } from '../lib/ai-provider-client.js';
import { workbenchApi } from '../lib/workbench-api.js';
import { WorkbenchSelect } from './WorkbenchSelect.js';
import { SettingsActions, SettingsCard, SettingsRow, SettingsStatus, SettingsSwitch, type SettingsTone } from './SettingsKit.js';
export function WorkBuddyPanel(){
 const [snapshot,setSnapshot]=useState<AiProvidersSnapshot|null>(null),[region,setRegion]=useState('domestic'),[model,setModel]=useState(''),[pending,setPending]=useState(false),[error,setError]=useState(''),[remember,setRemember]=useState(true);
 const active=useRef(false),lock=useRef(false);
 const status=snapshot?.providers.find(p=>p.id==='workbuddy');
 useEffect(()=>{active.current=true;const receive=(value:AiProvidersSnapshot)=>{if(active.current){setSnapshot(value);setError('');}};
  void aiProviderApi.status().then(receive).catch(()=>{if(active.current)setError('WorkBuddy 状态读取失败，请刷新重试。');});
  const stop=typeof EventSource==='undefined'?()=>{}:aiProviderApi.subscribe(receive,()=>{if(active.current)setError('WorkBuddy 状态连接中断，请刷新重试。');});
  return()=>{active.current=false;stop();};
 },[]);
 useEffect(()=>{if(status?.region)setRegion(status.region);},[status?.region]);
 useEffect(()=>{setModel(status?.preference?.model??'');},[status?.preference?.model]);
 async function act(action:()=>Promise<unknown>){if(lock.current)return;lock.current=true;setPending(true);setError('');try{await action();if(active.current)setSnapshot(await aiProviderApi.status());}catch(cause){if(active.current)setError(cause instanceof Error?cause.message:'WorkBuddy 操作失败，请重试。');}finally{lock.current=false;if(active.current)setPending(false);}}
 const waiting=status?.state==='logging-in',disabled=pending||!status||status.state==='unavailable';
 const tone:SettingsTone=status?.state==='ready'||status?.configured&&status.state!=='error'&&status.state!=='unavailable'?'ok':status?.state==='error'||status?.state==='unavailable'?'warn':'off';
 return <SettingsCard title="WorkBuddy" label="WorkBuddy 账号" description="在系统浏览器登录，使用原账号的模型额度。此连接采用非官方兼容方式，可能受服务调整影响。">
  <SettingsStatus tone={tone}>{providerStateLabel(status)}</SettingsStatus>
  {status?.configured&&<p className="sc__hint">当前已连接：{status.region==='international'?'国际版':'国内版'}</p>}
  <SettingsRow label="登录地区"><WorkbenchSelect label="WorkBuddy 账号地区" value={region} disabled={disabled||waiting} options={[{value:'domestic',label:'国内版'},{value:'international',label:'国际版'}]} onChange={setRegion}/></SettingsRow>
  <SettingsSwitch label="在这台电脑记住登录" hint="勾选后保存在当前系统账户的工作台私有目录；同一账户下的其他程序可能读取。不勾选则退出工作台后需重新登录。" checked={remember} disabled={pending||waiting} onChange={setRemember}/>
  <SettingsActions>
   {status?.state==='unavailable'&&<button className="ghost-button" disabled={pending} onClick={()=>void act(aiProviderApi.status)}>重试读取 WorkBuddy 登录</button>}
   <button className="primary-button" disabled={disabled||waiting} onClick={()=>void act(async()=>{const result=await aiProviderApi.workbuddyLogin(region,remember);try{await workbenchApi.openExternal(result.authUrl);}catch{await aiProviderApi.workbuddyCancel();throw new Error('浏览器未能打开，请重新登录。');}})}>{pending?'正在处理…':status?.configured?'重新登录 WorkBuddy':'登录 WorkBuddy'}</button>
   {waiting&&<button className="ghost-button" disabled={pending} onClick={()=>void act(async()=>{await aiProviderApi.workbuddyCancel();})}>取消登录</button>}
   <button className="ghost-button" disabled={disabled||waiting||!status?.configured} onClick={()=>void act(aiProviderApi.workbuddyModels)}>刷新模型列表</button>
   <button className="ghost-button" disabled={disabled||waiting||!status?.configured} onClick={()=>void act(aiProviderApi.workbuddyTest)}>测试模型连接</button>
   <button className="ghost-button sc__danger" disabled={disabled||waiting||!status?.configured} onClick={()=>void act(aiProviderApi.workbuddyDisconnect)}>断开 WorkBuddy</button>
  </SettingsActions>
  <p className="sc__hint">刷新列表不生成回复。列表展示账号返回的聊天模型与消耗倍率，可能与官方客户端的精选列表不同。测试连接会生成简短回复，可能消耗额度，是否可调用以实际请求为准。</p>
  <hr className="sc__divider" />
  <SettingsRow label="默认模型"><WorkbenchSelect label="WorkBuddy 默认模型" value={model} disabled={disabled||waiting||!status?.models.length} options={status?.models.map(m=>({value:m.model,label:m.displayName}))??[]} onChange={setModel}/></SettingsRow>
  <SettingsActions><button className="ghost-button" disabled={disabled||waiting||!model||!status?.configured} onClick={()=>void act(()=>aiProviderApi.preference('workbuddy',model,'none'))}>保存 WorkBuddy 模型选择</button></SettingsActions>
  <p className="sc__hint">生成图片和语音继续使用现有服务。</p>
  {error&&<p className="sc__alert" role="alert">{error}</p>}
 </SettingsCard>;
}
