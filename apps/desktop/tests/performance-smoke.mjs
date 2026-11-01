// Run with: node apps/desktop/tests/performance-smoke.mjs
// This builds only the diagnostics module and runs isolated Electron, never the business service.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
const root=path.resolve('.tmp/perf-logging-20261101/worker/qa/logs');
const here=fileURLToPath(import.meta.url);
async function run(){
await fs.mkdir(root,{recursive:true});
if(!process.versions.electron){
 const {build}=await import('esbuild');
 await build({entryPoints:['apps/desktop/src/performance-diagnostics.ts','apps/desktop/src/performance-sampler.ts'],outdir:root,bundle:true,platform:'node',format:'esm',outExtension:{'.js':'.mjs'}});
 const electron=(await import('electron')).default;
 const execute=async phase=>{
   try{
     const {stdout,stderr}=await promisify(execFile)(electron,[here,`--perf-phase=${phase}`],{timeout:30000,maxBuffer:256*1024,env:{...process.env,ELECTRON_RUN_AS_NODE:''}});
     await fs.writeFile(path.join(root,`smoke-${phase}-stdout.txt`),stdout);
     await fs.writeFile(path.join(root,`smoke-${phase}-stderr.txt`),stderr);
     return stdout;
   }catch(error){
     await fs.writeFile(path.join(root,`smoke-${phase}-stdout.txt`),String(error.stdout??''));
     await fs.writeFile(path.join(root,`smoke-${phase}-stderr.txt`),String(error.stderr??''));
     throw error;
   }
 };
 console.log(await execute('primary'));console.log(await execute('takeover'));
}else{
 const {app,BrowserWindow,utilityProcess}=(await import('electron')).default;
 const {PerformanceDiagnostics}=await import(path.join(root,'performance-diagnostics.mjs'));
 const {PerformanceSampler}=await import(path.join(root,'performance-sampler.mjs'));
 const phase=process.argv.find(v=>v.startsWith('--perf-phase='))?.split('=')[1]??'primary';
 const stage=value=>console.log(JSON.stringify({smokeStage:value,phase}));stage('entered');
 const profile=path.join(root,'smoke-profile');await fs.mkdir(profile,{recursive:true});app.setPath('userData',profile);
 const log=new PerformanceDiagnostics(path.join(root,'smoke-performance'),{version:'1.1.0',platform:process.platform},Date.now,category=>console.log(JSON.stringify({warning:category})),()=>app.requestSingleInstanceLock());
 await app.whenReady();stage('ready');await log.start();const owner=app.hasSingleInstanceLock();stage('lease-checked');
 if(phase==='contender'){
   if(owner)throw new Error('contender unexpectedly owns writer');
   await new Promise(resolve=>setTimeout(resolve,150));
   const receipt={phase,writer:owner,continuedAfterFalse:true};await fs.writeFile(path.join(root,'smoke-contender.json'),JSON.stringify(receipt,null,2));console.log(JSON.stringify(receipt));await log.close();app.quit();
 }else{
   if(!owner)throw new Error('isolated primary/takeover did not acquire writer');
   const win=new BrowserWindow({show:false,webPreferences:{sandbox:true}});await win.loadURL('data:text/html,<title>Performance smoke</title><p>isolated</p>');
   stage('renderer-ready');
   const utilitySource=path.join(root,'smoke-utility.mjs');await fs.writeFile(utilitySource,'setInterval(()=>{},1000);');
   const utility=utilityProcess.fork(utilitySource,[],{stdio:'pipe'});
   await new Promise(resolve=>utility.once('spawn',resolve));
   stage('utility-ready');
   const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:'ignore'});
   await new Promise(resolve=>child.once('spawn',resolve));
   stage('child-ready');
   const sampler=new PerformanceSampler(log,()=>app.getAppMetrics());
   const id=(await import('node:crypto')).randomUUID();sampler.receive({type:'performance',action:'register',role:'codex',id,pid:child.pid,spawned:Date.now()},process.pid);
   const baselineAt=performance.now();const baseline=app.getAppMetrics();const baselineMs=performance.now()-baselineAt;
   const sampleAt=performance.now();await sampler.tick();const sampleMs=performance.now()-sampleAt;sampler.stop();
   stage('sampled');
   let contender;
   if(phase==='primary'){
     contender=await promisify(execFile)(process.execPath,[here,'--perf-phase=contender'],{timeout:15000,maxBuffer:32768,env:{...process.env,ELECTRON_RUN_AS_NODE:''}});
   }
   const writeAt=performance.now();await log.close();const flushMs=performance.now()-writeAt;
   stage('flushed');
   const names=(await fs.readdir(log.directory)).filter(n=>n.endsWith('.jsonl'));let bytes=0;const records=[];
   for(const name of names){const text=await fs.readFile(path.join(log.directory,name),'utf8');bytes+=Buffer.byteLength(text);records.push(...text.trim().split('\n').filter(Boolean).map(l=>JSON.parse(l)));}
   const samples=records.filter(v=>v.runId===log.runId&&v.kind==='sample').flatMap(v=>v.processes);
   const roles=[...new Set(samples.map(v=>v.role))];
   if(!['main','renderer','utility'].every(role=>roles.includes(role)))throw Object.assign(new Error('smoke coverage'),{smokeCode:'missing-electron-coverage'});
   if(!samples.some(v=>v.role==='codex'&&v.status==='available'))throw Object.assign(new Error('smoke coverage'),{smokeCode:'missing-registered-child-coverage'});
   const receipt={phase,writer:owner,baselineMs,sampleMs,flushMs,bytes,flushes:1,baselineProcesses:baseline.length,roles,registeredChildAvailable:true,contender:contender?JSON.parse(await fs.readFile(path.join(root,'smoke-contender.json'),'utf8')):undefined};
   await fs.writeFile(path.join(root,`smoke-${phase}.json`),JSON.stringify(receipt,null,2));console.log(JSON.stringify(receipt));
   child.kill();utility.kill();win.destroy();app.quit();
 }
}
}
void run().catch(async error=>{
 const fixed=['missing-electron-coverage','missing-registered-child-coverage'];
 console.error(JSON.stringify({smokeFailure:fixed.includes(error?.smokeCode)?error.smokeCode:error?.killed?'timeout':'execution-failed'}));
 if(process.versions.electron){const {app}=(await import('electron')).default;app.exit(1);}
 else process.exitCode=1;
});
