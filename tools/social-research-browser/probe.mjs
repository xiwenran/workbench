// Local macOS isolation experiment; no personal profile or stored authentication.
import {mkdir,writeFile,readFile,realpath} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID,createCipheriv,createDecipheriv,createHash} from 'node:crypto';
import path from 'node:path';
import net from 'node:net';
import {fileURLToPath} from 'node:url';
import {createExclusiveRun,isolationPolicy} from './isolation.mjs';
import {scanPlaintext,containsVisitorValue} from './artifact-audit.mjs';
const source=fileURLToPath(import.meta.url);
const runArgument=process.argv.indexOf('--run');
if(runArgument>=0&&(!process.argv[runArgument+1]||process.argv[runArgument+1].startsWith('--')))throw Error('--run requires a new directory');
const root=path.resolve(process.argv[2]==='--child'?process.argv[3]:runArgument>=0?process.argv[runArgument+1]:`/private/tmp/xhs-rb-${randomUUID()}`);
const connect=(port,host='127.0.0.1')=>new Promise(resolve=>{const s=net.connect({host,port});s.setTimeout(2000);s.once('connect',()=>{s.destroy();resolve(true)});s.once('error',()=>resolve(false));s.once('timeout',()=>{s.destroy();resolve(false)})});
if(process.argv[2]!=='--child'){
 if(process.platform!=='darwin')throw Error('This experiment requires macOS sandbox-exec');
 const urlArgument=process.argv.indexOf('--url');
 if(process.argv.includes('--xhs')&&urlArgument<0)throw Error('XHS validation requires --url with a current original share link');
 const sample=new URL(urlArgument>=0?process.argv[urlArgument+1]:'https://www.xiaohongshu.com/');
 if(sample.protocol!=='https:'||sample.username||sample.password||sample.port||!['xhslink.com','xhslink.cn','www.xiaohongshu.com'].includes(sample.hostname))throw Error('Only public HTTPS XHS sample links are accepted');
 const casesArgument=process.argv.indexOf('--cases');
 let cases;
 if(casesArgument>=0){
  cases=JSON.parse(await readFile(process.argv[casesArgument+1],'utf8'));
  const pattern=process.argv.includes('--xhs')?/^https:\/\/(?:xhslink\.(?:cn|com)\/[a-zA-Z0-9/]+|www\.xiaohongshu\.com\/(?:explore|discovery\/item)\/[a-f0-9]{24}(?:\?[^\s]+)?)$/:/^https:\/\/www\.douyin\.com\/video\/\d{10,25}\/?$/;
  if(!Array.isArray(cases)||cases.length<1||cases.length>5||cases.some(u=>typeof u!=='string'||!pattern.test(u)))throw Error('Expected 1–5 public platform work links');
 }
 if(process.argv.includes('--public-comments')&&(!cases||process.argv.includes('--xhs')))throw Error('--public-comments requires Douyin --cases');
 if(process.argv.includes('--public-profile')&&process.argv.includes('--xhs'))throw Error('--public-profile requires Douyin');
 await createExclusiveRun(root);
 const {build}=await import('esbuild');
 await build({entryPoints:[path.resolve('packages/core/src/social-research/downloads.ts')],bundle:true,platform:'node',format:'esm',outfile:path.join(root,'download-core.mjs'),logLevel:'silent'});
 const node=await realpath(process.execPath);
 const contrast=process.argv.includes('--sdk-contrast');
 const contrastPaths=contrast?[path.resolve('.tmp/research-browser-isolation-20261103/upstream/Download-API-contrast'),path.resolve('.tmp/research-browser-isolation-20261103/upstream/xhs-sdk-contrast')]:[];
 const policy=isolationPolicy({root,readPaths:[path.dirname(node),path.dirname(source),path.resolve('.tmp/research-browser-isolation-20261103/upstream/DouK-Downloader'),path.resolve('.tmp/research-browser-isolation-20261103/upstream/XHS-Downloader'),...contrastPaths,path.resolve('node_modules')]});
 await writeFile(path.join(root,'sandbox.sb'),policy,{mode:0o600});
 await writeFile(path.join(root,'denied-read-canary.txt'),'synthetic canary',{mode:0o600});
 // The canary is outside the child's allowed read directory.
 const canaryFolder=path.resolve('.tmp/research-browser-isolation-20261103/canaries');await mkdir(canaryFolder,{recursive:true,mode:0o700});
 const canary=path.join(canaryFolder,randomUUID()+'.txt');
 await writeFile(canary,'synthetic isolation test',{mode:0o600});
 const server=net.createServer(s=>s.end());await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const port=server.address().port;
 const env={PATH:'/usr/bin:/bin',HOME:root,TMPDIR:root,MAC_CHROMIUM_TMPDIR:root,DOUK_VOLUME:path.join(root,'Volume'),LANG:'en_US.UTF-8',RESEARCH_CANARY:canary,RESEARCH_DENIED_PORT:String(port),RESEARCH_UPSTREAM:process.argv.includes('--upstream')?'1':'0',RESEARCH_UPSTREAM_PATH:path.resolve('.tmp/research-browser-isolation-20261103/upstream/DouK-Downloader')};
 env.RESEARCH_PLATFORM=process.argv.includes('--xhs')?'xhs':'douyin';
 env.RESEARCH_SKIP_MEDIA=process.argv.includes('--metadata-only')?'1':'0';
 env.RESEARCH_PUBLIC_COMMENTS=process.argv.includes('--public-comments')?'1':'0';
 env.RESEARCH_PUBLIC_PROFILE=process.argv.includes('--public-profile')?'1':'0';
 env.RESEARCH_SDK_CONTRAST=contrast?'1':'0';
 env.RESEARCH_DTK_SDK=path.resolve('.tmp/research-browser-isolation-20261103/upstream/Download-API-contrast');
 env.RESEARCH_XHS_SDK=path.resolve('.tmp/research-browser-isolation-20261103/upstream/xhs-sdk-contrast');
 env.XHS_VOLUME=path.join(root,'Volume');
 env.RESEARCH_XHS_PATH=path.resolve('.tmp/research-browser-isolation-20261103/upstream/XHS-Downloader');
 env.RESEARCH_SAMPLE_URL=sample.href;
 if(cases)env[process.argv.includes('--xhs')?'RESEARCH_XHS_CASES':'RESEARCH_DY_CASES']=JSON.stringify(cases);
 env.RESEARCH_SELF_ABORT=process.argv.includes('--self-test-abort')?'1':'0';
 const child=spawn('/usr/bin/sandbox-exec',['-f',path.join(root,'sandbox.sb'),node,source,'--child',root],{env,stdio:['ignore','pipe','pipe']});
 let output='',errors='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>errors+=b);
 let timedOut=false,hardStop;
 const stopChild=()=>{child.kill('SIGTERM');if(!hardStop)hardStop=setTimeout(()=>{if(child.exitCode===null)child.kill('SIGKILL')},5000)};
 process.once('SIGTERM',stopChild);process.once('SIGINT',stopChild);
 const timer=setTimeout(()=>{timedOut=true;stopChild()},cases?420000:120000);
 const code=await new Promise(r=>child.once('exit',r));clearTimeout(timer);clearTimeout(hardStop);server.close();
 process.removeListener('SIGTERM',stopChild);process.removeListener('SIGINT',stopChild);
 let finalReceipt;try{finalReceipt=JSON.parse(output)}catch{}
 const alive=[];for(const pid of finalReceipt?.chromePids??[])try{process.kill(pid,0);alive.push(pid)}catch(e){if(e.code!=='ESRCH')alive.push(pid)}
 await writeFile(path.join(root,'process.json'),JSON.stringify({exitCode:code,timedOut,remainingBrowserPids:alive,policySha256:createHash('sha256').update(policy).digest('hex'),stderrBytes:Buffer.byteLength(errors)},null,2));
 // Browser diagnostics may contain request details: keep only the error class.
 console.log(output.trim()||JSON.stringify({exitCode:code,error:'Probe exited before sanitized receipt',stderrClass:errors.split('\n').find(s=>/Error:|Operation not permitted|sandbox_init/.test(s))?.slice(0,180)}));
 process.exitCode=alive.length?4:code??1;
}else{
 const receipt={runDirectory:root,directLoopbackBlocked:!await connect(Number(process.env.RESEARCH_DENIED_PORT)),directInternetBlocked:!await connect(443,'1.1.1.1'),proxyReachable:await connect(17897)};
 receipt.allowedRunFileReadable=(await readFile(path.join(root,'denied-read-canary.txt'),'utf8'))==='synthetic canary';
 try{await readFile(process.env.RESEARCH_CANARY);receipt.otherHomeReadBlocked=false}catch(e){receipt.otherHomeReadBlocked=e.code==='EPERM'||e.code==='EACCES'}
 try{await writeFile(process.env.RESEARCH_CANARY,'changed');receipt.outsideWriteBlocked=false}catch(e){receipt.outsideWriteBlocked=e.code==='EPERM'||e.code==='EACCES'}
 if(!receipt.directLoopbackBlocked||!receipt.directInternetBlocked||!receipt.proxyReachable||!receipt.otherHomeReadBlocked||!receipt.outsideWriteBlocked)throw Error('OS isolation probe failed');
 const {chromium}=await import('playwright');
 let browser,cdp,upstreamProcess,aborted=false,visitorValues=[];
 const sensitiveBuffers=[];
 const requestStop=()=>{aborted=true;if(upstreamProcess?.exitCode===null)upstreamProcess.kill('SIGTERM');void browser?.close().catch(()=>{})};
 process.once('SIGTERM',requestStop);process.once('SIGINT',requestStop);
 try{
  browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,proxy:{server:'http://127.0.0.1:17897'},args:['--disable-quic','--force-webrtc-ip-handling-policy=disable_non_proxied_udp','--disable-background-networking','--disable-crash-reporter'],timeout:25000});
  cdp=await browser.newBrowserCDPSession();
  receipt.chromePids=(await cdp.send('SystemInfo.getProcessInfo')).processInfo.map(p=>p.id);
  receipt.browserVersion=browser.version();
  if(aborted)throw Error('Collection aborted during startup');
  if(process.env.RESEARCH_SELF_ABORT==='1'){
   setTimeout(()=>process.kill(process.pid,'SIGTERM'),100).unref();
   await new Promise(r=>setTimeout(r,1000));
   throw Error('Controlled abort fixture');
  }
  const context=await browser.newContext({serviceWorkers:'block',acceptDownloads:false});
  receipt.freshContextInitiallyEmpty=(await context.cookies()).length===0;
  if(!receipt.freshContextInitiallyEmpty)throw Error('Fresh context contains unexpected state');
  const page=await context.newPage();
  const fixtureCases=JSON.parse(process.env.RESEARCH_DY_CASES??'null');
  const fixtureId=fixtureCases?.[0]?.replace(/\/$/,'').split('/').pop();
  const isTargetRequest=u=>u.hostname==='www.douyin.com'&&(fixtureId?u.pathname==='/aweme/v1/web/aweme/detail/'&&u.searchParams.get('aweme_id')===fixtureId:u.pathname==='/aweme/v1/web/aweme/post/'&&u.searchParams.get('sec_user_id')==='MS4wLjABAAAARBuOiv-dLNOCpwJ4P-GbqLHIoEzd5vx-hqWBhUiUoyg');
  const naturalRequests=[];
  let visitorParams={};
  page.on('request',r=>{const u=new URL(r.url());if(isTargetRequest(u)&&u.searchParams.get('uifid'))visitorParams.uifid=u.searchParams.get('uifid')});
  page.on('response',async r=>{
   const u=new URL(r.url());
   if(!isTargetRequest(u))return;
   if(u.searchParams.get('uifid'))visitorParams.uifid=u.searchParams.get('uifid');
   const row={httpStatus:r.status(),uifidParameterPresent:!!u.searchParams.get('uifid')};naturalRequests.push(row);
   try{const data=await r.json();row.count=Array.isArray(data.aweme_list)?data.aweme_list.length:null;row.hasMore=data.has_more;row.ids=data.aweme_list?.map(v=>v.aweme_id)}catch{row.json=false}
  });
  let ip;
  receipt.egressProbeFailures=[];
  for(const target of ['https://api.ipify.org?format=json','https://api64.ipify.org?format=json']){
   try{const response=await context.request.get(target,{timeout:8000,maxRedirects:0});try{if(response.status()!==200)throw Error('Invalid egress response');const value=(await response.json()).ip;if(!net.isIP(value))throw Error('Invalid egress address');ip=value;break}finally{await response.dispose()}}
   catch(e){receipt.egressProbeFailures.push({host:new URL(target).hostname,errorClass:e.name})}
  }
  if(!ip)throw Error('Research browser egress verification unavailable; collection not started');
  receipt.browserEgressVerified=true;
  receipt.browserEgressAddressFamily=net.isIP(ip);
  const isXhs=process.env.RESEARCH_PLATFORM==='xhs';
  const sampleUrl=process.env.RESEARCH_SAMPLE_URL;
  await page.goto(isXhs?'https://www.xiaohongshu.com/':'https://www.douyin.com/',{waitUntil:'domcontentloaded',timeout:20000});
  const listReady=isXhs?null:page.waitForResponse(r=>isTargetRequest(new URL(r.url())),{timeout:15000}).then(()=>true,()=>false);
  try{await page.goto(isXhs?sampleUrl:fixtureCases?.[0]??'https://www.douyin.com/user/MS4wLjABAAAARBuOiv-dLNOCpwJ4P-GbqLHIoEzd5vx-hqWBhUiUoyg',{waitUntil:'domcontentloaded',timeout:20000});receipt.profileNavigation='loaded'}
  catch(e){if(e.name!=='TimeoutError')throw e;receipt.profileNavigation='timeout'}
  if(listReady)receipt.nativeListResponseObservedBeforeExport=await listReady;
  await page.waitForTimeout(3000);
  const text=await page.locator('body').innerText();
  receipt.pageIndicators={serviceError:text.includes('服务异常'),verification:text.includes('验证后'),authorVisible:text.includes('绿宝不哭')};
  receipt.naturalBrowserRequests=naturalRequests;
  if(process.env.RESEARCH_PUBLIC_COMMENTS==='1'){
   const {probePublicComments}=await import('./public-comments.mjs');
   receipt.publicComments=await probePublicComments(context,(fixtureCases??[]).map(u=>u.replace(/\/$/,'').split('/').pop()));
  }
  if(process.env.RESEARCH_PUBLIC_PROFILE==='1'){
   const {probePublicProfile}=await import('./public-comments.mjs');
   receipt.publicProfile=await probePublicProfile(context,'MS4wLjABAAAARBuOiv-dLNOCpwJ4P-GbqLHIoEzd5vx-hqWBhUiUoyg');
  }
  const domain=isXhs?'xiaohongshu.com':'douyin.com';
  const allCookies=await context.cookies();
  const cookies=allCookies.filter(c=>c.domain.replace(/^\./,'')===domain||c.domain.endsWith('.'+domain));
  const auditCookies=allCookies.filter(c=>[domain,...(!isXhs?['iesdouyin.com']:[])].some(d=>c.domain.replace(/^\./,'')===d||c.domain.endsWith('.'+d)));
  visitorValues=[...auditCookies.map(c=>c.value),...Object.values(visitorParams)];
  // Off-the-record context remains in memory; only authenticated ciphertext is saved.
  const key=randomBytes(32),iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
  const plaintext=Buffer.from(JSON.stringify(cookies));
  sensitiveBuffers.push(key,plaintext);
  const encrypted=Buffer.concat([cipher.update(plaintext),cipher.final()]);
  const tag=cipher.getAuthTag();
  await writeFile(path.join(root,'guest-session.bin'),Buffer.concat([iv,tag,encrypted]),{mode:0o600});
  const decipher=createDecipheriv('aes-256-gcm',key,iv);decipher.setAuthTag(tag);
  const recovered=Buffer.concat([decipher.update(encrypted),decipher.final()]);
  sensitiveBuffers.push(recovered);
  receipt.cookieEncryptionRoundTrip=recovered.equals(plaintext);receipt.guestCookieCount=cookies.length;
  const corrupted=Buffer.from(encrypted);if(corrupted.length)corrupted[0]^=1;
  try{const d=createDecipheriv('aes-256-gcm',key,iv);d.setAuthTag(tag);d.update(corrupted);d.final();receipt.tamperingRejected=false}catch{receipt.tamperingRejected=true}
  receipt.loggedInMarkerAbsent=!auditCookies.some(c=>['sessionid','sessionid_ss','sid_guard','web_session'].includes(c.name));
  if(!receipt.loggedInMarkerAbsent||!receipt.cookieEncryptionRoundTrip||!receipt.tamperingRejected)throw Error('Visitor isolation or encrypted snapshot check failed');
  if(process.env.RESEARCH_SDK_CONTRAST==='1'){
   const {runSdkContrast}=await import('./sdk-contrast.mjs');
   receipt.sdkContrast=await runSdkContrast({platform:isXhs?'xhs':'douyin',page,cookies,root,userAgent:await page.evaluate(()=>navigator.userAgent),visitorParams,trackVisitorValues:values=>visitorValues.push(...values),onProcess:child=>upstreamProcess=child});
  }
  if(aborted)throw Error('Collection aborted before next upstream call');
  if(process.env.RESEARCH_UPSTREAM==='1'){
   receipt.visitorParameterPresentBeforeTransfer=!!visitorParams.uifid;
   const upstream=isXhs?process.env.RESEARCH_XHS_PATH:process.env.RESEARCH_UPSTREAM_PATH;
   const p=spawn(path.join(upstream,'.venv/bin/python'),[path.join(path.dirname(source),isXhs?'xhs-probe.py':'douk-probe.py'),upstream],{cwd:root,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'},stdio:['pipe','pipe','ignore']});
   upstreamProcess=p;
   let result='';p.stdout.on('data',b=>{result+=b});
   p.stdin.end(JSON.stringify({cookies,visitorParams,url:sampleUrl,xhsCases:JSON.parse(process.env.RESEARCH_XHS_CASES??'null'),cases:JSON.parse(process.env.RESEARCH_DY_CASES??'null'),metadataOnly:process.env.RESEARCH_SKIP_MEDIA==='1',userAgent:await page.evaluate(()=>navigator.userAgent),userId:'MS4wLjABAAAARBuOiv-dLNOCpwJ4P-GbqLHIoEzd5vx-hqWBhUiUoyg'}));
   let upstreamTimedOut=false;
   const timer=setTimeout(()=>{upstreamTimedOut=true;p.kill('SIGTERM')},fixtureCases||process.env.RESEARCH_XHS_CASES?180000:40000);const code=await new Promise(r=>p.once('exit',r));clearTimeout(timer);
   receipt.upstream=code===0?JSON.parse(result):{state:upstreamTimedOut?'timeout':'process_failed',exitCode:code,signal:p.signalCode};
   upstreamProcess=null;
   const candidates=receipt.upstream.mediaCandidates??[receipt.upstream.mediaCandidate].filter(Boolean);
   delete receipt.upstream.mediaCandidate;
   delete receipt.upstream.mediaCandidates;
   if(candidates.length&&process.env.RESEARCH_SKIP_MEDIA!=='1'){
    const {downloadMedia}=await import(path.join(root,'download-core.mjs'));
    receipt.mediaFiles=[];
    for(const candidate of candidates){
     try{const file=await downloadMedia(candidate.url,path.join(root,candidate.id),'video',AbortSignal.timeout(45000));receipt.mediaFiles.push({...file,id:candidate.id})}
     catch(e){receipt.mediaFiles.push({id:candidate.id,state:'failed',errorClass:e.name,error:e.message.split('\n')[0].slice(0,120)})}
    }
    if(receipt.mediaFiles.length===1)receipt.media=receipt.mediaFiles[0];
   }
  }
  plaintext.fill(0);recovered.fill(0);key.fill(0);
  receipt.persistence='Encrypted snapshot only; encryption key is ephemeral and not saved. Regenerate visitor state next run.';
  await context.close();
 }catch(e){receipt.browserErrorClass=aborted?'Aborted':e.name;receipt.browserError=String(e.message).split('\n')[0].slice(0,160);receipt.startupDiagnostics=String(e.message).split('\n').filter(s=>/ERROR:|Operation not permitted|Permission denied/.test(s)).map(s=>s.slice(0,350)).slice(0,10)}finally{
  for(const buffer of sensitiveBuffers)buffer.fill(0);
  if(upstreamProcess?.exitCode===null)upstreamProcess.kill('SIGTERM');
  if(browser?.isConnected()&&cdp)try{receipt.chromePids=[...new Set([...(receipt.chromePids??[]),...(await cdp.send('SystemInfo.getProcessInfo')).processInfo.map(p=>p.id)])]}catch{receipt.finalProcessInventoryUnavailable=true}
  await browser?.close();
  receipt.aborted=aborted;
  receipt.artifactAudit=await scanPlaintext(root,visitorValues);
  receipt.visitorValuesAbsentFromArtifacts=receipt.artifactAudit.matchedPaths.length===0&&receipt.artifactAudit.forbiddenMaterialPaths.length===0;
 }
 if(containsVisitorValue(JSON.stringify(receipt),visitorValues))throw Error('Visitor value found in diagnostic output; receipt withheld');
 await writeFile(path.join(root,'receipt.json'),JSON.stringify(receipt,null,2),{mode:0o600});
 console.log(JSON.stringify(receipt));
 process.exitCode=aborted?124:!receipt.visitorValuesAbsentFromArtifacts?5:receipt.browserErrorClass?2:receipt.mediaFiles?.some(f=>f.state==='failed')||receipt.upstream?.mediaComplete===false?6:receipt.upstream?.allCasesReturned===false?3:receipt.upstream?.state==='case_results'&&!receipt.upstream.allCasesSucceeded?3:receipt.upstream&&!['data_returned','media_saved','case_results'].includes(receipt.upstream.state)?3:process.env.RESEARCH_SDK_CONTRAST==='1'&&!receipt.sdkContrast?.probePassed?3:process.env.RESEARCH_PUBLIC_PROFILE==='1'&&!receipt.publicProfile?.paginationPassed?3:0;
}
