// Private addresses and proxy identities are transient; return only aggregate conclusions to logs.
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

const execute=promisify(execFile),host='api.ipify.org',researchPort=17897;
const fail=(code,stage)=>Object.assign(new Error(code),{code,...(stage?{stage}:{})});
const forbiddenType=type=>['direct','compatible','selector','urltest','fallback','loadbalance','relay','pass'].includes(String(type).toLowerCase());
const canonicalAddress=value=>net.isIP(value)===6?new URL('http://['+value+']/').hostname.slice(1,-1):value;

export function dailyProxyPort(settings){
 const values=Object.fromEntries([...settings.matchAll(/^\s*(HTTPSEnable|HTTPSProxy|HTTPSPort|ProxyAutoConfigEnable|ProxyAutoDiscoveryEnable)\s*:\s*(\S+)/gm)].map(m=>[m[1],m[2]]));
 if(values.ProxyAutoConfigEnable==='1'||values.ProxyAutoDiscoveryEnable==='1'||values.HTTPSEnable!=='1'||!['127.0.0.1','localhost','::1'].includes(values.HTTPSProxy))throw fail('daily_egress_unverified');
 const port=Number(values.HTTPSPort);
 if(!Number.isInteger(port)||port<1||port>65535||port===researchPort)throw fail('daily_egress_unverified');
 const exceptions=settings.match(/ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/)?.[1]??'';
 for(const match of exceptions.matchAll(/^\s*\d+\s*:\s*(\S+)/gm)){
  const pattern=match[1].toLowerCase().replace(/\.$/,'');
  const regex=new RegExp('^'+pattern.replace(/[.+^${}()|[\]\\]/g,'\\$&').replace(/\*/g,'.*').replace(/\?/g,'.')+'$');
  if(regex.test(host)||(pattern.startsWith('.')&&host.endsWith(pattern)))throw fail('daily_egress_unverified');
 }
 return port;
}

export function publicAddress(value){
 if(typeof value!=='string')return false;
 if(net.isIP(value)===4){
  const [a,b,c]=value.split('.').map(Number);
  return !(a===0||a===10||a===127||a>=224||(a===100&&b>=64&&b<=127)||(a===169&&b===254)||(a===172&&b>=16&&b<=31)||(a===192&&(b===168||(b===0&&(c===0||c===2))))||(a===198&&(b===18||b===19||(b===51&&c===100)))||(a===203&&b===0&&c===113));
 }
 return net.isIP(value)===6&&/^[23]/i.test(value)&&!/^2001:db8:/i.test(value);
}

function controllerJSON(path,signal){
 return new Promise((resolve,reject)=>{
  const request=http.get({socketPath:`/var/run/clash-verge-service/users/${process.getuid()}/verge-mihomo.sock`,path,signal},response=>{
   let body='';response.setEncoding('utf8');
   response.on('data',chunk=>{body+=chunk;if(body.length>2_000_000)request.destroy(fail('research_route_unverified'))});
   response.on('error',reject);response.on('end',()=>{try{if(response.statusCode!==200)throw fail('research_route_unverified');resolve(JSON.parse(body))}catch{reject(fail('research_route_unverified'))}});
  });
  request.setTimeout(5000,()=>request.destroy(fail('research_route_unverified')));request.on('error',reject);
 });
}

export async function inspectRoute(sourcePort,port,signal,get=path=>controllerJSON(path,signal)){
 let owned=[];
 for(let attempt=0;attempt<5;attempt++){
  const {connections=[]}=await get('/connections');
  owned=connections.filter(c=>String(c.metadata?.sourcePort)===String(sourcePort)&&String(c.metadata?.inboundPort)===String(port)&&c.metadata?.host===host&&String(c.metadata?.destinationPort)==='443');
  if(owned.length)break;
  if(attempt<4)await delay(20,undefined,{signal});
 }
 if(owned.length!==1||!owned[0].chains?.length)throw fail('research_route_unverified','connection_not_registered');
 const connection=owned[0],chains=connection.chains;
 if(port===researchPort){
  const name=connection.metadata.specialProxy;
  if(!name||!chains.includes(name)||chains.some(n=>['DIRECT','COMPATIBLE'].includes(n.toUpperCase())))throw fail('research_route_unverified','dedicated_override_missing');
  const group=await get('/proxies/'+encodeURIComponent(name));
  if(group.type!=='Selector'||!group.now||!group.all?.includes(group.now))throw fail('research_route_unverified','dedicated_group_not_pinned');
  for(const member of group.all){
   const proxy=await get('/proxies/'+encodeURIComponent(member));
   if(typeof proxy.type!=='string'||!proxy.type||forbiddenType(proxy.type))throw fail('research_route_unverified','direct_or_nested_group_option');
  }
 }
 return {leaf:chains[0],forced:port===researchPort};
}

// Conservative static routing: IP/geographic/unknown rules might match, so
// every possible preceding branch must be proxy-only. Never resolve the host
// directly merely to decide whether a DIRECT rule would match it.
export async function inspectBeforeConnect(port,signal,get=path=>controllerJSON(path,signal)){
 const config=await get('/configs');
 if(port!==config['mixed-port']&&port!==config.port&&port!==researchPort)throw fail('daily_egress_unverified','proxy_port_unknown');
 const checked=new Set(),visiting=new Set();
 async function proxyOnly(name){
  if(typeof name!=='string'||!name||visiting.has(name)||checked.size>256)throw fail('daily_egress_unverified','route_structure_unknown');
  if(checked.has(name))return;
  visiting.add(name);
  const proxy=await get('/proxies/'+encodeURIComponent(name)),type=String(proxy.type).toLowerCase();
  if(['selector','urltest','fallback','loadbalance'].includes(type)){
   if(!Array.isArray(proxy.all)||!proxy.all.length)throw fail('daily_egress_unverified','route_structure_unknown');
   for(const member of proxy.all)await proxyOnly(member);
  }else if(!['anytls','reject','rejectdrop'].includes(type))throw fail('daily_egress_unverified',type==='direct'?'daily_route_may_direct':'route_type_unverified');
  visiting.delete(name);checked.add(name);
 }
 if(config.mode==='global')await proxyOnly('GLOBAL');
 else if(config.mode==='rule'){
  const {rules}=await get('/rules');
  if(!Array.isArray(rules))throw fail('daily_egress_unverified','rules_unavailable');
  let terminal=false;
  for(const rule of rules){
   const payload=String(rule.payload??'').toLowerCase();let matches;
   if(rule.type==='Domain')matches=host===payload;
   else if(rule.type==='DomainSuffix')matches=host===payload||host.endsWith('.'+payload);
   else if(rule.type==='DomainKeyword')matches=host.includes(payload);
   else if(rule.type==='Match')matches=true;
   if(matches===false)continue;
   await proxyOnly(rule.proxy);
   if(matches===true){terminal=true;break}
  }
  if(!terminal)throw fail('daily_egress_unverified','final_route_unknown');
 }else throw fail('daily_egress_unverified','routing_mode_unprotected');
 if(port===researchPort)await proxyOnly('研究专用');
 if((await get('/configs')).mode!==config.mode)throw fail('daily_egress_unverified','routing_mode_changed');
 return true;
}

export async function probeExit(port,{signal,inspect=inspectRoute,authorize=inspectBeforeConnect}={}){
 if(!Number.isInteger(port)||port<1||port>65535)throw fail('research_egress_unverified');
 const budget=AbortSignal.any([AbortSignal.timeout(12000),...(signal?[signal]:[])]);
 await authorize(port,budget);
 let route,tunnel;
 const agent=new https.Agent({keepAlive:false});
 agent.createConnection=(_options,callback)=>{
  const request=http.request({host:'127.0.0.1',port,method:'CONNECT',path:host+':443',headers:{Host:host+':443'},signal:budget});
  let called=false;const done=(error,socket)=>{if(called){socket?.destroy();return}called=true;callback(error,socket)};
  request.on('error',error=>done(error));
  request.on('connect',(response,socket,head)=>{
   tunnel=socket;
   if(response.statusCode!==200||head.length){socket.destroy();done(fail('research_egress_unverified'));return}
   const close=()=>socket.destroy();budget.addEventListener('abort',close,{once:true});socket.once('close',()=>budget.removeEventListener('abort',close));
   const sourcePort=socket.localPort,secure=tls.connect({socket,servername:host,rejectUnauthorized:true});
   secure.once('error',error=>done(error));
   // CONNECT can be acknowledged before the upstream connection is registered.
   // Complete verified TLS first; still withhold the HTTP request until route inspection.
   secure.once('secureConnect',()=>inspect(sourcePort,port,budget).then(value=>{
    route=value;if(budget.aborted)throw fail('research_egress_unverified');done(null,secure);
   }).catch(error=>{secure.destroy();done(error)}));
  });request.end();
 };
 try{
  const address=await new Promise((resolve,reject)=>{
   const request=https.get({hostname:host,path:'/?format=json&research='+randomUUID(),agent,signal:budget},response=>{
    let body='';response.setEncoding('utf8');response.on('error',reject);
    response.on('data',chunk=>{body+=chunk;if(body.length>4096)request.destroy(fail('research_egress_unverified'))});
    response.on('end',()=>{try{const value=JSON.parse(body).ip;if(response.statusCode!==200||!publicAddress(value))throw fail('research_egress_unverified');resolve(value)}catch{reject(fail('research_egress_unverified'))}});
   });request.on('error',reject);
  });
  return {address:canonicalAddress(address),route};
 }catch(error){if(error.code==='research_route_unverified')throw error;throw fail('research_egress_unverified')}
 finally{tunnel?.destroy();agent.destroy()}
}

export async function networkPreflight({signal,readSettings=async()=> (await execute('/usr/sbin/scutil',['--proxy'],{signal,timeout:5000})).stdout,probe=probeExit}={}){
 try{
  const settings=await readSettings(),dailyPort=dailyProxyPort(settings),research=[],daily=[],researchRoutes=[],dailyRoutes=[];
  // Establish whether daily comparison is safe before any research traffic.
  for(const [port,rows,routes,count] of [[dailyPort,daily,dailyRoutes,2],[researchPort,research,researchRoutes,3]]){
   for(let i=0;i<count;i++){
    signal?.throwIfAborted();const result=await probe(port,{signal});
    if(!publicAddress(result.address)||!result.route?.leaf||(port===researchPort&&!result.route.forced))throw fail('research_egress_unverified');
    rows.push(canonicalAddress(result.address));routes.push(result.route.leaf);
   }
  }
  if(await readSettings()!==settings)throw fail('daily_egress_unverified');
  if(research.some(ip=>daily.includes(ip))||researchRoutes.some(route=>dailyRoutes.includes(route)))throw fail('research_daily_overlap');
  return {research:[...new Set(research)],daily:[...new Set(daily)],report:{researchReachable:true,differentFromDaily:true,dedicatedRouteVerified:true,researchExitCount:new Set(research).size,dailyExitCount:new Set(daily).size,comparisonScope:'current_observed_samples'}};
 }catch(error){if(signal?.aborted)throw fail('aborted');throw fail(['daily_egress_unverified','research_daily_overlap','research_route_unverified'].includes(error.code)?error.code:'research_egress_unverified',error.stage)}
}

export function verifyBrowserExit(value,evidence){
 if(!publicAddress(value)||!Array.isArray(evidence?.research)||!Array.isArray(evidence?.daily)||!evidence.research.length||!evidence.daily.length)throw fail('research_egress_unverified');
 const address=canonicalAddress(value),research=evidence.research.map(canonicalAddress),daily=evidence.daily.map(canonicalAddress);
 if(daily.includes(address))throw fail('research_daily_overlap');
 if(!research.includes(address)||research.some(ip=>daily.includes(ip)))throw fail('research_egress_unverified');
 return true;
}
