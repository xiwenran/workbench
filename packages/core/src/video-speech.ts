import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveVideoTool } from './video-runtime.js';
import type { VideoCaption, VideoShot } from './video-types.js';

const execute = promisify(execFile);
const hash = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const rate = 24000;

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
export async function synthesizeVideoSpeech(input: { projectRoot: string; shots: VideoShot[]; runtimeRoot?: string; signal?: AbortSignal }) {
  if (!['darwin','win32'].includes(process.platform)) throw new Error('本机暂不支持系统中文配音，请导入旁白与字幕');
  const root = await fs.realpath(input.projectRoot);
  const ffmpeg = await resolveVideoTool('ffmpeg', input.runtimeRoot ?? process.cwd());
  const voice = process.platform === 'darwin' ? 'Tingting' : 'SAPI-zh-CN';
  const engine = `${process.platform}:${os.release()}:${voice}:pcm-s16le-${rate}:v1`;
  const run = await ownedDirectory(root, `speech/output/${randomUUID()}`), audioPath = path.join(run,'voice.wav');
  await fs.writeFile(audioPath,Buffer.alloc(44),{flag:'wx',mode:0o600});
  const captions: VideoCaption[] = [], shotSeconds: number[] = [];
  const observations: Array<{ text: string; samples: number; cacheHit: boolean }> = [];
  let samples = 0;
  for (const shot of input.shots) {
    const before = samples, sentences = splitVideoSpeech(shot.narration);
    if (!sentences.length) throw new Error('旁白为空，无法自动配音');
    for (const sentence of sentences) {
      input.signal?.throwIfAborted();
      const key = hash(JSON.stringify([engine, sentence])), directory = await ownedDirectory(root, `speech/cache/${key}`);
      const pcmPath = path.join(directory, 'voice.pcm'), receiptPath = path.join(directory, 'receipt.json');
      let pcm: Buffer | undefined;
      let receipt: { sha256: string; engine: string } | undefined;
      try {
        if ((await fs.lstat(pcmPath)).isSymbolicLink() || (await fs.lstat(receiptPath)).isSymbolicLink()) throw new Error('配音缓存不能是符号链接');
        receipt = JSON.parse(await fs.readFile(receiptPath, 'utf8'));
        const candidate = await fs.readFile(pcmPath);
        if (receipt?.engine === engine && receipt.sha256 === hash(candidate) && candidate.length && candidate.length % 2 === 0) pcm = candidate;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
      const cacheHit = !!pcm;
      if (!pcm) {
        const run = await ownedDirectory(root, `speech/runs/${randomUUID()}`), textFile = path.join(run,'text.txt');
        const raw = path.join(run, process.platform === 'darwin' ? 'voice.aiff' : 'voice.wav'), out = path.join(run,'voice.pcm');
        await fs.writeFile(textFile, sentence, { flag: 'wx', mode: 0o600 });
        if (process.platform === 'darwin') await execute('/usr/bin/say', ['-v',voice,'-f',textFile,'-o',raw], { timeout: 120000, signal: input.signal, maxBuffer: 65536 });
        else {
          // Text is data in a file. All PowerShell program text is fixed.
          const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Speech; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; $v=$s.GetInstalledVoices() | Where-Object {$_.Enabled -and $_.VoiceInfo.Culture.Name -eq 'zh-CN'} | Select-Object -First 1; if (!$v) {throw 'Chinese voice unavailable'}; $s.SelectVoice($v.VoiceInfo.Name); $s.SetOutputToWaveFile($env:VIDEO_SPEECH_OUT); $s.Speak([IO.File]::ReadAllText($env:VIDEO_SPEECH_TEXT)); $s.Dispose();";
          await execute('powershell.exe', ['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')], { env: { ...process.env, VIDEO_SPEECH_OUT: raw, VIDEO_SPEECH_TEXT: textFile }, timeout: 120000, signal: input.signal, maxBuffer: 65536 });
        }
        await execute(ffmpeg, ['-v','error','-xerror','-i',raw,'-ac','1','-ar',String(rate),'-f','s16le',out], { timeout: 30000, signal: input.signal, maxBuffer: 65536 });
        pcm = await fs.readFile(out);
        if (!pcm.length || pcm.length % 2 || pcm.length > rate * 2 * 120) throw new Error('配音片段为空或超过两分钟');
        // Whole project execution lock owns these cache paths.
        const temporary = path.join(directory,`${randomUUID()}.tmp`);
        await fs.writeFile(temporary,pcm,{flag:'wx',mode:0o600});await fs.rename(temporary,pcmPath);
        const receiptTemporary=path.join(directory,`${randomUUID()}.tmp`);
        await fs.writeFile(receiptTemporary,JSON.stringify({engine,sha256:hash(pcm)}),{flag:'wx',mode:0o600});await fs.rename(receiptTemporary,receiptPath);
      }
      const length = pcm.length / 2;
      captions.push({ start: samples / rate, end: (samples + length) / rate, text: sentence });
      observations.push({ text: sentence, samples: length, cacheHit }); await fs.appendFile(audioPath,pcm); samples += length;
      if (samples / rate > 3600) throw new Error('旁白合计超过一小时');
    }
    shotSeconds.push((samples - before) / rate);
  }
  input.signal?.throwIfAborted();
  const header=Buffer.alloc(44),bytes=samples*2;
  header.write('RIFF'); header.writeUInt32LE(bytes+36,4); header.write('WAVEfmt ',8);
  header.writeUInt32LE(16,16);header.writeUInt16LE(1,20);header.writeUInt16LE(1,22);header.writeUInt32LE(rate,24);header.writeUInt32LE(rate*2,28);header.writeUInt16LE(2,32);header.writeUInt16LE(16,34);header.write('data',36);header.writeUInt32LE(bytes,40);
  const output=await fs.open(audioPath,'r+');try{await output.write(header,0,header.length,0);}finally{await output.close();}
  await fs.writeFile(path.join(run,'alignment.json'),JSON.stringify({engine,alignment:'synthesized sentence boundaries measured from PCM samples',duration:samples/rate,observations,captions,shotSeconds},null,2),{flag:'wx',mode:0o600});
  return { audioPath,captions,shotSeconds,duration:samples/rate,voice };
}
