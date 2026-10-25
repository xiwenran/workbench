import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {withLocalHttp} from '../test-http.js';
import {KnowledgeLibrary} from '../../../packages/core/src/knowledge-library.js';
import {KnowledgeRadarService} from '../../../packages/core/src/knowledge-radar-service.js';
import {createKnowledgeRouter} from './knowledge.js';
test('雷达HTTP保留本机会话门禁、严格参数与宿主来源对象交接',async()=>{
 const base=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'radar-route-'))),root=path.join(base,'vault');await fs.mkdir(root);const library=new KnowledgeLibrary(path.join(base,'app'));await library.register({root,allowedDirectories:['.'],readonly:true,enabled:true});let reads=0,handoffs=0;
 const radar=new KnowledgeRadarService(library,path.join(base,'app'),{snapshotSource:async(_projectId,source)=>{handoffs++;assert.equal(source.body,'这是一份完整的公开资料正文，用于验证真实宿主来源对象通过收件交接，不接受客户端伪造。');return {id:'receipt',source} as never;}},async url=>{reads++;return url.includes('feed.test')?{url,body:'<rss><channel><item><link>https://source.test/article</link></item></channel></rss>',contentType:'application/rss+xml'}:{url,body:'这是一份完整的公开资料正文，用于验证真实宿主来源对象通过收件交接，不接受客户端伪造。',contentType:'text/plain'};});
 const app=createKnowledgeRouter(library,{port:1234,sessionToken:'fixture'},undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,radar);withLocalHttp(app,1234);
 const headers={cookie:'tuyan_session_1234=fixture','content-type':'application/json'},post=(action:string,body:unknown)=>app.request(`http://localhost/knowledge/radar/${action}`,{method:action==='config'?'PUT':'POST',headers,body:JSON.stringify(body)});
 assert.equal((await app.request('http://localhost/knowledge/radar/scan',{method:'POST',body:'{}'})).status,401);const status=await (await app.request('http://localhost/knowledge/radar/status',{headers})).json();
 assert.equal((await post('config',{expectedScope:status.scope,config:{subscriptions:['https://feed.test/rss'],publicKeywords:[],relatedPaths:[],searchProvider:null}})).status,200);const configured=await radar.status();assert.equal(reads,0);
 assert.equal((await post('scan',{expectedScope:configured.scope,expectedConfigSha256:configured.configSha256,source:{body:'伪造'}})).status,400);assert.equal(reads,0);const run=await (await post('scan',{expectedScope:configured.scope,expectedConfigSha256:configured.configSha256})).json();assert.equal(reads,2);
 const input={projectId:'p',runId:run.id,itemId:run.items[0].id};assert.equal((await post('handoff',{...input,source:{body:'伪造',sha256:'假'}})).status,400);assert.equal(handoffs,0);assert.equal((await post('handoff',input)).status,200);assert.equal(handoffs,1);assert.equal((await post('handoff',input)).status,200);assert.equal(handoffs,1);
});
