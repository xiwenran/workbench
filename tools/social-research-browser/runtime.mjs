// Workbench process contract. All visitor state stays inside one disposable run.
import {spawn} from 'node:child_process';
import {writeFile,realpath} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {createExclusiveRun,isolationPolicy} from './isolation.mjs';
import {scanPlaintext,containsVisitorValue,sensitiveAddressValues} from './artifact-audit.mjs';
import {networkPreflight,verifyBrowserExit} from './network-preflight.mjs';
import {collectorRequest,persistedObservation,platformPageFailure,collectXhsProfile,sessionMarkerSummary,checkXhsVisitor,dismissXhsLoginPrompt} from './request-contract.mjs';
import {runtimePlaywright,runtimePython} from './runtime-dependencies.mjs';

const source=fileURLToPath(import.meta.url),here=path.dirname(source);
async function input(){let text='';for await(const chunk of process.stdin){text+=chunk;if(text.length>32000)throw Error('input_too_large')}return JSON.parse(text)}
const message=await input(),request=collectorRequest(message.request);
const childMode=process.argv[2]==='--child';
if(!childMode){
 if(process.platform!=='darwin')throw Error('isolation_unavailable');
 const upstreamRoot=await realpath(message.upstreamRoot),moduleRoot=await realpath(message.moduleRoot);
 const upstream=path.join(upstreamRoot,request.platform==='xhs'?'XHS-Downloader':'DouK-Downloader');
 let pythonRuntime;
 try{pythonRuntime=await runtimePython(upstream,message.portablePython,request.platform)}catch(error){
  const errorCode=['invalid_python_runtime','python_runtime_mismatch','dependency_manifest_mismatch'].includes(error.message)?error.message:'runtime_unavailable';
  await new Promise(resolve=>process.stdout.write(JSON.stringify({version:1,status:'failed',errorCode})+'\n',resolve));process.exit(3);
 }
 const preflightAbort=new AbortController(),cancelPreflight=()=>preflightAbort.abort();
 process.once('SIGTERM',cancelPreflight);process.once('SIGINT',cancelPreflight);
 process.stderr.write('collector-runtime-ready\n');
 let networkEvidence;
 try{networkEvidence=await networkPreflight({signal:preflightAbort.signal})}
 catch(error){
  const aborted=preflightAbort.signal.aborted;
  await new Promise(resolve=>process.stdout.write(JSON.stringify({version:1,status:aborted?'cancelled':'failed',errorCode:aborted?'aborted':error.code,checkStage:error.stage})+'\n',resolve));process.exit(aborted?124:3);
 }finally{process.removeListener('SIGTERM',cancelPreflight);process.removeListener('SIGINT',cancelPreflight)}
 const root='/private/tmp/xhs-collector-'+randomUUID();await createExclusiveRun(root);
 const node=await realpath(process.execPath);
 await writeFile(path.join(root,'sandbox.sb'),isolationPolicy({root,readPaths:[path.dirname(node),here,upstream,moduleRoot,...pythonRuntime.readPaths]}),{mode:0o600});
 const child=spawn('/usr/bin/sandbox-exec',['-f',path.join(root,'sandbox.sb'),node,source,'--child',root],{
  cwd:root,env:{PATH:'/usr/bin:/bin',HOME:root,TMPDIR:root,MAC_CHROMIUM_TMPDIR:root,LANG:'en_US.UTF-8',PYTHONDONTWRITEBYTECODE:'1',DOUK_VOLUME:path.join(root,'Volume'),XHS_VOLUME:path.join(root,'Volume')},stdio:['pipe','pipe','pipe']
 });
 let stdout='',stderrBytes=0,hardStop,startupStop,timedOut=false,ready=false,stopRequested=false,readyText='';
 child.stdin.on('error',()=>{});
 child.stdout.on('data',b=>{stdout+=b;if(stdout.length>5000000)stop()});
 child.stderr.on('data',b=>{stderrBytes+=b.length;if(!ready){readyText+=b.toString();if(readyText.includes('collector-child-ready\n')){ready=true;clearTimeout(startupStop);if(stopRequested)stop()}else readyText=readyText.slice(-200)}});
 const stop=()=>{stopRequested=true;if(ready){child.kill('SIGTERM');if(!hardStop)hardStop=setTimeout(()=>child.kill('SIGKILL'),5000)}else if(!startupStop)startupStop=setTimeout(()=>child.kill('SIGKILL'),10000)};
 process.once('SIGTERM',stop);process.once('SIGINT',stop);
 const timer=setTimeout(()=>{timedOut=true;stop()},240000);
 child.stdin.end(JSON.stringify({request,upstream,moduleRoot,pythonRuntime,networkEvidence}));
 const exit=await new Promise((resolve,reject)=>{child.once('exit',(code,signal)=>resolve({code,signal}));child.once('error',reject)});
 clearTimeout(timer);clearTimeout(hardStop);clearTimeout(startupStop);process.removeListener('SIGTERM',stop);process.removeListener('SIGINT',stop);
 let result;try{result=JSON.parse(stdout)}catch{result={version:1,status:'failed',errorCode:'worker_no_receipt'}}
 const alive=[];for(const pid of result.browserPids??[])try{process.kill(pid,0);alive.push(pid)}catch(error){if(error.code!=='ESRCH')alive.push(pid)}
 await writeFile(path.join(root,'process.json'),JSON.stringify({...exit,timedOut,stderrBytes,remainingBrowserPids:alive},null,2),{mode:0o600});
 delete result.browserPids;
 if(alive.length)result={version:1,status:'failed',errorCode:'browser_cleanup_incomplete'};
 console.log(JSON.stringify({...result,runDirectory:root}));
 process.exitCode=alive.length?4:exit.code??1;
}else{
 const root=process.argv[3];
 let browser,cdp,python,aborted=false,context;
 let visitorValues=[];
 let networkSensitive=sensitiveAddressValues([...(message.networkEvidence?.research??[]),...(message.networkEvidence?.daily??[])]);
 const diagnostics={version:1,platform:request.platform,operation:request.operation,freshContextInitiallyEmpty:false};
 let result={version:1,status:'failed',errorCode:'collection_not_started'};
 const stop=()=>{aborted=true;if(python?.exitCode===null)python.kill('SIGTERM');void browser?.close().catch(()=>{})};
 process.once('SIGTERM',stop);process.once('SIGINT',stop);
 process.stderr.write('collector-child-ready\n');
 const runUpstream=async payload=>{
  if(aborted)throw Error('aborted');
  python=spawn(message.pythonRuntime.executable,[...(message.pythonRuntime.mode==='portable'?['-I','-B']:[]),path.join(here,'upstream-worker.py')],{cwd:root,env:process.env,stdio:['pipe','pipe','pipe']});
  let output='',workerStderrBytes=0;
  python.stdin.on('error',()=>{});python.stdout.on('data',b=>{output+=b;if(output.length>4000000)python.kill('SIGTERM')});python.stderr.on('data',b=>workerStderrBytes+=b.length);
  python.stdin.end(JSON.stringify({...request,...payload,collectComments:false,upstream:message.upstream,pythonRuntime:message.pythonRuntime}));
  let workerTimeout=false,killTimer;
  const timer=setTimeout(()=>{workerTimeout=true;python.kill('SIGTERM');killTimer=setTimeout(()=>python.kill('SIGKILL'),3000)},180000);
  const code=await new Promise((resolve,reject)=>{python.once('exit',resolve);python.once('error',reject)});clearTimeout(timer);clearTimeout(killTimer);
  diagnostics.workerStderrBytes=workerStderrBytes;python=null;
  if(aborted)throw Error('aborted');
  if(workerTimeout)throw Error('upstream_timeout');
  if(code!==0)throw Error('upstream_process_failed');
  return JSON.parse(output);
 };
 try{
  let target=request.url,data;
  if(request.platform==='xhs'&&request.operation==='detail'){
   // 原 XHS 项目可直接读取公开分享页；该路径不创建浏览器，也不传入任何 Cookie。
   delete diagnostics.freshContextInitiallyEmpty;
   diagnostics.cookieSource='none';diagnostics.browserUsed=false;diagnostics.commentCollection='deferred';
   diagnostics.networkIsolation={...message.networkEvidence.report,transport:'sdk_fixed_research_proxy',kernelSandboxUsed:true};
   data=await runUpstream({url:target,cookies:[]});
  }else{
  const {chromium}=await runtimePlaywright(message.moduleRoot);
  if(aborted)throw Error('aborted');
  browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,proxy:{server:'http://127.0.0.1:17897'},args:['--disable-quic','--force-webrtc-ip-handling-policy=disable_non_proxied_udp','--disable-background-networking','--disable-crash-reporter'],timeout:25000});
  cdp=await browser.newBrowserCDPSession();diagnostics.browserPids=(await cdp.send('SystemInfo.getProcessInfo')).processInfo.map(p=>p.id);
  if(aborted)throw Error('aborted');
  // newContext is non-persistent/incognito; launch also uses its own temporary
  // profile. No personal profile or saved browser state is passed to either.
  context=await browser.newContext({serviceWorkers:'block',acceptDownloads:false});
  diagnostics.freshContextInitiallyEmpty=(await context.cookies()).length===0;
  if(!diagnostics.freshContextInitiallyEmpty)throw Error('context_not_empty');
  const page=await context.newPage();
  // 暂缓评论时也拦住网页自动发起的评论请求，正文与媒体照常读取。
  await context.route(/\/(?:api\/sns\/web\/v\d+\/comment\/|aweme\/v1\/web\/comment\/)/,route=>route.abort());
  diagnostics.commentCollection='deferred';
  const response=await context.request.get('https://api.ipify.org?format=json&research='+randomUUID(),{timeout:8000,maxRedirects:0,headers:{'Cache-Control':'no-cache'}});
  try{
   diagnostics.networkIsolation={...message.networkEvidence?.report,browserProbeStatus:response.status(),browserProbeCacheAgePositive:Number(response.headers().age)>0};
   if(response.status()!==200)throw Error('research_egress_unverified');
   const ip=(await response.json()).ip;
   networkSensitive.push(...sensitiveAddressValues([ip]));
   diagnostics.networkIsolation.browserMatchesResearchSamples=message.networkEvidence?.research?.includes(ip)===true;
   diagnostics.networkIsolation.browserMatchesDailySamples=message.networkEvidence?.daily?.includes(ip)===true;
   verifyBrowserExit(ip,message.networkEvidence);
   diagnostics.networkIsolation.browserExitVerified=true;
  }finally{await response.dispose()}
  const domain=request.platform==='xhs'?'xiaohongshu.com':'douyin.com';
  const checkPageNetwork=async()=>{
   if(request.platform!=='xhs'||new URL(page.url()).pathname!=='/website-login/error')return;
   const failure=platformPageFailure(request.platform,page.url(),await page.locator('body').innerText({timeout:5000}));
   if(failure){diagnostics.platformPageFailure=failure;throw Error(failure.code)}
  };
  const visitorParams={},browserParams={},browserHeaders={},browserSnapshots=[];
  diagnostics.browserProfileRequests=[];
  page.on('request',r=>{const u=new URL(r.url());if(u.hostname==='www.douyin.com'&&u.pathname.startsWith('/aweme/v1/web/'))for(const key of ['uifid','msToken'])if(u.searchParams.get(key))visitorParams[key]=u.searchParams.get(key);
   if(request.platform==='douyin'&&u.hostname==='www.douyin.com'&&u.pathname==='/aweme/v1/web/aweme/post/')diagnostics.browserProfileRequests.push(Object.fromEntries(['max_cursor','count','locate_query','show_live_replay_strategy','need_time_list','time_list_query','publish_video_strategy_type','from_user_page','browser_version'].filter(k=>u.searchParams.has(k)).map(k=>[k,u.searchParams.get(k)])));
   const expectedPath=request.operation==='profile'?'/aweme/v1/web/aweme/post/':'/aweme/v1/web/aweme/detail/';
   const key=request.operation==='profile'?'sec_user_id':'aweme_id',id=new URL(target).pathname.split('/').filter(Boolean).at(-1);
   if(request.platform==='douyin'&&u.hostname==='www.douyin.com'&&u.pathname===expectedPath&&u.searchParams.get(key)===id){
    const params=Object.fromEntries([...u.searchParams].filter(([k])=>k!=='a_bogus'));
    browserSnapshots.push(r.allHeaders().then(headers=>({params,headers:{observed:true,uifid:headers.uifid??null}})));
   }
  });
  await page.goto('https://www.'+domain+'/',{waitUntil:'domcontentloaded',timeout:20000});
  await checkPageNetwork();
  if(request.platform==='douyin'&&new URL(target).hostname==='v.douyin.com'){
   const resolved=await context.request.get(target,{timeout:15000});target=collectorRequest({...request,url:resolved.url()}).url;
   if(new URL(target).hostname==='v.douyin.com')throw Error('share_target_not_resolved');
  }
  const identifier=new URL(target).pathname.split('/').filter(Boolean).at(-1);
  const navigation=request.platform==='douyin'?`https://www.douyin.com/${request.operation==='profile'?'user':'video'}/${identifier}`:target;
  const ready=request.platform==='douyin'?page.waitForResponse(r=>new URL(r.url()).pathname===(request.operation==='profile'?'/aweme/v1/web/aweme/post/':'/aweme/v1/web/aweme/detail/'),{timeout:15000}).catch(()=>null):null;
  try{await page.goto(navigation,{waitUntil:'domcontentloaded',timeout:20000})}catch(error){if(error.name!=='TimeoutError')throw error;diagnostics.navigationTimedOut=true}
  if(ready)await ready;
  await page.waitForTimeout(3000);
  const snapshots=await Promise.all(browserSnapshots),latestSnapshot=snapshots.at(-1);
  if(latestSnapshot){Object.assign(browserParams,latestSnapshot.params);Object.assign(browserHeaders,latestSnapshot.headers)}
  const allCookies=await context.cookies();
  const cookies=allCookies.filter(c=>c.domain.replace(/^\./,'')===domain||c.domain.endsWith('.'+domain));
  visitorValues=[...allCookies.map(c=>c.value),...Object.values(visitorParams),...snapshots.flatMap(s=>[s.headers.uifid,...['webid','verifyFp','fp','uifid','msToken'].map(k=>s.params[k])]).filter(Boolean)];
  diagnostics.visitorParameterObserved={uifid:Boolean(visitorParams.uifid),msToken:Boolean(visitorParams.msToken)};
  diagnostics.nativeHeaderObserved={targetRequest:Boolean(latestSnapshot),uifid:Boolean(browserHeaders.uifid)};
  diagnostics.sessionMarkers=sessionMarkerSummary(allCookies,request.platform);
  await checkPageNetwork();
  const visitorEvidence={freshContextInitiallyEmpty:diagnostics.freshContextInitiallyEmpty,networkVerified:diagnostics.networkIsolation?.browserExitVerified===true};
  if(request.platform==='xhs')diagnostics.dialogClose=await dismissXhsLoginPrompt(page);
  const onVisitorCheck=report=>{diagnostics.visitorSession=report};
  if(request.platform==='xhs')await checkXhsVisitor(page,{...visitorEvidence,onCheck:onVisitorCheck});
  else if(diagnostics.sessionMarkers.detected)throw Error('authenticated_marker_found');
  if(aborted)throw Error('aborted');
  if(request.platform==='xhs'&&request.operation==='profile')data=await collectXhsProfile(page,{...request,url:target},{isAborted:()=>aborted,visitorEvidence,onVisitorCheck});
  else data=await runUpstream({url:target,cookies,visitorParams,browserParams,browserHeaders,userAgent:await page.evaluate(()=>navigator.userAgent)});
  }
  if(!['partial','blocked','failed'].includes(data.status))throw Error('invalid_upstream_contract');
  diagnostics.responses=data.diagnostics??[];
  if(data.status==='failed')diagnostics.workerError={errorClass:data.errorClass,frames:data.frames};
  if(data.status==='failed')result={version:1,status:'failed',errorCode:data.errorCode??'upstream_failed'};
  else{
   const canonical=new URL(target);canonical.search='';canonical.hash='';
   if(data.kind==='note'&&request.platform==='xhs')canonical.href='https://www.xiaohongshu.com/explore/'+data.data.id;
   const record={version:1,runId:randomUUID(),observedAt:new Date().toISOString(),status:data.status,kind:data.kind,source:request.operation==='profile'?'opensource-'+request.platform:request.platform+'-original-share',target:canonical.href,data:data.data,warnings:data.warnings,evidence:[]};
   result={version:1,status:data.status,record};
   const persisted=JSON.stringify(persistedObservation(record),null,2);
   if(containsVisitorValue(persisted,networkSensitive,{minimumLength:1}))throw Error('sensitive_artifact_detected');
   await writeFile(path.join(root,'observation.json'),persisted,{mode:0o600});
  }
 }catch(error){result={version:1,status:aborted?'cancelled':'failed',errorCode:aborted?'aborted':/^[a-z_]+$/.test(error.message)?error.message:'runtime_failed',errorClass:error.name}}
 finally{
  if(python?.exitCode===null)python.kill('SIGTERM');
  if(context)visitorValues.push(...(await context.cookies().catch(()=>[])).map(c=>c.value));
  if(browser?.isConnected()&&cdp)try{diagnostics.browserPids=[...new Set([...(diagnostics.browserPids??[]),...(await cdp.send('SystemInfo.getProcessInfo')).processInfo.map(p=>p.id)])]}catch{diagnostics.finalProcessInventoryUnavailable=true}
  await browser?.close();
  diagnostics.aborted=aborted;
  let safeDiagnostics=JSON.stringify(diagnostics,null,2);
  if(containsVisitorValue(safeDiagnostics,networkSensitive,{minimumLength:1})){
   safeDiagnostics=JSON.stringify({version:1,platform:request.platform,operation:request.operation,sensitiveMaterialDetected:true});
   result={version:1,status:'failed',errorCode:'sensitive_artifact_detected'};
  }
  await writeFile(path.join(root,'diagnostics.json'),safeDiagnostics,{mode:0o600});
  const audit=await scanPlaintext(root,visitorValues);
  const privacyAudit=await scanPlaintext(root,networkSensitive,{minimumLength:1});
  if(audit.matchedPaths.length||audit.forbiddenMaterialPaths.length||containsVisitorValue(JSON.stringify(result),visitorValues))result={version:1,status:'failed',errorCode:'visitor_artifact_detected'};
  else if(privacyAudit.matchedPaths.length||containsVisitorValue(JSON.stringify(result),networkSensitive,{minimumLength:1}))result={version:1,status:'failed',errorCode:'sensitive_artifact_detected'};
  else result.artifactAudit={filesScanned:audit.filesScanned,matchedPaths:[],forbiddenMaterialPaths:[],privateAddressesAbsent:true,fixedAddressDigestsAbsent:true};
 }
 console.log(JSON.stringify({...result,browserPids:diagnostics.browserPids??[]}));
 process.exitCode=result.status==='cancelled'?124:result.status==='failed'||result.status==='blocked'?3:0;
}
