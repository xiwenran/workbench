import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MiniMaxVideoSpeech } from './video-minimax-speech.js';
import {execFileSync} from 'node:child_process';
import {resolveVideoTool} from './video-runtime.js';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'video-minimax-'));
  const projectRoot = path.join(root, 'project'); await fs.mkdir(projectRoot);
  const shots = [{ id: 'one', narration: '这是我的声音。', imagePrompt: '' }, { id: 'two', narration: '继续讲解。', imagePrompt: '' }];
  let reads = 0, calls = 0; const requests: any[] = [];
  const speech = new MiniMaxVideoSpeech({ stateRoot: path.join(root, 'state'), voiceId: 'confirmed_test_voice',
    readKey: async () => { reads++; return 'synthetic-private-key'; },
    request: async payload => { calls++; requests.push(payload); return { pcm: Buffer.alloc(32000 * 2, 100), traceId: 'synthetic-trace' }; } });
  return { root, projectRoot, shots, speech, requests, counts: () => ({ reads, calls }) };
}

test('规划不读密钥、不联网；确认绑定文稿、音色、语气与预算', async () => {
  const f = await fixture();
  const quote = await f.speech.quote({ projectRoot: f.projectRoot, shots: f.shots, emotion: 'auto' });
  assert.deepEqual(f.counts(), { reads: 0, calls: 0 }); assert.equal(quote.firstUseFeeRmb, 9.9);
  assert.equal(quote.model, 'speech-2.8-turbo');
  await assert.rejects(f.speech.synthesize({ projectRoot: f.projectRoot, shots: f.shots, quoteId: quote.id, approvedMaxRmb: 0 }), /费用/);
  await assert.rejects(f.speech.synthesize({ projectRoot: f.projectRoot, shots: [{ ...f.shots[0]!, narration: '改过的文稿。' }], quoteId: quote.id, approvedMaxRmb: quote.maxRmb }), /变化/);
  assert.deepEqual(f.counts(), { reads: 0, calls: 0 });
});

test('按实际 PCM 生成字幕；同音色同文稿缓存零调用，语气变化重新确认', async () => {
  const f = await fixture(), input = { projectRoot: f.projectRoot, shots: f.shots, emotion: 'auto' as const };
  const quote = await f.speech.quote(input);
  const result = await f.speech.synthesize({ ...input, quoteId: quote.id, approvedMaxRmb: quote.maxRmb });
  assert.equal(result.duration, 2); assert.deepEqual(result.shotSeconds, [1, 1]);
  assert.deepEqual(result.captions.map(c => [c.start, c.end]), [[0, 1], [1, 2]]);
  assert.equal(f.counts().calls, 2);
  for (const request of f.requests) { assert.equal(request.aigc_watermark, false); assert.equal(request.voice_setting.voice_id, 'confirmed_test_voice'); }
  const cached = await f.speech.quote(input); assert.equal(cached.maxRmb, 0); assert.equal(cached.uncachedPhrases, 0);
  await f.speech.synthesize({ ...input, quoteId: cached.id, approvedMaxRmb: 0 });
  assert.deepEqual(f.counts(), { reads: 1, calls: 2 });
  const calm = await f.speech.quote({ ...input, emotion: 'calm' }); assert.equal(calm.firstUseFeeRmb, 0); assert.equal(calm.uncachedPhrases, 2);
  await assert.rejects(f.speech.synthesize({ ...input, quoteId: quote.id, approvedMaxRmb: quote.maxRmb }), /确认/);
  const receipt = await fs.readFile(result.alignmentPath, 'utf8'); assert.ok(!receipt.includes('synthetic-private-key'));
});

test('超时标记结果未知，后续核对不重发、不切换声音', async () => {
  const f = await fixture(); let calls = 0;
  const speech = new MiniMaxVideoSpeech({ stateRoot: path.join(f.root, 'timeout'), voiceId: 'confirmed_test_voice',
    readKey: async () => 'synthetic-private-key', request: async () => { calls++; throw new Error('network error with synthetic-private-key'); } });
  const quote = await speech.quote(f);
  await assert.rejects(speech.synthesize({ ...f, quoteId: quote.id, approvedMaxRmb: quote.maxRmb }), /结果待核对/);
  await assert.rejects(speech.quote(f), /结果待核对/); assert.equal(calls, 1);
  const run = (await fs.readdir(path.join(f.root, 'timeout', 'runs')))[0]!;
  assert.ok(!(await fs.readFile(path.join(f.root, 'timeout', 'runs', run, 'receipt.json'), 'utf8')).includes('synthetic-private-key'));
});

test('拒绝越界缓存链接及失效确认；不调用钥匙串', async () => {
  const f = await fixture();
  await fs.symlink(f.root, path.join(f.projectRoot, 'speech'));
  await assert.rejects(f.speech.quote(f), /目录/); assert.deepEqual(f.counts(), { reads: 0, calls: 0 });
});

test('报价后丢失缓存必须重新确认，零元报价不能产生付费请求',async()=>{
  const f=await fixture(),q=await f.speech.quote(f);await f.speech.synthesize({...f,quoteId:q.id,approvedMaxRmb:q.maxRmb});
  const cached=await f.speech.quote(f);assert.equal(cached.maxRmb,0);
  const caches=path.join(f.projectRoot,'speech/minimax-cache'),first=(await fs.readdir(caches))[0]!;
  // 模拟外部移动缓存，保留原件。
  await fs.rename(path.join(caches,first,'receipt.json'),path.join(caches,first,'receipt.moved.json'));
  await assert.rejects(f.speech.synthesize({...f,quoteId:cached.id,approvedMaxRmb:0}),/缓存发生变化/);
  assert.equal(f.counts().calls,2);
});

test('正式协议适配以注入的 HTTP 响应实测 MP3 解码，鉴权只发固定域且关闭重定向',async context=>{
  const f=await fixture(),mp3=path.join(f.root,'synthetic.mp3');
  const ffmpeg=await resolveVideoTool('ffmpeg',process.cwd());
  execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','sine=frequency=440:duration=0.3','-ar','32000','-ac','1',mp3]);
  const hex=(await fs.readFile(mp3)).toString('hex');let calls=0;
  context.mock.method(globalThis,'fetch',async(url:Parameters<typeof fetch>[0],options?:RequestInit)=>{
    calls++;assert.equal(url,'https://api.minimax.cn/v1/t2a_v2');assert.equal(options?.redirect,'error');
    const payload=JSON.parse(String(options?.body));assert.equal(payload.voice_setting.voice_id,'confirmed_test_voice');assert.equal(payload.voice_setting.emotion,'calm');assert.equal(payload.aigc_watermark,false);
    return new Response(JSON.stringify({base_resp:{status_code:0},data:{status:2,audio:hex},trace_id:'synthetic-trace'}));
  });
  const speech=new MiniMaxVideoSpeech({stateRoot:path.join(f.root,'adapter-state'),voiceId:'confirmed_test_voice',readKey:async()=>'synthetic-private-key'});
  const input={projectRoot:f.projectRoot,shots:[f.shots[0]!],emotion:'calm' as const},quote=await speech.quote(input);
  const result=await speech.synthesize({...input,quoteId:quote.id,approvedMaxRmb:quote.maxRmb});
  assert.equal(calls,1);assert.ok(result.duration>=.29&&result.duration<=.35);assert.equal(result.captions[0]!.end,result.duration);
  execFileSync(ffmpeg,['-v','error','-xerror','-i',result.audioPath,'-f','null','-']);
});
