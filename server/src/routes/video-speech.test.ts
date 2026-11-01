import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { withLocalHttp } from '../test-http.js';
import { createVideosRouter } from './videos.js';
import { VideoWorkspaceService } from '../../../packages/core/src/video-workspace.js';
import { MiniMaxVideoSpeech } from '../../../packages/core/src/video-minimax-speech.js';

test('本人配音真实服务路径：未确认不取密钥，确认后登记音频与实测字幕，缓存复用',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'voice-service-'));let calls=0,reads=0;
  const speech=new MiniMaxVideoSpeech({stateRoot:path.join(root,'state'),voiceId:'confirmed_test_voice',readKey:async()=>{reads++;return 'synthetic-key';},
    request:async()=>{calls++;return {pcm:Buffer.alloc(64000,100)};}});
  const service=new VideoWorkspaceService({getProject:async()=>({path:root}),speech});
  const app=withLocalHttp(new Hono(),3723);app.route('/api',createVideosRouter(service,{port:3723,sessionToken:'synthetic-session'}));
  const post=(suffix:string,data:unknown)=>app.request('http://127.0.0.1:3723/api/videos'+suffix,{method:'POST',headers:{'Content-Type':'application/json','x-tuyan-session':'synthetic-session'},body:JSON.stringify(data)});
  try{
    let d=await service.create('p',{title:'本人配音',template:'handdraw'});
    d=await service.update('p',d.id,{revision:d.revision,shots:[{id:randomUUID(),narration:'这是我的声音。',imagePrompt:'测试'}]});
    const noApproval=await post(`/${d.id}/voice`,{projectId:'p',revision:d.revision});assert.equal(noApproval.status,400);assert.equal(reads,0);
    const response=await post(`/${d.id}/voice/quote`,{projectId:'p',revision:d.revision,emotion:'auto'});assert.equal(response.status,200);
    const quote=await response.json();assert.equal(calls,0);assert.equal(reads,0);
    const bad=await post(`/${d.id}/voice`,{projectId:'p',revision:d.revision,confirmation:{quoteId:quote.id,approvedMaxRmb:0,emotion:'fake'}});assert.equal(bad.status,400);
    const started=await post(`/${d.id}/voice`,{projectId:'p',revision:d.revision,confirmation:{quoteId:quote.id,approvedMaxRmb:quote.maxRmb,emotion:'auto'}});assert.equal(started.status,200);
    await service.idle();d=await service.get('p',d.id);
    assert.equal(d.status,'ready');assert.equal(d.error,undefined);assert.equal(calls,1);assert.equal(reads,1);
    assert.deepEqual(d.captions,[{start:0,end:1,text:'这是我的声音。'}]);assert.equal(d.shots[0]!.seconds,1);assert.ok(d.audioAssetId);
    const cached=await service.voiceQuote('p',d.id,d.revision);assert.equal(cached.maxRmb,0);
    await service.voice('p',d.id,d.revision,{quoteId:cached.id,approvedMaxRmb:0,emotion:'auto'});await service.idle();assert.equal(calls,1);assert.equal(reads,1);
  }finally{await service.dispose();}
});
