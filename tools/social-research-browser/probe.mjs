// Local macOS isolation experiment; no personal profile or stored authentication.
import {mkdir,writeFile,readFile,realpath} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {randomBytes,createCipheriv,createDecipheriv,createHash} from 'node:crypto';
import path from 'node:path';
import net from 'node:net';
import {fileURLToPath} from 'node:url';
const source=fileURLToPath(import.meta.url);
const root=path.resolve(process.argv[3]??'.tmp/research-browser-isolation-20261103');
const quote=s=>JSON.stringify(s);
const connect=(port,host='127.0.0.1')=>new Promise(resolve=>{const s=net.connect({host,port});s.setTimeout(2000);s.once('connect',()=>{s.destroy();resolve(true)});s.once('error',()=>resolve(false));s.once('timeout',()=>{s.destroy();resolve(false)})});
if(process.argv[2]!=='--child'){
 if(process.platform!=='darwin')throw Error('This experiment requires macOS sandbox-exec');
 const urlArgument=process.argv.indexOf('--url');
 if(process.argv.includes('--xhs')&&urlArgument<0)throw Error('XHS validation requires --url with a current original share link');
 const sample=new URL(urlArgument>=0?process.argv[urlArgument+1]:'https://www.xiaohongshu.com/');
 if(sample.protocol!=='https:'||sample.username||sample.password||sample.port||!['xhslink.com','xhslink.cn','www.xiaohongshu.com'].includes(sample.hostname))throw Error('Only public HTTPS XHS sample links are accepted');
 await mkdir(root,{recursive:true,mode:0o700});
 const {build}=await import('esbuild');
 await build({entryPoints:[path.resolve('packages/core/src/social-research/downloads.ts')],bundle:true,platform:'node',format:'esm',outfile:path.join(root,'download-core.mjs'),logLevel:'silent'});
 const node=await realpath(process.execPath);
 const policy=`(version 1)
(allow default)
(deny network-outbound)
(allow network-outbound (remote ip "localhost:17897"))
(deny mach-lookup (global-name "com.apple.mDNSResponder"))
(deny mach-lookup (global-name "com.apple.pasteboard.1"))
(deny mach-lookup (global-name "com.apple.securityd"))
(deny file-read-data (subpath "/Volumes"))
(deny file-read-data (require-all (subpath "/private/var/folders") (require-not (subpath ${quote(root)}))))
(deny file-read-data (require-all (subpath "/private/tmp") (require-not (subpath ${quote(root)}))))
(deny file-read-data (require-all (subpath "/Users")
 (require-not (subpath ${quote(root)}))
 (require-not (subpath ${quote(path.dirname(node))}))
 (require-not (subpath ${quote(path.dirname(source))}))
 (require-not (subpath ${quote(path.resolve('.tmp/research-browser-isolation-20261103/upstream/DouK-Downloader'))}))
 (require-not (subpath ${quote(path.resolve('.tmp/research-browser-isolation-20261103/upstream/XHS-Downloader'))}))
 (require-not (subpath ${quote(path.resolve('node_modules'))}))))
(deny file-write* (require-all
 (require-not (subpath ${quote(root)}))
 (require-not (literal "/dev/null"))))
`;
 await writeFile(path.join(root,'sandbox.sb'),policy,{mode:0o600});
 await writeFile(path.join(root,'denied-read-canary.txt'),'synthetic canary',{mode:0o600});
 // The canary is outside the child's allowed read directory.
 const canary=path.resolve('.tmp/research-browser-read-canary-20261103.txt');
 await writeFile(canary,'synthetic isolation test',{mode:0o600});
 const server=net.createServer(s=>s.end());await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const port=server.address().port;
 const env={PATH:'/usr/bin:/bin',HOME:root,TMPDIR:root,MAC_CHROMIUM_TMPDIR:root,DOUK_VOLUME:path.join(root,'Volume'),LANG:'en_US.UTF-8',RESEARCH_CANARY:canary,RESEARCH_DENIED_PORT:String(port),RESEARCH_UPSTREAM:process.argv.includes('--upstream')?'1':'0',RESEARCH_UPSTREAM_PATH:path.resolve('.tmp/research-browser-isolation-20261103/upstream/DouK-Downloader')};
 env.RESEARCH_PLATFORM=process.argv.includes('--xhs')?'xhs':'douyin';
 env.RESEARCH_SKIP_MEDIA=process.argv.includes('--metadata-only')?'1':'0';
 env.XHS_VOLUME=path.join(root,'Volume');
 env.RESEARCH_XHS_PATH=path.resolve('.tmp/research-browser-isolation-20261103/upstream/XHS-Downloader');
 env.RESEARCH_SAMPLE_URL=sample.href;
 const child=spawn('/usr/bin/sandbox-exec',['-f',path.join(root,'sandbox.sb'),node,source,'--child',root],{env,stdio:['ignore','pipe','pipe']});
 let output='',errors='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>errors+=b);
 const timer=setTimeout(()=>child.kill('SIGTERM'),120000);
 const code=await new Promise(r=>child.once('exit',r));clearTimeout(timer);server.close();
 await writeFile(path.join(root,'process.json'),JSON.stringify({exitCode:code,policySha256:createHash('sha256').update(policy).digest('hex'),stderrBytes:Buffer.byteLength(errors)},null,2));
 // Browser diagnostics may contain request details: keep only the error class.
 console.log(output.trim()||JSON.stringify({exitCode:code,error:'Probe exited before sanitized receipt',stderrClass:errors.split('\n').find(s=>/Error:|Operation not permitted|sandbox_init/.test(s))?.slice(0,180)}));
 process.exitCode=code??1;
}else{
 const receipt={directLoopbackBlocked:!await connect(Number(process.env.RESEARCH_DENIED_PORT)),directInternetBlocked:!await connect(443,'1.1.1.1'),proxyReachable:await connect(17897)};
 try{await readFile(process.env.RESEARCH_CANARY);receipt.otherHomeReadBlocked=false}catch(e){receipt.otherHomeReadBlocked=e.code==='EPERM'||e.code==='EACCES'}
 try{await writeFile(process.env.RESEARCH_CANARY,'changed');receipt.outsideWriteBlocked=false}catch(e){receipt.outsideWriteBlocked=e.code==='EPERM'||e.code==='EACCES'}
 if(!receipt.directLoopbackBlocked||!receipt.directInternetBlocked||!receipt.proxyReachable||!receipt.otherHomeReadBlocked||!receipt.outsideWriteBlocked)throw Error('OS isolation probe failed');
 const {chromium}=await import('playwright');
 let browser;
 try{
  browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,proxy:{server:'http://127.0.0.1:17897'},args:['--disable-quic','--force-webrtc-ip-handling-policy=disable_non_proxied_udp','--disable-background-networking','--disable-crash-reporter'],timeout:25000});
  const context=await browser.newContext({serviceWorkers:'block',acceptDownloads:false});
  const page=await context.newPage();
  const naturalRequests=[];
  let visitorParams={};
  page.on('request',r=>{const u=new URL(r.url());if(u.hostname==='www.douyin.com'&&u.pathname==='/aweme/v1/web/aweme/post/'&&u.searchParams.get('sec_user_id')==='MS4wLjABAAAARBuOiv-dLNOCpwJ4P-GbqLHIoEzd5vx-hqWBhUiUoyg'&&u.searchParams.get('uifid'))visitorParams.uifid=u.searchParams.get('uifid')});
  page.on('response',async r=>{
   const u=new URL(r.url());
   if(u.hostname!=='www.douyin.com'||u.pathname!=='/aweme/v1/web/aweme/post/')return;
   if(u.searchParams.get('sec_user_id')!=='MS4wLjABAAAARBuOiv-dLNOCpwJ4P-GbqLHIoEzd5vx-hqWBhUiUoyg')return;
   if(u.searchParams.get('uifid'))visitorParams.uifid=u.searchParams.get('uifid');
   const row={httpStatus:r.status(),uifidParameterPresent:!!u.searchParams.get('uifid')};naturalRequests.push(row);
   try{const data=await r.json();row.count=Array.isArray(data.aweme_list)?data.aweme_list.length:null;row.hasMore=data.has_more;row.ids=data.aweme_list?.map(v=>v.aweme_id)}catch{row.json=false}
  });
  let ip;
  receipt.egressProbeFailures=[];
  for(const target of ['https://api.ipify.org?format=json','https://api64.ipify.org?format=json']){
   try{await page.goto(target,{timeout:8000});const value=JSON.parse(await page.locator('body').innerText()).ip;if(!net.isIP(value))throw Error('Invalid egress address');ip=value;break}
   catch(e){receipt.egressProbeFailures.push({host:new URL(target).hostname,errorClass:e.name})}
  }
  if(!ip)throw Error('Research browser egress verification unavailable; collection not started');
  receipt.browserEgressIpSha256=createHash('sha256').update(ip).digest('hex');
  receipt.browserEgressAddressFamily=net.isIP(ip);
  const isXhs=process.env.RESEARCH_PLATFORM==='xhs';
  const sampleUrl=process.env.RESEARCH_SAMPLE_URL;
  await page.goto(isXhs?'https://www.xiaohongshu.com/':'https://www.douyin.com/',{waitUntil:'domcontentloaded',timeout:20000});
  const listReady=isXhs?null:page.waitForResponse(r=>{const u=new URL(r.url());return u.hostname==='www.douyin.com'&&u.pathname==='/aweme/v1/web/aweme/post/'&&u.searchParams.get('sec_user_id')==='MS4wLjABAAAARBuOiv-dLNOCpwJ4P-GbqLHIoEzd5vx-hqWBhUiUoyg'},{timeout:15000}).then(()=>true,()=>false);
  try{await page.goto(isXhs?sampleUrl:'https://www.douyin.com/user/MS4wLjABAAAARBuOiv-dLNOCpwJ4P-GbqLHIoEzd5vx-hqWBhUiUoyg',{waitUntil:'domcontentloaded',timeout:20000});receipt.profileNavigation='loaded'}
  catch(e){if(e.name!=='TimeoutError')throw e;receipt.profileNavigation='timeout'}
  if(listReady)receipt.nativeListResponseObservedBeforeExport=await listReady;
  await page.waitForTimeout(3000);
  const text=await page.locator('body').innerText();
  receipt.pageIndicators={serviceError:text.includes('服务异常'),verification:text.includes('验证后'),authorVisible:text.includes('绿宝不哭')};
  receipt.naturalBrowserRequests=naturalRequests;
  const cookies=await context.cookies();
  // Off-the-record context remains in memory; only authenticated ciphertext is saved.
  const key=randomBytes(32),iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
  const plaintext=Buffer.from(JSON.stringify(cookies));
  const encrypted=Buffer.concat([cipher.update(plaintext),cipher.final()]);
  const tag=cipher.getAuthTag();
  await writeFile(path.join(root,'guest-session.bin'),Buffer.concat([iv,tag,encrypted]),{mode:0o600});
  const decipher=createDecipheriv('aes-256-gcm',key,iv);decipher.setAuthTag(tag);
  const recovered=Buffer.concat([decipher.update(encrypted),decipher.final()]);
  receipt.cookieEncryptionRoundTrip=recovered.equals(plaintext);receipt.guestCookieCount=cookies.length;
  const corrupted=Buffer.from(encrypted);if(corrupted.length)corrupted[0]^=1;
  try{const d=createDecipheriv('aes-256-gcm',key,iv);d.setAuthTag(tag);d.update(corrupted);d.final();receipt.tamperingRejected=false}catch{receipt.tamperingRejected=true}
  receipt.loggedInMarkerAbsent=!cookies.some(c=>['sessionid','sessionid_ss','sid_guard','web_session'].includes(c.name));
  if(!receipt.loggedInMarkerAbsent||!receipt.cookieEncryptionRoundTrip||!receipt.tamperingRejected)throw Error('Visitor isolation or encrypted snapshot check failed');
  if(process.env.RESEARCH_UPSTREAM==='1'){
   receipt.visitorParameterPresentBeforeTransfer=!!visitorParams.uifid;
   const upstream=isXhs?process.env.RESEARCH_XHS_PATH:process.env.RESEARCH_UPSTREAM_PATH;
   const p=spawn(path.join(upstream,'.venv/bin/python'),[path.join(path.dirname(source),isXhs?'xhs-probe.py':'douk-probe.py'),upstream],{cwd:root,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'},stdio:['pipe','pipe','ignore']});
   let result='';p.stdout.on('data',b=>{result+=b});
   p.stdin.end(JSON.stringify({cookies,visitorParams,url:sampleUrl,metadataOnly:process.env.RESEARCH_SKIP_MEDIA==='1',userAgent:await page.evaluate(()=>navigator.userAgent),userId:'MS4wLjABAAAARBuOiv-dLNOCpwJ4P-GbqLHIoEzd5vx-hqWBhUiUoyg'}));
   const timer=setTimeout(()=>p.kill('SIGTERM'),40000);const code=await new Promise(r=>p.once('exit',r));clearTimeout(timer);
   receipt.upstream=code===0?JSON.parse(result):{state:'process_failed',exitCode:code};
   const candidate=receipt.upstream.mediaCandidate;
   delete receipt.upstream.mediaCandidate;
   if(candidate?.url&&process.env.RESEARCH_SKIP_MEDIA!=='1'){
    const {downloadMedia}=await import(path.join(root,'download-core.mjs'));
    try{receipt.media=await downloadMedia(candidate.url,path.join(root,candidate.id),'video',AbortSignal.timeout(45000));receipt.media.id=candidate.id}
    catch(e){receipt.media={state:'failed',errorClass:e.name,error:e.message.split('\n')[0].slice(0,120)}}
   }
  }
  plaintext.fill(0);recovered.fill(0);key.fill(0);
  receipt.persistence='Encrypted snapshot only; encryption key is ephemeral and not saved. Regenerate visitor state next run.';
  await context.close();
 }catch(e){receipt.browserErrorClass=e.name;receipt.browserError=String(e.message).split('\n')[0].slice(0,160);receipt.startupDiagnostics=String(e.message).split('\n').filter(s=>/ERROR:|Operation not permitted|Permission denied/.test(s)).map(s=>s.slice(0,350)).slice(0,10)}finally{await browser?.close()}
 await writeFile(path.join(root,'receipt.json'),JSON.stringify(receipt,null,2),{mode:0o600});
 console.log(JSON.stringify(receipt));
 process.exitCode=receipt.browserErrorClass?2:receipt.upstream&&!['data_returned','media_saved'].includes(receipt.upstream.state)?3:0;
}
