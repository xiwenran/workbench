import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export function sdkProbePassed(result){
 return Boolean(result?.comments?.count>0&&result.comments.identityMatched===true&&result?.replies?.count>0&&result.replies.identityMatched===true&&result?.profile?.paginationPassed===true);
}

export async function runSdkContrast({platform,page,cookies,root,userAgent,visitorParams,trackVisitorValues,onProcess}){
 let target=page.url();
 if(platform==='xhs'&&!/^https:\/\/www\.xiaohongshu\.com\/(?:explore|discovery\/item)\/[a-f0-9]{24}/.test(target)){
  const response=await page.context().request.get(process.env.RESEARCH_SAMPLE_URL,{timeout:15000});
  const resolved=new URL(response.url());
  if(resolved.hostname!=='www.xiaohongshu.com'||!/^\/(?:explore|discovery\/item)\/[a-f0-9]{24}\/?$/.test(resolved.pathname))return {state:'share_target_not_resolved',httpStatus:response.status()};
  target=resolved.href;
  try{await page.goto(target,{waitUntil:'domcontentloaded',timeout:15000})}catch(error){if(error.name!=='TimeoutError')throw error}
 }
 const domain=platform==='xhs'?'xiaohongshu.com':'douyin.com';
 cookies=(await page.context().cookies()).filter(c=>c.domain.replace(/^\./,'')===domain||c.domain.endsWith('.'+domain));
 trackVisitorValues(cookies.map(c=>c.value));
 if(cookies.some(c=>['sessionid','sessionid_ss','sid_guard','web_session'].includes(c.name)))throw Error('Authenticated marker found before SDK call');
 const here=path.dirname(fileURLToPath(import.meta.url));
 const upstream=process.env[platform==='xhs'?'RESEARCH_XHS_SDK':'RESEARCH_DTK_SDK'];
 const executable=path.join(upstream,'.venv/bin/python');
 const fingerprint=await page.evaluate(()=>({platform:navigator.platform,screen:`${screen.width}x${screen.height}`,language:navigator.language,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,hardware_concurrency:navigator.hardwareConcurrency,device_memory:navigator.deviceMemory??null}));
 const child=spawn(executable,[path.join(here,platform==='xhs'?'xhs-sdk-probe.py':'dtk-probe.py'),upstream],{
  cwd:root,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'},stdio:['pipe','pipe','pipe']
 });
 let result,protocolError,stdinErrorCode,stderrBytes=0,signRequests=0;
 child.stdin.on('error',error=>{stdinErrorCode=error.code;protocolError='stdin_error';child.kill('SIGTERM')});
 child.stderr.on('data',b=>stderrBytes+=b.length);
 const lines=createInterface({input:child.stdout});
 let pending=Promise.resolve();
 lines.on('line',line=>{
  pending=pending.then(async()=>{
   const message=JSON.parse(line);
   if(message.type==='result'){result=message.data;return}
   if(message.type!=='sign'||platform!=='xhs'||++signRequests>8)throw Error('Invalid SDK protocol');
   const url=new URL(message.uri,'https://edith.xiaohongshu.com');
   if(url.origin!=='https://edith.xiaohongshu.com'||!['/api/sns/web/v1/user_posted','/api/sns/web/v2/comment/page','/api/sns/web/v2/comment/sub/page'].includes(url.pathname))throw Error('Unsupported SDK signature route');
   let signature;
   try{signature=await page.evaluate(([uri,data])=>typeof window._webmsxyw==='function'?window._webmsxyw(uri,data):null,[message.uri,message.data??null])}
   catch{signature=null}
   if(!child.stdin.destroyed)child.stdin.write(JSON.stringify({signature})+'\n');
  }).catch(error=>{protocolError=error.name;child.kill('SIGTERM')});
 });
 child.stdin.write(JSON.stringify({cookies,userAgent,visitorParams,fingerprint,url:target})+'\n');
 let timedOut=false,hardStop;
 const timer=setTimeout(()=>{timedOut=true;child.kill('SIGTERM');hardStop=setTimeout(()=>child.kill('SIGKILL'),3000)},65000);
 let exitCode;
 try{exitCode=await new Promise((resolve,reject)=>{child.once('exit',resolve);child.once('error',reject);onProcess(child)});await pending}
 finally{clearTimeout(timer);clearTimeout(hardStop);lines.close();onProcess(null)}
 return {exitCode,timedOut,stderrBytes,signRequests,protocolError,stdinErrorCode,probePassed:exitCode===0&&!timedOut&&!protocolError&&sdkProbePassed(result),result};
}
