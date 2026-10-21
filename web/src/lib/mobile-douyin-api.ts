export interface PhoneMusic { id:string;name:string;artist?:string;version?:string;seconds?:number }
export interface PhoneNote {
  id:string;name:string;images:Array<{path:string}>;status:string;phase?:string;error?:string;runId?:string;
  previewUrl:string;cleanup?:{state:string};actualMusic?:{name:string;artist?:string;seconds?:number};
  timing?:{total_seconds:number;execution_seconds:number};
}
export interface PhoneWorkspace { music:PhoneMusic[];selectedMusicId:string;notes:PhoneNote[];binding:{name:string;path:string} }
async function request<T>(method:string,action:string,body?:unknown,signal?:AbortSignal):Promise<T>{
  const response=await fetch(`/api/mobile-douyin/${action}`,{method,credentials:'same-origin',cache:'no-store',signal,
    headers:{'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const value=await response.json().catch(()=>null);
  if(!response.ok)throw new Error(typeof value?.error==='string'?value.error:'手机抖音请求失败，请重试。');
  if(!value||typeof value!=='object')throw new Error('手机抖音返回的数据无法读取。');
  return value as T;
}
export const mobileDouyinApi={
  workspace:(projectId:string,signal?:AbortSignal)=>request<PhoneWorkspace>('GET',`workspace?projectId=${encodeURIComponent(projectId)}`,undefined,signal),
  music:(input:{selectedMusicId?:string;add?:{name:string;artist?:string;version?:string}})=>request<Pick<PhoneWorkspace,'music'|'selectedMusicId'>>('PATCH','music',input),
  add:(projectId:string,input:{sourceDirectory?:string;imagePaths?:string[];name?:string})=>request<PhoneNote>('POST','notes',{projectId,...input})
};
