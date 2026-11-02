import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,mkdtemp,readFile,stat} from 'node:fs/promises';
import path from 'node:path';
import {pythonExecutable,type NativeOptions} from './social-research/native.js';

export interface MobilePublicationObservation {
 source:'native-xhs';requestedPostId:string;status:'visible'|'blocked'|'failed';observedAt:string;
 activity?:string;visibleTexts:string[];screens:{xmlFile:string;pngFile:string}[];reason?:string;directory:string;
}
export type MobilePublicationReader=(postId:string)=>Promise<MobilePublicationObservation>;
/** 只调用现有隔离安卓运行环境；设备未就绪时明确报告，不回退浏览器。 */
export async function observeMobilePublication(postId:string,options:NativeOptions&{outputDir:string}):Promise<MobilePublicationObservation>{
 if(!/^[a-f0-9]{24}$/.test(postId))throw new Error('作品编号无效');
 await mkdir(options.outputDir,{recursive:true,mode:0o700});
 const directory=await mkdtemp(path.join(options.outputDir,'note-'));
 const blocked=(reason:string):MobilePublicationObservation=>({source:'native-xhs',requestedPostId:postId,status:'blocked',observedAt:new Date().toISOString(),visibleTexts:[],screens:[],directory,reason});
 let python:string;
 try{python=await pythonExecutable(options.runtimeRoot);}catch{return blocked('虚拟手机运行环境不可用，请在内容雷达中检查已登记环境；未改用浏览器');}
 try{
  // VIEW is capped at 40s, content readiness at 30s; leave bounded room for device/status/evidence I/O.
  await promisify(execFile)(python,[path.join(options.adapterRoot,'open_note.py'),'--runtime',options.runtimeRoot,'--post-id',postId,'--output',directory],{timeout:120_000,maxBuffer:1024*1024,signal:options.signal});
 }catch(error){if((error as {code?:unknown}).code!==2)return blocked('虚拟手机读取未完成，请检查设备状态或本机证据；未改用浏览器');}
 const raw=JSON.parse(await readFile(path.join(directory,'report.json'),'utf8')) as MobilePublicationObservation;
 if(raw.source!=='native-xhs'||raw.requestedPostId!==postId||!['visible','blocked','failed'].includes(raw.status)||!Number.isFinite(Date.parse(raw.observedAt))||!Array.isArray(raw.visibleTexts)||raw.visibleTexts.length>1000||raw.visibleTexts.some(t=>typeof t!=='string'||t.length>10000)||!Array.isArray(raw.screens)||raw.screens.length>3||raw.screens.some(s=>!s||!/^[-A-Za-z0-9]+\.xml$/.test(s.xmlFile)||!/^[-A-Za-z0-9]+\.png$/.test(s.pngFile)))throw new Error('虚拟手机观察结果结构或归属无效');
 if(raw.status==='visible'&&(!raw.screens.length||!raw.visibleTexts.length||typeof raw.activity!=='string'||!/(?:NoteDetailActivity|DetailFeedActivity)$/.test(raw.activity)))throw new Error('虚拟手机尚未取得可见详情证据');
 for(const screen of raw.screens){
  const xml=path.join(directory,screen.xmlFile),png=path.join(directory,screen.pngFile);
  const [a,b]=await Promise.all([stat(xml),stat(png)]);
  if(!a.isFile()||a.size<1||a.size>2*1024*1024||!b.isFile()||b.size<8||b.size>16*1024*1024||!(await readFile(png)).subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))throw new Error('虚拟手机界面证据文件不完整');
 }
 return {source:'native-xhs',requestedPostId:postId,status:raw.status,observedAt:raw.observedAt,activity:typeof raw.activity==='string'?raw.activity:undefined,visibleTexts:raw.visibleTexts,screens:raw.screens,reason:typeof raw.reason==='string'?raw.reason:undefined,directory};
}
