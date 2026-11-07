import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
const hashFile=p=>createHash('sha256').update(fs.readFileSync(p)).digest('hex');
import {validatePlan} from './manifest.mjs';
import {audioPeaks} from './audio-peaks.mjs';

// Author the HTML with readyPromise and renderScene(sceneId, localSeconds).
// JSON remains the only source of shot timing and outgoing transition handles.
export function webShots(plan, fps=30) {
  return plan.scenes.flatMap((s,i)=>s.layout==='media'&&s.fullBleed ? [{
    id:s.id, asset:s.asset, fingerprint:s.fingerprint, needed:s.end-s.start+(plan.scenes[i+1]?.transition.duration||0)/2,
    frames:Math.ceil((s.end-s.start+(plan.scenes[i+1]?.transition.duration||0)/2)*fps)+2
  }] : []);
}

export async function renderWeb(planFile, htmlFile, output, stillsOnly=false, {reuseDirectory}={}) {
  const planPath=fs.realpathSync(planFile), base=path.dirname(planPath), html=fs.realpathSync(htmlFile), root=path.dirname(html);
  const plan=validatePlan(JSON.parse(fs.readFileSync(planPath,'utf8'))), shots=webShots(plan), out=path.resolve(output);
  const audio=fs.realpathSync(path.resolve(base,plan.audio.path));
  if(/(?:^|\/)(?:\.git|\.ssh|\.env[^/]*|[^/]*(?:credentials|secrets)[^/]*)(?:\/|$)|\.(?:key|pem)$/i.test(audio))throw Error('受保护文件不能用作配音');
  const envelope=await audioPeaks(audio,{start:plan.audio.start,duration:plan.duration});
  if(!envelope.length)throw Error('配音片段没有有效音量数据');
  if(envelope.length*.02<plan.duration-.025)throw Error('配音长度不足，无法覆盖网页分镜');
  if(!shots.length)throw Error('没有 media/fullBleed 网页镜头');
  if(fs.existsSync(out))throw Error('输出目录已存在，请使用新目录');
  const recipe={html:hashFile(html),engine:hashFile(new URL(import.meta.url)),scripts:Object.fromEntries(['scene-library.js','player.js'].filter(n=>fs.existsSync(path.join(root,n))).map(n=>[n,hashFile(path.join(root,n))]))};
  const previous=reuseDirectory?JSON.parse(fs.readFileSync(path.join(fs.realpathSync(reuseDirectory),'web-receipt.json'),'utf8')):null;
  const names=new Set();
  for(const s of shots){
    if(!/^[A-Za-z0-9_-]+$/.test(s.id)||plan.assets[s.asset]?.kind!=='video')throw Error('网页镜头需要简单 id 和 video 素材声明');
    const destination=path.resolve(base,plan.assets[s.asset].path), name=`clip-${s.id}.mp4`;
    if(!stillsOnly&&destination!==path.join(out,name))throw Error(`镜头 ${s.id} 的素材路径应指向输出目录内的 ${name}`);
    if(names.has(name))throw Error('网页镜头文件名重复');names.add(name);
  }
  const candidates=[process.env.MATERIAL_VIDEO_CHROME,'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/google-chrome','/usr/bin/chromium'].filter(Boolean);
  const executable=candidates.find(p=>fs.existsSync(p));if(!executable)throw Error('找不到 Chrome；通过 MATERIAL_VIDEO_CHROME 指定，不会自动安装');
  fs.mkdirSync(out,{recursive:true});
  const mime={'.html':'text/html;charset=utf-8','.js':'text/javascript','.css':'text/css','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml'};
  const server=http.createServer((req,res)=>{
    const file=path.resolve(root,'.'+decodeURIComponent(new URL(req.url,'http://localhost').pathname));
    if(!file.startsWith(root+path.sep)||/(?:^|\/)(?:\.git|\.ssh|\.env[^/]*)(?:\/|$)/i.test(file)||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.writeHead(404).end();return}
    res.setHeader('Content-Type',mime[path.extname(file)]||'application/octet-stream');
    res.setHeader('Content-Security-Policy',"default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none'; object-src 'none'; form-action 'none'");
    fs.createReadStream(file).pipe(res);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'material-web-'));
  const chrome=spawn(executable,['--headless=new','--no-first-run','--disable-background-networking','--user-data-dir='+profile,'--remote-debugging-port=0','about:blank'],{stdio:['ignore','ignore','pipe']});
  let logs='',ws,encoder;chrome.stderr.on('data',b=>logs+=b);chrome.on('error',e=>logs+=e.message);
  try{
    for(let i=0;i<150&&!fs.existsSync(profile+'/DevToolsActivePort');i++)await new Promise(r=>setTimeout(r,100));
    if(!fs.existsSync(profile+'/DevToolsActivePort'))throw Error('Chrome 未就绪：'+logs.slice(-500));
    const port=fs.readFileSync(profile+'/DevToolsActivePort','utf8').split('\n')[0];
    const tabs=await(await fetch('http://127.0.0.1:'+port+'/json')).json();
    ws=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);await once(ws,'open');
    let seq=0;const pending=new Map();
    ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(Error(JSON.stringify(m.error))):p.resolve(m.result)}};
    const call=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}))});
    const evaluate=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result.value};
    await call('Page.enable');await call('Network.enable');await call('Network.setBlockedURLs',{urls:['https://*']});
    await call('Emulation.setDeviceMetricsOverride',{width:1920,height:1080,deviceScaleFactor:1,mobile:false});
    await call('Page.navigate',{url:`http://127.0.0.1:${server.address().port}/${encodeURIComponent(path.basename(html))}`});
    let ready=false;for(let i=0;i<150;i++){if(await evaluate('Boolean(window.readyPromise)')){ready=true;break}await new Promise(r=>setTimeout(r,100))}
    if(!ready)throw Error('网页需要提供 readyPromise');await evaluate('readyPromise');
    await evaluate(`window.PEAKS=${JSON.stringify(envelope)};window.MATERIAL_SCENES=${JSON.stringify(Object.fromEntries(plan.scenes.map(s=>[s.id,{start:s.start,end:s.end}])))};window.MATERIAL_INPUT=${JSON.stringify(plan.webInput||'')};true`);
    if(!await evaluate('typeof window.renderScene === "function"'))throw Error('网页需要提供 renderScene(sceneId, localSeconds)');
    const frame=async(s,t,format='jpeg')=>{
      await evaluate(`(async()=>{await renderScene(${JSON.stringify(s.id)},${t});await new Promise(r=>requestAnimationFrame(()=>r(true)));return true})()`);
      const r=await call('Page.captureScreenshot',{format,...(format==='jpeg'?{quality:95}:{}),captureBeyondViewport:false});return Buffer.from(r.data,'base64');
    };
    const results=[];
    for(const s of shots){
      fs.writeFileSync(path.join(out,`clip-${s.id}.png`),await frame(s,Math.min(1.4,s.needed/2),'png'));
      if(stillsOnly){results.push({...s,exported:false});continue}
      const dest=path.join(out,`clip-${s.id}.mp4`);
      const prior=JSON.stringify(previous?.recipe)===JSON.stringify(recipe)&&previous?.shots?.find(p=>p.id===s.id&&p.exported&&p.frames===s.frames&&p.fingerprint&&p.fingerprint===s.fingerprint);
      if(prior){
        const old=path.join(fs.realpathSync(reuseDirectory),`clip-${s.id}.mp4`);
        if(prior.sha256&&fs.existsSync(old)&&hashFile(old)===prior.sha256){fs.copyFileSync(old,dest);results.push({...s,exported:true,reused:true,path:dest,sha256:prior.sha256});console.log(`网页镜头 ${s.id} 已核验并复用`);continue;}
      }
      encoder=spawn('ffmpeg',['-v','error','-f','image2pipe','-framerate','30','-vcodec','mjpeg','-i','pipe:0','-an','-frames:v',String(s.frames),'-c:v','libx264','-preset','fast','-crf','18','-pix_fmt','yuv420p','-movflags','+faststart',dest],{stdio:['pipe','ignore','pipe']});
      let errors='';encoder.stderr.on('data',b=>errors+=b);encoder.stdin.on('error',()=>{});const done=once(encoder,'close');
      for(let f=0;f<s.frames;f++){const b=await frame(s,f/30);if(!encoder.stdin.write(b))await once(encoder.stdin,'drain')}
      encoder.stdin.end();const[code]=await done;if(code)throw Error('网页片段编码失败：'+errors);encoder=null;
      results.push({...s,exported:true,reused:false,path:dest,sha256:hashFile(dest)});console.log(`网页镜头 ${s.id} 已导出，${s.frames} 帧`);
    }
    const receipt={recipe,status:stillsOnly?'stills_only':'rendered',viewport:[1920,1080],fps:30,shots:results,browserProfile:profile,network:'disabled',html,plan:planPath};
    fs.writeFileSync(path.join(out,'web-receipt.json'),JSON.stringify(receipt,null,2));return receipt;
  }finally{if(ws)ws.close();chrome.kill('SIGTERM');server.closeAllConnections();server.close();if(encoder)encoder.kill('SIGTERM')}
}
