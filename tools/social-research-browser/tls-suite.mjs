// Actual certificate rejection through the existing research proxy; no TLS bypass.
import {mkdtemp,writeFile,realpath,readFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isolationPolicy,createExclusiveRun} from './isolation.mjs';

const source=fileURLToPath(import.meta.url);
const targets=['https://example.com/','https://self-signed.badssl.com/','https://expired.badssl.com/'];
if(process.argv[2]==='--child'){
 const {chromium}=await import('playwright');
 const result={browser:[],upstreams:{}};
 let browser;
 try{
  browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,proxy:{server:'http://127.0.0.1:17897'},args:['--disable-quic','--disable-background-networking'],timeout:25000});
  const cdp=await browser.newBrowserCDPSession();
  result.chromePids=(await cdp.send('SystemInfo.getProcessInfo')).processInfo.map(p=>p.id);
  const page=await browser.newPage();
  for(const url of targets){
   try{const r=await page.goto(url,{timeout:12000,waitUntil:'domcontentloaded'});result.browser.push({url,status:r.status(),certificateRejected:false})}
   catch(e){result.browser.push({url,certificateRejected:/ERR_CERT_/.test(e.message),error:String(e.message).split('\n')[0].slice(0,140)})}
  }
  result.chromePids=[...new Set([...result.chromePids,...(await cdp.send('SystemInfo.getProcessInfo')).processInfo.map(p=>p.id)])];
 }finally{await browser?.close()}
 const python=String.raw`import asyncio,json,sys
from curl_cffi.requests import AsyncSession
async def main():
 rows=[]
 async with AsyncSession(proxy='http://127.0.0.1:17897',verify=True,timeout=12) as client:
  for url in json.loads(sys.argv[1]):
   try:
    response=await client.get(url)
    rows.append({'url':url,'status':response.status_code,'certificateRejected':False})
   except Exception as error:
    rows.append({'url':url,'certificateRejected':int(getattr(error,'code',0))==60,'curlCode':int(getattr(error,'code',0)),'errorClass':type(error).__name__})
 print(json.dumps(rows))
asyncio.run(main())`;
 for(const name of ['DouK-Downloader','XHS-Downloader']){
  const executable=path.join(process.env.UPSTREAM_BASE,name,'.venv/bin/python');
  const p=spawn(executable,['-c',python,JSON.stringify(targets)],{cwd:process.env.HOME,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'},stdio:['ignore','pipe','pipe']});
  let out='',stderrBytes=0;p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>stderrBytes+=b.length);
  const code=await new Promise((resolve,reject)=>{p.once('error',reject);p.once('exit',resolve)});
  result.upstreams[name]={exitCode:code,stderrBytes,checks:code===0?JSON.parse(out):[]};
 }
 await writeFile(path.join(process.env.HOME,'tls-result.json'),JSON.stringify(result,null,2));
}else{
 const base=await mkdtemp(path.resolve('.tmp/tls-acceptance-')),root=path.join(base,'run');await createExclusiveRun(root);
 const upstreamBase=path.resolve('.tmp/research-browser-isolation-20261103/upstream');
 const node=await realpath(process.execPath);
 await writeFile(path.join(root,'sandbox.sb'),isolationPolicy({root,readPaths:[path.dirname(node),path.dirname(source),upstreamBase,path.resolve('node_modules')]}));
 const p=spawn('/usr/bin/sandbox-exec',['-f',path.join(root,'sandbox.sb'),node,source,'--child'],{env:{PATH:'/usr/bin:/bin',HOME:root,TMPDIR:root,MAC_CHROMIUM_TMPDIR:root,UPSTREAM_BASE:upstreamBase},stdio:['ignore','ignore','pipe']});
 let stderrBytes=0;p.stderr.on('data',b=>stderrBytes+=b.length);
 const code=await new Promise((resolve,reject)=>{p.once('error',reject);p.once('exit',resolve)});
 if(code!==0)throw Error(`TLS worker failed: exit ${code}, stderr bytes ${stderrBytes}`);
 const result=JSON.parse(await readFile(path.join(root,'tls-result.json'),'utf8'));
 const alive=[];for(const pid of result.chromePids??[])try{process.kill(pid,0);alive.push(pid)}catch(e){if(e.code!=='ESRCH')alive.push(pid)}
 const passed=rows=>rows.length===3&&rows[0].status===200&&rows.slice(1).every(r=>r.certificateRejected===true);
 result.tests={browserCertificates:passed(result.browser),doukCertificates:passed(result.upstreams['DouK-Downloader'].checks),xhsCertificates:passed(result.upstreams['XHS-Downloader'].checks),browserProcessesExited:(result.chromePids?.length??0)>0&&alive.length===0};
 result.alive=alive;result.stderrBytes=stderrBytes;
 await writeFile(path.join(base,'tls-result.json'),JSON.stringify(result,null,2));
 console.log(JSON.stringify({directory:base,...result}));
 process.exitCode=Object.values(result.tests).every(v=>v===true)?0:1;
}
