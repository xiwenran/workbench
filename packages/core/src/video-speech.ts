import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveVideoTool } from './video-runtime.js';
import type { VideoCaption, VideoShot } from './video-types.js';
import { XILI_HANDDRAW_PRESET } from './video-handdraw-preset.js';

const execute = promisify(execFile);
const hash = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const rate = XILI_HANDDRAW_PRESET.speech.sampleRate;
export type VideoSpeechProfile = 'xili-notes-v1';
const trimVersion = 'rms10ms-head60-tail70-v1';

/** 仅沿可读的语义停顿拆分；没有停顿的过长短语交回文稿端修改。 */
export function splitVideoSpeechProfile(text: string): string[] {
  const phrases=(text.match(/[^。！？；，,：:\n]+[。！？；，,：:]?/gu)??[]).map(p=>p.trim()).filter(Boolean);
  if(phrases.some(p=>[...p.replace(/[。！？；，,：:]$/u,'')].length>20))throw new Error('统一手绘配音存在超过 20 字且没有语义停顿的短语，请先用逗号或句号重新拆句');
  return phrases;
}

export function videoSpeechCacheEngine(platform: string, release: string, profile?: VideoSpeechProfile) {
  const voice=platform==='darwin'?'Tingting':'SAPI-zh-CN';
  const legacy=`${platform}:${release}:${voice}:pcm-s16le-${rate}:v1`;
  return profile?`${legacy}:${profile}:${trimVersion}:${JSON.stringify(XILI_HANDDRAW_PRESET.speech)}`:legacy;
}

/** 边界从实际 PCM 能量取得，语音样本原速保留。 */
export function trimVideoSpeechPcm(pcm: Buffer) {
  if(!pcm.length||pcm.length%2||pcm.length>rate*2*120)throw new Error('配音片段为空或超过两分钟');
  const total=pcm.length/2,window=Math.round(rate*.01),energy:number[]=[];
  for(let start=0;start<total;start+=window){let sum=0;const end=Math.min(total,start+window);for(let i=start;i<end;i++){const n=pcm.readInt16LE(i*2);sum+=n*n;}energy.push(Math.sqrt(sum/(end-start)));}
  const threshold=184,first=energy.findIndex(n=>n>=threshold),last=energy.findLastIndex(n=>n>=threshold);
  if(first<0)throw new Error('配音片段没有可辨识的语音能量，请检查系统中文声音');
  const start=Math.max(0,first*window-Math.round(rate*XILI_HANDDRAW_PRESET.speech.headGuardSeconds));
  const end=Math.min(total,(last+1)*window+Math.round(rate*XILI_HANDDRAW_PRESET.speech.tailGuardSeconds));
  return {pcm:pcm.subarray(start*2,end*2),trim:{version:trimVersion,sourceSamples:total,trimStartSamples:start,trimEndSamples:total-end,threshold}};
}

export function splitVideoSpeech(text: string): string[] {
  const clauses = text.match(/[^。！？；\n]+[。！？；]?/gu) ?? [];
  return clauses.flatMap(clause => {
    const parts: string[] = []; let rest = clause.trim();
    while ([...rest].length > 40) {
      const chars = [...rest], head = chars.slice(0, 40).join('');
      const comma = Math.max(head.lastIndexOf('，'), head.lastIndexOf('、'), head.lastIndexOf('：'));
      const count = comma >= 12 ? [...head.slice(0, comma + 1)].length : 40;
      parts.push(chars.slice(0, count).join('')); rest = chars.slice(count).join('').trim();
    }
    if (rest) parts.push(rest); return parts;
  });
}

async function ownedDirectory(root: string, relative: string) {
  let current = root;
  for (const part of relative.split('/')) {
    current = path.join(current, part); await fs.mkdir(current).catch(e => { if (e.code !== 'EEXIST') throw e; });
    const stat = await fs.lstat(current); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('配音目录不安全');
  }
  return current;
}

/** OS speech, sentence-sized PCM clips; timestamps come from actual sample counts. */
export async function synthesizeVideoSpeech(input: { projectRoot: string; shots: VideoShot[]; runtimeRoot?: string; signal?: AbortSignal; profile?: VideoSpeechProfile; captionOverrides?: string[] }) {
  if(input.profile!==undefined&&input.profile!==XILI_HANDDRAW_PRESET.id)throw new Error('配音样式无效');
  if(!Array.isArray(input.shots)||!input.shots.length)throw new Error('旁白为空，无法自动配音');
  const profile=input.profile?XILI_HANDDRAW_PRESET.speech:undefined;
  const phrases=input.shots.map(s=>profile?splitVideoSpeechProfile(s.narration):splitVideoSpeech(s.narration));
  if(phrases.some(p=>!p.length))throw new Error('旁白为空，无法自动配音');
  if(input.captionOverrides!==undefined){
    if(!Array.isArray(input.captionOverrides)||input.captionOverrides.length!==input.shots.length||input.captionOverrides.some(s=>typeof s!=='string'||!s.trim()||s.length>500||/[\r\n\u0000-\u001f]/u.test(s)))throw new Error('配音字幕替换须与分镜逐一对应，且为有效单行文字');
    for(const [i,parts] of phrases.entries()){
      const manual=input.shots[i]!.narration.trim();
      // A manually supplied short cue may contain a comma pause, while two
      // complete sentences still require separate measured subtitle boundaries.
      if(parts.length>1&&[...manual].length<=20&&!/[。！？；\n].+/u.test(manual))phrases[i]=[manual];
    }
    if(phrases.some(p=>p.length!==1))throw new Error('字幕替换对应的分镜被拆成多条语义短语，请先按短语拆成独立分镜');
  }
  if (!['darwin','win32'].includes(process.platform)) throw new Error('本机暂不支持系统中文配音，请导入旁白与字幕');
  const root = await fs.realpath(input.projectRoot);
  const ffmpeg = await resolveVideoTool('ffmpeg', input.runtimeRoot ?? process.cwd());
  const voice = process.platform === 'darwin' ? 'Tingting' : 'SAPI-zh-CN';
  const engine = videoSpeechCacheEngine(process.platform,os.release(),input.profile);
  const run = await ownedDirectory(root, `speech/output/${randomUUID()}`), audioPath = path.join(run,'voice.wav');
  await fs.writeFile(audioPath,Buffer.alloc(44),{flag:'wx',mode:0o600});
  const captions: VideoCaption[] = [], shotSeconds: number[] = [];
  const observations: Array<{ text: string; samples: number; cacheHit: boolean; start: number; end: number; trim?: ReturnType<typeof trimVideoSpeechPcm>['trim'] }> = [];
  let samples = 0;
  for (const [shotIndex,sentences] of phrases.entries()) {
    const before = samples;
    if(profile&&shotIndex===0){const lead=Math.round(rate*profile.initialLeadSeconds);await fs.appendFile(audioPath,Buffer.alloc(lead*2));samples+=lead;}
    for (const sentence of sentences) {
      input.signal?.throwIfAborted();
      const key = hash(JSON.stringify([engine, sentence])), directory = await ownedDirectory(root, `speech/cache/${key}`);
      const pcmPath = path.join(directory, 'voice.pcm'), receiptPath = path.join(directory, 'receipt.json');
      let pcm: Buffer | undefined;
      let receipt: { sha256: string; engine: string; trim?: ReturnType<typeof trimVideoSpeechPcm>['trim'] } | undefined;
      try {
        if ((await fs.lstat(pcmPath)).isSymbolicLink() || (await fs.lstat(receiptPath)).isSymbolicLink()) throw new Error('配音缓存不能是符号链接');
        receipt = JSON.parse(await fs.readFile(receiptPath, 'utf8'));
        const candidate = await fs.readFile(pcmPath);
        if (receipt?.engine === engine && receipt.sha256 === hash(candidate) && candidate.length && candidate.length % 2 === 0 && (!profile||receipt.trim?.version===trimVersion)) pcm = candidate;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
      const cacheHit = !!pcm;
      if (!pcm) {
        const run = await ownedDirectory(root, `speech/runs/${randomUUID()}`), textFile = path.join(run,'text.txt');
        const raw = path.join(run, process.platform === 'darwin' ? 'voice.aiff' : 'voice.wav'), out = path.join(run,'voice.pcm');
        await fs.writeFile(textFile, sentence, { flag: 'wx', mode: 0o600 });
        if (process.platform === 'darwin') await execute('/usr/bin/say', ['-v',voice,...(profile?['-r',String(profile.macRate)]:[]),'-f',textFile,'-o',raw], { timeout: 120000, signal: input.signal, maxBuffer: 65536 });
        else {
          // Text is data in a file. All PowerShell program text is fixed.
          const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Speech; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; $v=$s.GetInstalledVoices() | Where-Object {$_.Enabled -and $_.VoiceInfo.Culture.Name -eq 'zh-CN'} | Select-Object -First 1; if (!$v) {throw 'Chinese voice unavailable'}; $s.SelectVoice($v.VoiceInfo.Name); "+(profile?`$s.Rate=${profile.windowsRate}; `:'')+"$s.SetOutputToWaveFile($env:VIDEO_SPEECH_OUT); $s.Speak([IO.File]::ReadAllText($env:VIDEO_SPEECH_TEXT)); $s.Dispose();";
          await execute('powershell.exe', ['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')], { env: { ...process.env, VIDEO_SPEECH_OUT: raw, VIDEO_SPEECH_TEXT: textFile }, timeout: 120000, signal: input.signal, maxBuffer: 65536 });
        }
        await execute(ffmpeg, ['-v','error','-xerror','-i',raw,'-ac','1','-ar',String(rate),'-f','s16le',out], { timeout: 30000, signal: input.signal, maxBuffer: 65536 });
        pcm = await fs.readFile(out);
        if (!pcm.length || pcm.length % 2 || pcm.length > rate * 2 * 120) throw new Error('配音片段为空或超过两分钟');
        receipt={engine,sha256:''};
        if(profile){const trimmed=trimVideoSpeechPcm(pcm);pcm=trimmed.pcm;receipt.trim=trimmed.trim;}
        receipt.sha256=hash(pcm);
        // Whole project execution lock owns these cache paths.
        const temporary = path.join(directory,`${randomUUID()}.tmp`);
        await fs.writeFile(temporary,pcm,{flag:'wx',mode:0o600});await fs.rename(temporary,pcmPath);
        const receiptTemporary=path.join(directory,`${randomUUID()}.tmp`);
        await fs.writeFile(receiptTemporary,JSON.stringify(receipt),{flag:'wx',mode:0o600});await fs.rename(receiptTemporary,receiptPath);
      }
      const length = pcm.length / 2;
      const start=samples/rate,end=(samples+length)/rate;
      captions.push({ start, end, text: input.captionOverrides?.[shotIndex]?.trim()??sentence });
      observations.push({ text: sentence, samples: length, cacheHit,start,end,...(receipt?.trim?{trim:receipt.trim}:{}) }); await fs.appendFile(audioPath,pcm); samples += length;
      if(profile){const gap=Math.round(rate*profile.phraseGapSeconds);await fs.appendFile(audioPath,Buffer.alloc(gap*2));samples+=gap;}
      if (samples / rate > 3600) throw new Error('旁白合计超过一小时');
    }
    shotSeconds.push((samples - before) / rate);
  }
  input.signal?.throwIfAborted();
  const header=Buffer.alloc(44),bytes=samples*2;
  header.write('RIFF'); header.writeUInt32LE(bytes+36,4); header.write('WAVEfmt ',8);
  header.writeUInt32LE(16,16);header.writeUInt16LE(1,20);header.writeUInt16LE(1,22);header.writeUInt32LE(rate,24);header.writeUInt32LE(rate*2,28);header.writeUInt16LE(2,32);header.writeUInt16LE(16,34);header.write('data',36);header.writeUInt32LE(bytes,40);
  const output=await fs.open(audioPath,'r+');try{await output.write(header,0,header.length,0);}finally{await output.close();}
  const alignmentPath=path.join(run,'alignment.json');
  const speechSettings={profile:input.profile??'legacy',sampleRate:rate,...(profile?{...profile,trimVersion}:{})};
  await fs.writeFile(alignmentPath,JSON.stringify({engine,...speechSettings,alignment:profile?'synthesized phrase boundaries measured from PCM samples':'synthesized sentence boundaries measured from PCM samples',duration:samples/rate,observations,captions,shotSeconds},null,2),{flag:'wx',mode:0o600});
  return { audioPath,captions,shotSeconds,duration:samples/rate,voice,alignmentPath,speechSettings };
}
