import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {normalizeWords,Narration} from './narration.mjs';
const sub=[{timestamped_words:[{word:'你好',time_begin:100,time_end:800}]}];
test('词级计时按实际毫秒换算并同步本地变速',()=>{
 assert.deepEqual(normalizeWords(sub,'你好',1,1.25),[{id:'w1',text:'你好',start:.08,end:.64}]);
 for(const args of [[[{text:'你好',time_begin:0,time_end:800}],'你好',1,1],[sub,'改稿',1,1],[sub,'你好',.5,1],[sub,'你好',1,0]])assert.throws(()=>normalizeWords(...args));
});
test('报价和授权不足不取密钥，不发平台请求',async()=>{
 const state=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'narration-quote-')));let keys=0,calls=0;
 const s=new Narration({stateRoot:state,voiceId:'test-voice',readKey:async()=>{keys++;return 'test';},request:async()=>{calls++;throw Error('must not call');},mediaTools:async()=>({})});
 const q=await s.quote('你好',1);assert.ok(q.firstUseFeeRmb>0);assert.equal(keys,0);
 await assert.rejects(s.generate({text:'你好',output:path.join(state,'out'),quoteHash:q.quoteHash,approvedMaxRmb:0,tempo:1}),/批准上限/);
 assert.equal(keys,0);assert.equal(calls,0);
});
test('请求结果未知后留下真实状态，下一次不会再次请求',async()=>{
 const state=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'narration-unknown-')));let calls=0;
 const s=new Narration({stateRoot:state,voiceId:'test-voice',readKey:async()=>'test',request:async()=>{calls++;throw Error('network cut');},mediaTools:async()=>({})});const q=await s.quote('你好',1);
 await assert.rejects(s.generate({text:'你好',output:path.join(state,'one'),quoteHash:q.quoteHash,approvedMaxRmb:q.maxRmb,tempo:1}),/结果待核对/);
 assert.equal((await s.status()).pending[0].status,'unknown');
 await assert.rejects(s.generate({text:'你好',output:path.join(state,'two'),quoteHash:q.quoteHash,approvedMaxRmb:q.maxRmb,tempo:1}),/结果未知/);assert.equal(calls,1);
});

test('整篇结果先保存，成功缓存经摘要复用时不再请求平台',async()=>{
 const state=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'narration-cache-')));let calls=0,keys=0;
 const s=new Narration({stateRoot:state,voiceId:'test-voice',readKey:async()=>{keys++;return 'test';},request:async()=>{calls++;return{audio:Buffer.from('test audio fixture'),subtitleUrl:'mock',traceId:'mock-trace'};},downloadSubtitle:async()=>sub,mediaTools:async()=>({duration:async p=>p.endsWith('.wav')?.8:1,convert:async(a,b)=>fs.copyFile(a,b)})});
 const q=await s.quote('你好',1.25);const first=await s.generate({text:'你好',tempo:1.25,output:path.join(state,'one'),quoteHash:q.quoteHash,approvedMaxRmb:q.maxRmb});assert.equal(first.words.source,'official-timestamped_words');
 const cached=await s.quote('你好',1.25);assert.equal(cached.cached,true);assert.equal(cached.maxRmb,0);
 await s.generate({text:'你好',tempo:1.25,output:path.join(state,'two'),quoteHash:cached.quoteHash,approvedMaxRmb:0});assert.equal(calls,1);assert.equal(keys,1);
 assert.equal((await fs.readFile(path.join(state,'one/receipt.json'),'utf8')).includes('test-voice'),false);
});

test('音频落盘但字幕拉取失败时自动降级本地词级对齐且不落 unknown',async()=>{
 const state=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'narration-fallback-')));
 const fbSub={source:'local-mlx-whisper',subtitles:[{timestamped_words:[{word:'泥好',time_begin:100,time_end:800}]}]};
 const s=new Narration({stateRoot:state,voiceId:'test-voice',readKey:async()=>'test',request:async()=>({audio:Buffer.from('audio-ok'),subtitleUrl:'https://bad.example/sub.json',traceId:'tr-fb'}),downloadSubtitle:async()=>{throw Error('subtitle timeout');},fallbackSubtitle:async()=>fbSub,mediaTools:async()=>({duration:async p=>p.endsWith('.wav')?.8:1,convert:async(a,b)=>fs.copyFile(a,b)})});
 const q=await s.quote('你好',1.25);
 const r=await s.generate({text:'你好',tempo:1.25,output:path.join(state,'out'),quoteHash:q.quoteHash,approvedMaxRmb:q.maxRmb});
 assert.equal(r.words.source,'local-mlx-whisper');
 assert.equal((await s.status()).ready,true);
});

test('音频已落盘但双字幕均失败时记为 subtitle_failed，不落 unknown 且不锁死后续任务',async()=>{
 const state=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'narration-subfail-')));
 const s=new Narration({stateRoot:state,voiceId:'test-voice',readKey:async()=>'test',request:async()=>({audio:Buffer.from('audio-saved-ok'),subtitleUrl:'https://bad.example/sub.json',traceId:'tr-sf'}),downloadSubtitle:async()=>{throw Error('remote sub failed');},fallbackSubtitle:async()=>{throw Error('local whisper failed');},mediaTools:async()=>({duration:async()=>1,convert:async(a,b)=>fs.copyFile(a,b)})});
 const q=await s.quote('你好',1.25);
 await assert.rejects(s.generate({text:'你好',tempo:1.25,output:path.join(state,'out'),quoteHash:q.quoteHash,approvedMaxRmb:q.maxRmb}),/音频已成功保存.*未锁死后续任务/);
 const st=await s.status();
 assert.equal(st.ready,true);
 assert.equal(st.pending.length,0);
 const runs=await fs.readdir(path.join(state,'runs'));
 const rec=JSON.parse(await fs.readFile(path.join(state,'runs',runs[0],'receipt.json'),'utf8'));
 assert.equal(rec.status,'subtitle_failed');
 assert.ok(rec.audioSha256);
});
