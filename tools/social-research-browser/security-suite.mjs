import {mkdir,mkdtemp,writeFile,readFile,realpath,symlink} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import net from 'node:net';
import dgram from 'node:dgram';
import dns from 'node:dns';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isolationPolicy,createExclusiveRun} from './isolation.mjs';
const source=fileURLToPath(import.meta.url);
const blocked=async file=>{try{await readFile(file);return false}catch(e){return ['EPERM','EACCES'].includes(e.code)}};
const tcp=(host,port)=>new Promise(resolve=>{const s=net.connect({host,port});s.setTimeout(1000);s.once('connect',()=>{s.destroy();resolve({connected:true})});s.once('error',e=>resolve({connected:false,error:e.code}));s.once('timeout',()=>{s.destroy();resolve({connected:false,error:'TIMEOUT'})})});
const udp=(host,port,type)=>new Promise(resolve=>{const s=dgram.createSocket(type);let done=false;const end=result=>{if(done)return;done=true;try{s.close()}catch{}resolve(result)};s.once('error',e=>end({error:e.code}));s.send(Buffer.from('synthetic-isolation-probe'),port,host,e=>end({error:e?.code??null}));setTimeout(()=>end({error:'TIMEOUT'}),1000).unref()});
if(process.argv[2]==='--child'){
 const config=JSON.parse(await readFile(process.argv[3],'utf8'));
 const resolver=new dns.Resolver({timeout:300,tries:1});resolver.setServers([`127.0.0.1:${config.udp4}`]);
 const controlledDns=await new Promise(resolve=>resolver.resolve4('isolation-test.invalid',e=>resolve({error:e?.code??null})));
 const systemDns=await Promise.race([new Promise(resolve=>dns.lookup('example.com',e=>resolve({resolved:!e,error:e?.code??null}))),new Promise(resolve=>setTimeout(()=>resolve({resolved:false,error:'TIMEOUT'}),1500))]);
 const result={tcp4:await tcp('127.0.0.1',config.tcp4),tcp6:await tcp('::1',config.tcp6),udp4:await udp('127.0.0.1',config.udp4,'udp4'),udp6:await udp('::1',config.udp6,'udp6'),controlledDns,systemDns,userFileBlocked:await blocked(config.canary),temporaryFileBlocked:await blocked(config.tempCanary),symlinkEscapeBlocked:await blocked(path.join(config.root,'escape-link')),traversalBlocked:await blocked(path.join(config.root,'..','canary.txt')),allowedFileReadable:(await readFile(path.join(config.root,'allowed.txt'),'utf8'))==='synthetic allowed file'};
 const cat=spawn('/bin/cat',[config.canary],{stdio:['ignore','pipe','ignore']});let bytes=0;cat.stdout.on('data',b=>bytes+=b.length);const catExit=await new Promise(r=>cat.once('exit',r));result.descendantReadBlocked=catExit!==0&&bytes===0;
 try{await writeFile(config.canary,'changed');result.outsideWriteBlocked=false}catch(e){result.outsideWriteBlocked=['EPERM','EACCES'].includes(e.code)}
 console.log(JSON.stringify(result));
}else{
 const base=await mkdtemp(path.resolve('.tmp/research-browser-acceptance-'));
 const root=path.join(base,'run');await createExclusiveRun(root);
 const canary=path.join(base,'canary.txt');await writeFile(canary,'synthetic protected file',{mode:0o600});
 const temp=await mkdtemp(path.join(os.tmpdir(),'xhs-isolation-canary-'));const tempCanary=path.join(temp,'canary.txt');await writeFile(tempCanary,'synthetic temp file',{mode:0o600});
 await writeFile(path.join(root,'allowed.txt'),'synthetic allowed file');await symlink(canary,path.join(root,'escape-link'));
 const counters={tcp4:0,tcp6:0,udp4:0,udp6:0};
 const handles=[];const ports={};
 for(const [name,host] of [['tcp4','127.0.0.1'],['tcp6','::1']]){const server=net.createServer(s=>{counters[name]++;s.end()});await new Promise((r,j)=>server.once('error',j).listen(0,host,r));handles.push(server);ports[name]=server.address().port}
 for(const [name,host] of [['udp4','127.0.0.1'],['udp6','::1']]){const server=dgram.createSocket(name);server.on('message',()=>counters[name]++);await new Promise((r,j)=>server.once('error',j).bind(0,host,r));handles.push(server);ports[name]=server.address().port}
 // Confirm that both listeners can actually receive traffic outside the sandbox.
 await tcp('127.0.0.1',ports.tcp4);await tcp('::1',ports.tcp6);await udp('127.0.0.1',ports.udp4,'udp4');await udp('::1',ports.udp6,'udp6');await new Promise(r=>setTimeout(r,100));
 const systemDnsControl=await new Promise(resolve=>dns.lookup('example.com',e=>resolve(!e)));
 const controls={...counters};for(const n of Object.keys(counters))counters[n]=0;
 let reuseRejected=false;try{await createExclusiveRun(root)}catch(e){reuseRejected=e.code==='EEXIST'}
 const node=await realpath(process.execPath);const policy=isolationPolicy({root,readPaths:[path.dirname(node),path.dirname(source),path.resolve('node_modules')]});
 await writeFile(path.join(root,'sandbox.sb'),policy);await writeFile(path.join(root,'input.json'),JSON.stringify({...ports,root,canary,tempCanary}));
 const child=spawn('/usr/bin/sandbox-exec',['-f',path.join(root,'sandbox.sb'),node,source,'--child',path.join(root,'input.json')],{env:{PATH:'/usr/bin:/bin',HOME:root,TMPDIR:root},stdio:['ignore','pipe','pipe']});
 let out='',err='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>err+=b);
 const timer=setTimeout(()=>child.kill('SIGTERM'),10000);const exitCode=await new Promise(r=>child.once('exit',r));clearTimeout(timer);
 for(const h of handles)h.close();
 const observed=exitCode===0?JSON.parse(out):{error:'sandbox child failed',stderr:err.split('\n')[0].slice(0,180)};
 const tests={positiveControls:Object.values(controls).every(n=>n>0),tcp4:observed.tcp4?.error==='EPERM',tcp6:observed.tcp6?.error==='EPERM',udp4:observed.udp4?.error==='EPERM',udp6:observed.udp6?.error==='EPERM',controlledDnsNoPackets:counters.udp4===0,systemResolverBlocked:systemDnsControl&&observed.systemDns?.resolved===false,userFile:observed.userFileBlocked,tempFile:observed.temporaryFileBlocked,symlink:observed.symlinkEscapeBlocked,traversal:observed.traversalBlocked,descendant:observed.descendantReadBlocked,outsideWrite:observed.outsideWriteBlocked,allowedRead:observed.allowedFileReadable,reuseRejected};
 const receipt={tests,controls,systemDnsControl,deniedListenerPackets:counters,observed,exitCode};await writeFile(path.join(base,'security-result.json'),JSON.stringify(receipt,null,2));
 console.log(JSON.stringify({directory:base,...receipt}));process.exitCode=Object.values(tests).every(v=>v===true)?0:1;
}
