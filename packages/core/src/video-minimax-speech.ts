import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { VideoCaption, VideoShot, VideoVoiceEmotion, VideoVoiceQuote } from './video-types.js';
export type { VideoVoiceEmotion, VideoVoiceQuote } from './video-types.js';
import { splitVideoSpeech } from './video-speech.js';
import { resolveVideoTool } from './video-runtime.js';

const execute = promisify(execFile), rate = 32000;
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
// 已由本人试听确认的非秘密音色标识；密钥仍只在系统钥匙串中。
export const PERSONAL_TURBO_VOICE = 'xili_preview_a2a50a63989d4c88_turbo';
interface Input { projectRoot: string; shots: VideoShot[]; emotion?: VideoVoiceEmotion }
interface Clip { text: string; key: string; directory: string; cached: boolean }
interface Prepared { inputHash: string; root: string; shots: Clip[][]; quote: VideoVoiceQuote }
interface Options {
  stateRoot: string; runtimeRoot?: string; voiceId?: string;
  readKey?: () => Promise<string>;
  request?: (payload: any, key: string, signal?: AbortSignal) => Promise<{ pcm: Buffer; traceId?: string }>;
}

async function directory(root: string, relative = '') {
  await fs.mkdir(root, { recursive: true });
  if ((await fs.lstat(root)).isSymbolicLink()) throw new Error('配音目录不能是链接。');
  let current = await fs.realpath(root);
  for (const part of relative.split('/').filter(Boolean)) {
    current = path.join(current, part);
    await fs.mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const stat = await fs.lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('配音目录不能是链接。');
  }
  return current;
}
async function readJson(file: string): Promise<any | undefined> {
  try {
    if (!(await fs.lstat(file)).isFile() || (await fs.lstat(file)).isSymbolicLink()) throw new Error('配音记录文件无效。');
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
async function atomicJson(file: string, value: unknown) {
  const temp = path.join(path.dirname(file), randomUUID()+'.tmp');
  await fs.writeFile(temp, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 });
  await fs.rename(temp, file);
}
async function cached(clip: Clip): Promise<Buffer | undefined> {
  if (await fs.realpath(clip.directory)!==clip.directory) throw new Error('配音缓存目录不能重定向。');
  const receipt = await readJson(path.join(clip.directory, 'receipt.json'));
  if (!receipt) return undefined;
  const file = path.join(clip.directory, 'voice.pcm');
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('配音缓存无效，请核对原文件。');
  const pcm = await fs.readFile(file);
  if (receipt.key !== clip.key || receipt.sha256 !== sha(pcm) || !pcm.length || pcm.length % 2 || pcm.length > rate*2*120)
    throw new Error('配音缓存校验失败，请核对原文件。');
  return pcm;
}
async function readMiniMaxKey() {
  if (process.platform !== 'darwin') throw new Error('本人音色尚未在这台电脑连接，请先导入旁白。');
  try {
    const result = await execute('/usr/bin/security', ['find-generic-password', '-s', 'com.xili.minimax.voice', '-a', 'default', '-w'], { timeout: 60000, maxBuffer: 65536 });
    if (!result.stdout.trim()) throw new Error('empty');
    return result.stdout.trim();
  } catch { throw new Error('无法取用本人音色的密钥，请核对系统钥匙串授权。'); }
}
function wav(pcm: Buffer) {
  const b = Buffer.alloc(44); b.write('RIFF'); b.writeUInt32LE(pcm.length+36,4); b.write('WAVEfmt ',8);
  b.writeUInt32LE(16,16); b.writeUInt16LE(1,20); b.writeUInt16LE(1,22); b.writeUInt32LE(rate,24);
  b.writeUInt32LE(rate*2,28); b.writeUInt16LE(2,32); b.writeUInt16LE(16,34); b.write('data',36); b.writeUInt32LE(pcm.length,40);
  return Buffer.concat([b,pcm]);
}

/** 规划不读取密钥；只有与文稿绑定且明确确认的报价才能发起合成。 */
export class MiniMaxVideoSpeech {
  #quotes = new Map<string, Prepared>();
  #active = false;
  readonly voiceId: string;
  constructor(readonly options: Options) {
    this.voiceId = options.voiceId ?? PERSONAL_TURBO_VOICE;
    if (!/^[A-Za-z][A-Za-z0-9_-]{6,254}[A-Za-z0-9]$/.test(this.voiceId)) throw new Error('本人音色配置无效。');
  }
  async #state() { return directory(this.options.stateRoot); }
  async assertSettled() {
    const runs = await directory(await this.#state(), 'runs');
    for (const entry of await fs.readdir(runs, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error('配音任务目录无效。');
      if (!entry.isDirectory()) continue;
      const receipt = await readJson(path.join(runs, entry.name, 'receipt.json'));
      if (receipt && receipt.voiceId === this.voiceId && ['request_inflight', 'unknown'].includes(receipt.status))
        throw new Error('上一笔配音结果待核对，请先查看平台记录；没有重新提交。');
    }
  }
  #hash(input: Input) { return sha(JSON.stringify([this.voiceId, input.emotion ?? 'auto', input.shots.map(s => [s.id,s.narration])])); }
  async quote(input: Input): Promise<VideoVoiceQuote> {
    if (this.#active) throw new Error('本人音色正在生成，请等待当前任务。');
    const emotion = input.emotion ?? 'auto';
    if (!['auto','calm'].includes(emotion) || !Array.isArray(input.shots) || !input.shots.length || input.shots.some(s => !s.narration?.trim())) throw new Error('配音文稿或语气无效。');
    if (input.shots.reduce((n,s) => n+s.narration.length,0)>20000) throw new Error('本次配音文稿超过两万字符，请分批制作。');
    await this.assertSettled();
    const root = await fs.realpath(input.projectRoot), shots: Clip[][] = [];
    for (const shot of input.shots) {
      const clips: Clip[] = [];
      for (const text of splitVideoSpeech(shot.narration)) {
        const key = sha(JSON.stringify(['minimax-pcm32k-v1',this.voiceId,emotion,text,1,0,false]));
        const dir = await directory(root, `speech/minimax-cache/${key}`);
        const clip: Clip = { text, key, directory: dir, cached: false }; clip.cached = !!await cached(clip); clips.push(clip);
      }
      if (!clips.length) throw new Error('配音文稿没有有效语句。'); shots.push(clips);
    }
    const missing = [...new Map(shots.flat().filter(c => !c.cached).map(c => [c.key,c])).values()];
    const units = missing.reduce((n,c) => n+[...c.text].reduce((sum,char) => sum+(/[\u3400-\u9fff]/u.test(char)?2:char.length),0),0);
    const state = await readJson(path.join(await this.#state(), sha(this.voiceId)+'.json'));
    const firstUseFeeRmb = missing.length && !(state?.activated === true && state.voiceId===this.voiceId) ? 9.9 : 0;
    const textFeeRmb = units * 2 / 10000;
    const quote: VideoVoiceQuote = { id: randomUUID(), label: '本人音色 · Turbo', model: 'speech-2.8-turbo', emotion,
      maxRmb: Math.ceil((firstUseFeeRmb+textFeeRmb)*100)/100, firstUseFeeRmb, textFeeRmb,
      uncachedPhrases: missing.length, totalPhrases: shots.flat().length,
      expiresAt: new Date(Date.now()+10*60*1000).toISOString(), priceChecked: '2026-11-01' };
    for (const [id,p] of this.#quotes) if (Date.parse(p.quote.expiresAt)<Date.now()) this.#quotes.delete(id);
    if (this.#quotes.size>=100) this.#quotes.delete(this.#quotes.keys().next().value!);
    this.#quotes.set(quote.id, { inputHash: this.#hash(input), root, shots, quote });
    return quote;
  }
  async synthesize(input: Input & { quoteId: string; approvedMaxRmb: number; signal?: AbortSignal; submitted?: () => void }) {
    const prepared = this.#quotes.get(input.quoteId);
    if (!prepared || Date.parse(prepared.quote.expiresAt)<Date.now()) throw new Error('配音费用确认已失效，请重新核对。');
    if (this.#active) throw new Error('本人音色正在生成，请等待当前任务。');
    if (this.#hash(input)!==prepared.inputHash || await fs.realpath(input.projectRoot)!==prepared.root) throw new Error('配音文稿或语气发生变化，请重新确认。');
    if (!Number.isFinite(input.approvedMaxRmb) || input.approvedMaxRmb<prepared.quote.maxRmb) throw new Error('配音费用尚未确认。');
    await this.assertSettled();
    this.#quotes.delete(input.quoteId); this.#active = true;
    let key: string | undefined, activeReceipt: { path: string; value: any } | undefined;
    try {
      const stateRoot = await this.#state();
      const output = await directory(prepared.root, `speech/output/${randomUUID()}`);
      const pieces: Buffer[] = [], captions: VideoCaption[] = [], shotSeconds: number[] = [];
      let samples = 0;
      for (const clips of prepared.shots) {
        const before = samples;
        for (const clip of clips) {
          input.signal?.throwIfAborted();
          let pcm: Buffer | undefined = await cached(clip);
          if (!pcm) {
            if (clip.cached) throw new Error('已报价的配音缓存发生变化，请重新确认费用。');
            key ??= await (this.options.readKey ?? readMiniMaxKey)();
            const run = await directory(stateRoot, `runs/${randomUUID()}`);
            activeReceipt = { path: path.join(run,'receipt.json'), value: { voiceId: this.voiceId, quoteId: prepared.quote.id, cacheKey: clip.key, status: 'request_inflight', createdAt: new Date().toISOString() } };
            await atomicJson(activeReceipt.path, activeReceipt.value);
            input.submitted?.();
            const voiceSetting: Record<string,unknown> = { voice_id: this.voiceId, speed: 1, vol: 1, pitch: 0 };
            if (prepared.quote.emotion==='calm') voiceSetting.emotion='calm';
            const payload = { model: prepared.quote.model, text: clip.text, stream: false, voice_setting: voiceSetting,
              audio_setting: { sample_rate: rate, bitrate: 128000, format: 'mp3', channel: 1 }, output_format: 'hex', aigc_watermark: false };
            const result = this.options.request ? await this.options.request(payload,key,input.signal) : await this.#request(payload,key,run,input.signal);
            pcm = result.pcm;
            if (!pcm.length || pcm.length%2 || pcm.length>rate*2*120) throw new Error('音频无效');
            const temporary = path.join(clip.directory,randomUUID()+'.tmp');
            await fs.writeFile(temporary,pcm,{flag:'wx',mode:0o600}); await fs.rename(temporary,path.join(clip.directory,'voice.pcm'));
            await atomicJson(path.join(clip.directory,'receipt.json'),{ key: clip.key, sha256: sha(pcm), samples: pcm.length/2 });
            await atomicJson(path.join(stateRoot,sha(this.voiceId)+'.json'),{ voiceId:this.voiceId, activated:true, confirmedAt:new Date().toISOString() });
            activeReceipt.value.status='complete'; activeReceipt.value.traceId=result.traceId;
            await atomicJson(activeReceipt.path,activeReceipt.value); activeReceipt=undefined;
          }
          const start = samples/rate; pieces.push(pcm); samples+=pcm.length/2;
          captions.push({start,end:samples/rate,text:clip.text});
          if (samples/rate>3600) throw new Error('旁白合计超过一小时。');
        }
        shotSeconds.push((samples-before)/rate);
      }
      const audioPath=path.join(output,'voice.wav'), alignmentPath=path.join(output,'alignment.json');
      await fs.writeFile(audioPath,wav(Buffer.concat(pieces)),{flag:'wx',mode:0o600});
      await atomicJson(alignmentPath,{provider:'minimax',voiceId:this.voiceId,model:prepared.quote.model,emotion:prepared.quote.emotion,sampleRate:rate,duration:samples/rate,captions,shotSeconds,quote:prepared.quote});
      return {audioPath,alignmentPath,captions,shotSeconds,duration:samples/rate};
    } catch (error) {
      if (activeReceipt) {
        activeReceipt.value.status='unknown'; await atomicJson(activeReceipt.path,activeReceipt.value);
        throw new Error('本次配音结果待核对，请先查看平台记录；没有自动重试。');
      }
      // 原始网络与子进程错误不进入会话诊断，避免其中包含密钥。
      throw new Error(error instanceof Error && /[\u3400-\u9fff]/u.test(error.message) ? error.message : '配音未完成，请核对原任务记录。');
    } finally { key=undefined; this.#active=false; }
  }
  async #request(payload: unknown, key: string, run: string, signal?: AbortSignal) {
    const response=await fetch('https://api.minimax.cn/v1/t2a_v2',{method:'POST',redirect:'error',
      headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(payload),
      signal:AbortSignal.any([AbortSignal.timeout(180000),...(signal?[signal]:[])])});
    if(!response.ok)throw new Error('平台请求未成功');
    const value:any=await response.json();
    if(value?.base_resp?.status_code!==0 || value?.data?.status!==2 || typeof value?.data?.audio!=='string' || !/^(?:[0-9a-f]{2})+$/i.test(value.data.audio) || value.data.audio.length>40*1024*1024)throw new Error('平台未返回完整音频');
    const source=path.join(run,'voice.mp3'), target=path.join(run,'voice.pcm');
    await fs.writeFile(source,Buffer.from(value.data.audio,'hex'),{flag:'wx',mode:0o600});
    const ffmpeg=await resolveVideoTool('ffmpeg',this.options.runtimeRoot??process.cwd());
    await execute(ffmpeg,['-v','error','-xerror','-i',source,'-ac','1','-ar',String(rate),'-f','s16le',target],{timeout:30000,maxBuffer:65536,signal});
    return {pcm:await fs.readFile(target),traceId:typeof value.trace_id==='string'?value.trace_id:undefined};
  }
}
