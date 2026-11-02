import {mkdtemp,writeFile,readFile,realpath} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {isolationPolicy,createExclusiveRun} from './isolation.mjs';
import {scanPlaintext} from './artifact-audit.mjs';
const source=fileURLToPath(import.meta.url);
if(process.argv[2]==='--child'){
 const config=JSON.parse(await readFile(process.argv[3],'utf8'));
 const {chromium}=await import('playwright');let browser;
 const result={};
 const marker=`synthetic-visitor-${randomUUID()}`;
 try{
  browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,proxy:{server:`http://127.0.0.1:${config.proxyPort}`},args:['--disable-quic','--disable-background-networking'],timeout:25000});
  const cdp=await browser.newBrowserCDPSession();
  const processIds=async()=> (await cdp.send('SystemInfo.getProcessInfo')).processInfo.map(p=>p.id);
  result.chromePids=await processIds();
  const a=await browser.newContext({serviceWorkers:'block'}),b=await browser.newContext({serviceWorkers:'block'});
  for(const c of [a,b])await c.route('https://context-isolation.invalid/**',route=>route.fulfill({status:200,contentType:'text/html',body:'<html>synthetic isolation fixture</html>'}));
  await a.addCookies([{name:'visitor_fixture',value:marker,url:'https://context-isolation.invalid'}]);
  const pa=await a.newPage();await pa.goto('https://context-isolation.invalid/');await pa.evaluate(value=>localStorage.setItem('visitor_fixture',value),marker);
  const pb=await b.newPage();await pb.goto('https://context-isolation.invalid/');
  result.contextCookieIsolated=(await b.cookies()).length===0;
  result.contextStorageIsolated=await pb.evaluate(()=>localStorage.getItem('visitor_fixture')===null);
  result.positiveCookieControl=(await a.cookies()).some(c=>c.value===marker);
  await a.close();
  const fresh=await browser.newContext();result.freshContextEmpty=(await fresh.cookies()).length===0;await fresh.close();
  const networkPage=await b.newPage();await networkPage.goto('http://proxy-fixture.invalid/live',{timeout:5000});
  result.proxyPositiveControl=(await networkPage.locator('body').innerText())==='fixture-proxy-ok';
  const input=createInterface({input:process.stdin});const dropped=new Promise(r=>input.once('line',r));
  console.log(JSON.stringify({event:'drop-proxy'}));await dropped;input.close();
  try{await networkPage.goto('http://proxy-fixture.invalid/after-drop',{timeout:5000});result.proxyDropFailedClosed=false}
  catch(e){result.proxyDropError=String(e.message).split('\n')[0];result.proxyDropFailedClosed=/ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED/.test(e.message)}
  result.chromePids=[...new Set([...result.chromePids,...await processIds()])];
  await b.close();await browser.close();browser=null;
  const controlFile=path.join(config.root,'synthetic-audit-control.txt');
  await writeFile(controlFile,Buffer.concat([Buffer.alloc(65530,65),Buffer.from(marker)]));
  result.scannerPositiveControl=(await scanPlaintext(config.root,[marker])).matchedPaths.includes('synthetic-audit-control.txt');
  await writeFile(controlFile,'');
  result.artifactAudit=await scanPlaintext(config.root,[marker]);
  result.browserVisitorNotPersisted=result.artifactAudit.matchedPaths.length===0;
 }catch(e){result.errorClass=e.name;result.error=String(e.message).split('\n')[0].slice(0,180)}finally{await browser?.close()}
 console.log(JSON.stringify({event:'result',result}));
 process.exitCode=result.errorClass?1:0;
}else{
 const base=await mkdtemp(path.resolve('.tmp/browser-security-acceptance-')),root=path.join(base,'run');await createExclusiveRun(root);
 let requests=0;const sockets=new Set();
 const server=net.createServer(socket=>{sockets.add(socket);socket.once('close',()=>sockets.delete(socket));socket.once('data',data=>{requests++;if(data.toString().startsWith('GET ')){const body='fixture-proxy-ok';socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${body}`)}else socket.destroy()})});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const proxyPort=server.address().port;
 const node=await realpath(process.execPath);const policy=isolationPolicy({root,proxyPort,readPaths:[path.dirname(node),path.dirname(source),path.resolve('node_modules')]});
 await writeFile(path.join(root,'sandbox.sb'),policy);await writeFile(path.join(root,'input.json'),JSON.stringify({root,proxyPort}));
 const child=spawn('/usr/bin/sandbox-exec',['-f',path.join(root,'sandbox.sb'),node,source,'--child',path.join(root,'input.json')],{env:{PATH:'/usr/bin:/bin',HOME:root,TMPDIR:root,MAC_CHROMIUM_TMPDIR:root},stdio:['pipe','pipe','pipe']});
 let result={},stderrBytes=0;child.stderr.on('data',b=>stderrBytes+=b.length);
 const lines=createInterface({input:child.stdout});lines.on('line',line=>{let value;try{value=JSON.parse(line)}catch{return}if(value.event==='drop-proxy'){server.close(()=>child.stdin.write('closed\n'));for(const s of sockets)s.destroy()}if(value.event==='result')result=value.result});
 const timer=setTimeout(()=>child.kill('SIGTERM'),45000);const exitCode=await new Promise(r=>child.once('exit',r));clearTimeout(timer);server.close();for(const s of sockets)s.destroy();
 await new Promise(r=>setTimeout(r,300));
 const alive=[];for(const pid of result.chromePids??[])try{process.kill(pid,0);alive.push(pid)}catch(e){if(e.code!=='ESRCH')alive.push(pid)}
 const tests={positiveCookieControl:result.positiveCookieControl,contextCookieIsolated:result.contextCookieIsolated,contextStorageIsolated:result.contextStorageIsolated,freshContextEmpty:result.freshContextEmpty,proxyPositiveControl:result.proxyPositiveControl,proxyDropFailedClosed:result.proxyDropFailedClosed,scannerPositiveControl:result.scannerPositiveControl,browserVisitorNotPersisted:result.browserVisitorNotPersisted,browserProcessesExited:(result.chromePids?.length??0)>0&&alive.length===0};
 const receipt={tests,result,exitCode,requests,alive,stderrBytes};await writeFile(path.join(base,'browser-security-result.json'),JSON.stringify(receipt,null,2));console.log(JSON.stringify({directory:base,...receipt}));process.exitCode=Object.values(tests).every(v=>v===true)&&exitCode===0?0:1;
}
