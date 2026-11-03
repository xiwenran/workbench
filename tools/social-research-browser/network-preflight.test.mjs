import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {dailyProxyPort,publicAddress,networkPreflight,verifyBrowserExit,probeExit,inspectRoute,inspectBeforeConnect} from './network-preflight.mjs';

const settings='HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7897\nProxyAutoConfigEnable : 0\n';
const fixture=()=>({readSettings:async()=>settings,probe:async port=>({address:port===17897?'8.8.8.8':'1.1.1.1',route:{leaf:port===17897?'research-fixture':'daily-fixture',forced:port===17897}})});
test('日用路径必须可复现，未知路径不尝试默认直连',()=>{
 assert.equal(dailyProxyPort(settings),7897);
 for(const value of ['',settings.replace('7897','17897'),settings.replace('127.0.0.1','remote.invalid'),settings.replace('HTTPSEnable : 1','HTTPSEnable : 0'),settings.replace('ProxyAutoConfigEnable : 0','ProxyAutoConfigEnable : 1'),settings+'ExceptionsList : <array> {\n0 : *.ipify.org\n}'])assert.throws(()=>dailyProxyPort(value),/daily_egress_unverified/);
});
test('内网、测试地址和非地址不被当成已核验公网出口',()=>{
 for(const value of ['127.0.0.1','10.0.0.1','100.64.0.1','192.0.2.1','203.0.113.1','::1','::ffff:8.8.8.8','2001:db8::1','invalid'])assert.equal(publicAddress(value),false);
 assert.equal(publicAddress('8.8.8.8'),true);assert.equal(publicAddress('2606:4700:4700::1111'),true);
});
test('每次采集重新比较，持久化报告仅含结论和数量',async()=>{
 const f=fixture(),ports=[];const probe=f.probe;
 f.probe=async port=>{ports.push(port);return probe(port)};
 const result=await networkPreflight(f);
 assert.deepEqual(ports,[7897,7897,17897,17897,17897]);
 assert.equal(result.report.differentFromDaily,true);
 assert.equal(JSON.stringify(result.report).includes(result.research[0]),false);
 assert.equal(JSON.stringify(result.report).includes('research-fixture'),false);
 assert.equal(verifyBrowserExit(result.research[0],result),true);
});
test('任意已测出口或实际节点重合立即停止',async()=>{
 for(const same of ['address','leaf']){
  const f=fixture(),probe=f.probe;f.probe=async port=>{const row=await probe(port);if(same==='address')row.address='8.8.8.8';else row.route.leaf='shared';return row};
  await assert.rejects(networkPreflight(f),/research_daily_overlap/);
 }
});
test('某次探测失败、不具备强制研究路由或设置漂移均停止且不泄露错误内容',async()=>{
 const broken=fixture();let calls=0;broken.probe=async()=>{calls++;throw Error('private fixture should never escape')};
 await assert.rejects(networkPreflight(broken),/^Error: research_egress_unverified$/);assert.equal(calls,1);
 const route=fixture();route.probe=async()=>({address:'8.8.8.8',route:{leaf:'fixture',forced:false}});await assert.rejects(networkPreflight(route),/research_egress_unverified/);
 const changed=fixture();let reads=0;changed.readSettings=async()=>settings+(reads++?'changed':'');await assert.rejects(networkPreflight(changed),/daily_egress_unverified/);
});
test('浏览器出口与本轮核验不符、重合或证据缺失时不进入平台',()=>{
 for(const [ip,evidence,code] of [['1.1.1.1',{research:['8.8.8.8'],daily:['1.1.1.1']},'research_daily_overlap'],['9.9.9.9',{research:['8.8.8.8'],daily:['1.1.1.1']},'research_egress_unverified'],['8.8.8.8',{},'research_egress_unverified']])assert.throws(()=>verifyBrowserExit(ip,evidence),new RegExp(code));
});
test('中止发生在前检时不继续探测',async()=>{
 const signal=AbortSignal.abort();let probes=0;await assert.rejects(networkPreflight({...fixture(),signal,probe:async()=>{probes++}}),/aborted/);assert.equal(probes,0);
});
test('IPv6 不同文本写法仍判定为同一出口',async()=>{
 const f=fixture();f.probe=async port=>({address:port===17897?'2606:4700:4700::1111':'2606:4700:4700:0:0:0:0:1111',route:{leaf:String(port),forced:port===17897}});
 await assert.rejects(networkPreflight(f),/research_daily_overlap/);
 assert.throws(()=>verifyBrowserExit('2606:4700:4700::1111',{research:['8.8.8.8'],daily:['2606:4700:4700:0:0:0:0:1111']}),/research_daily_overlap/);
});
test('普通代理即使可连接也在 CONNECT 前拒绝，不向代理发送任何字节',async()=>{
 let connections=0,inspected=false;
 const listener=net.createServer(socket=>{connections++;socket.destroy()});
 await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));
 try{
  await assert.rejects(probeExit(listener.address().port,{authorize:async()=>{throw Object.assign(Error('daily_egress_unverified'),{code:'daily_egress_unverified'})},inspect:async()=>{inspected=true}}),error=>error.code==='daily_egress_unverified');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(connections,0);assert.equal(inspected,false);
 }finally{await new Promise(resolve=>listener.close(resolve))}
});
test('前连路由检查拒绝可能直连的地址规则，精确代理规则可安全先匹配',async()=>{
 const rules=[{type:'GeoIP',payload:'CN',proxy:'DIRECT'},{type:'Match',proxy:'daily'}];
 const get=async p=>p==='/configs'?{mode:'rule','mixed-port':7897}:p==='/rules'?{rules}:p==='/proxies/DIRECT'?{type:'Direct'}:p==='/proxies/daily'?{type:'Selector',all:['leaf']}:{type:'AnyTLS'};
 await assert.rejects(inspectBeforeConnect(7897,undefined,get),e=>e.stage==='daily_route_may_direct');
 rules.unshift({type:'Domain',payload:'api.ipify.org',proxy:'daily'});
 assert.equal(await inspectBeforeConnect(7897,undefined,get),true);
 await assert.rejects(inspectBeforeConnect(7897,undefined,p=>p==='/configs'?{mode:'direct','mixed-port':7897}:get(p)),e=>e.stage==='routing_mode_unprotected');
 await assert.rejects(inspectBeforeConnect(7897,undefined,p=>p==='/proxies/daily'?{type:'Selector',all:['leaf','DIRECT']}:get(p)),e=>e.stage==='daily_route_may_direct');
 await assert.rejects(inspectBeforeConnect(7897,undefined,p=>p==='/proxies/daily'?{type:'Selector',all:['daily']}:get(p)),e=>e.stage==='route_structure_unknown');
 await assert.rejects(inspectBeforeConnect(7897,undefined,p=>p==='/proxies/leaf'?{type:'Unknown'}:get(p)),e=>e.stage==='route_type_unverified');
});
test('仅核对本次连接，研究组包含直连或未固定路由时停止',async()=>{
 const connection={metadata:{sourcePort:'32123',inboundPort:'17897',host:'api.ipify.org',destinationPort:'443',specialProxy:'research'},chains:['leaf','research']};
 const get=async path=>path==='/connections'?{connections:[connection]}:path==='/proxies/research'?{type:'Selector',now:'leaf',all:['leaf']}:{type:'AnyTLS'};
 assert.deepEqual(await inspectRoute(32123,17897,undefined,get),{leaf:'leaf',forced:true});
 await assert.rejects(inspectRoute(32124,17897,undefined,get),/research_route_unverified/);
 await assert.rejects(inspectRoute(32123,17897,undefined,async path=>path==='/proxies/leaf'?{type:'Direct'}:get(path)),/research_route_unverified/);
 connection.metadata.specialProxy='';await assert.rejects(inspectRoute(32123,17897,undefined,get),/research_route_unverified/);
});
test('CONNECT 后控制器登记稍晚只查询同一连接，不重发网络请求',async()=>{
 let reads=0;
 const get=async path=>path==='/connections'?{connections:++reads===1?[]:[{metadata:{sourcePort:'32123',inboundPort:'17897',host:'api.ipify.org',destinationPort:'443',specialProxy:'research'},chains:['leaf','research']}]}:path==='/proxies/research'?{type:'Selector',now:'leaf',all:['leaf']}:{type:'AnyTLS'};
 assert.equal((await inspectRoute(32123,17897,undefined,get)).forced,true);assert.equal(reads,2);
});
