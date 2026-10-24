// Fixed trusted worker. Input JSON is data; no project code or shell is evaluated.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { loadProject } from '../../vendor/video/stickman/scripts/autopilot-core.mjs';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { painter } from '../../vendor/video/stickman/scripts/autopilot-render.mjs';

const [manifest, output, fingerprint, preview] = process.argv.slice(2);
// Source sheets stay immutable. Only renderer-owned crops are materialized.
const source = JSON.parse(fs.readFileSync(manifest, 'utf8')), sourceBase = path.dirname(manifest);
const local = file => file?.startsWith('@b1/') ? file : path.resolve(sourceBase,file);
source.voice.path=local(source.voice.path);
if(source.music)source.music.path=local(source.music.path);
for(const field of ['font','captionFont'])if(source[field])source[field]=local(source[field]);
for(const [si,shot] of source.shots.entries())for(const [li,layer] of shot.layers.entries())if(layer.type==='image'){
  layer.path=local(layer.path);
  if(layer.crop){
    const r=layer.crop;
    if(!['x','y','w','h'].every(k=>Number.isFinite(r[k]))||r.x<0||r.y<0||r.w<=0||r.h<=0||r.x+r.w>1.000001||r.y+r.h>1.000001)throw new Error('Invalid source crop');
    const image=await loadImage(layer.path),w=Math.max(1,Math.round(r.w*image.width)),h=Math.max(1,Math.round(r.h*image.height));
    const canvas=createCanvas(w,h);canvas.getContext('2d').drawImage(image,r.x*image.width,r.y*image.height,r.w*image.width,r.h*image.height,0,0,w,h);
    layer.path=path.join(output,`source-crop-${si}-${li}.png`);fs.writeFileSync(layer.path,canvas.toBuffer('image/png'));delete layer.crop;
  }
}
const preparedManifest=path.join(output,'prepared-manifest.json');fs.writeFileSync(preparedManifest,JSON.stringify(source));
const p = loadProject(preparedManifest, preview ? { seconds: Number(preview) } : {});
const duration = preview ? Math.min(p.duration, Number(preview)) : p.duration;
const count = Math.ceil(duration * p.fps - 1e-6);
const videoPath = path.join(output, 'film.mp4'), coverPath = path.join(output, 'cover.png'), subtitlePath = path.join(output, 'captions.srt');
function run(executable, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', b => { stdout += b; });
    child.stderr.on('data', b => { stderr = (stderr + b).slice(-4000); });
    child.on('error', reject); child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(stderr)));
  });
}
const frame = await painter(p);
fs.writeFileSync(coverPath, frame(Math.min(duration / 2, 0.8)).toBuffer('image/png'));
const silentPath = path.join(output, 'picture.mp4');
const child = spawn(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pixel_format', 'rgba', '-video_size', `${p.width}x${p.height}`, '-framerate', String(p.fps), '-i', 'pipe:0', '-an', '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p', silentPath], { shell: false, stdio: ['pipe', 'ignore', 'pipe'] });
let error = '';
child.stderr.on('data', b => { error = (error + b).slice(-4000); });
child.stdin.on('error', () => {});
const completion = new Promise((resolve, reject) => { child.on('error', reject); child.on('close', code => code === 0 ? resolve() : reject(new Error(error))); });
completion.catch(() => {});
for (let i = 0; i < count; i++) {
  if (!child.stdin.write(frame(i / p.fps).data())) await Promise.race([once(child.stdin, 'drain'), completion.then(() => { throw new Error('编码器提前退出'); })]);
}
child.stdin.end(); await completion;
// Upstream's four deterministic program sounds, timed on the video timeline.
// Narration keeps its original speed and gain; supporting audio is never normalized over it.
function makeSfx(file) {
  const rate=48000,n=Math.ceil(count/p.fps*rate),samples=new Float32Array(n);
  let seed=8731;
  const noise=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296*2-1;};
  for(const s of p.sfx){
    const len=s.kind==='chime'?.55:s.kind==='paper'?.22:.12;
    for(let i=0;i<len*rate;i++){
      const index=Math.round(s.time*rate)+i;if(index>=n)break;
      const t=i/rate,env=Math.exp(-t*(s.kind==='chime'?8:25));
      const value=s.kind==='paper'?noise():s.kind==='tap'?noise()*.6+Math.sin(t*2*Math.PI*170)*.4:Math.sin(2*Math.PI*(s.kind==='chime'?880:500-900*t)*t);
      samples[index]+=value*env*s.gain;
    }
  }
  const bytes=Buffer.alloc(44+n*2);bytes.write('RIFF');bytes.writeUInt32LE(bytes.length-8,4);bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);bytes.writeUInt32LE(rate,24);bytes.writeUInt32LE(rate*2,28);bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);bytes.write('data',36);bytes.writeUInt32LE(n*2,40);
  samples.forEach((s,i)=>bytes.writeInt16LE(Math.round(Math.max(-1,Math.min(1,s))*32767),44+i*2));fs.writeFileSync(file,bytes);
}
const audioArgs=['-v','error','-y','-i',silentPath,'-i',p.voicePath];
const filters=[`[1:a]adelay=${Math.round(p.lead*1000)}:all=1,apad,atrim=0:${count/p.fps}[voice]`],mixes=['[voice]'];let audioIndex=2;
if(p.sfx?.length){const f=path.join(output,'sfx.wav');makeSfx(f);audioArgs.push('-i',f);mixes.push(`[${audioIndex++}:a]`);}
if(p.music){audioArgs.push('-stream_loop','-1','-i',p.music.path);filters.push(`[${audioIndex++}:a]volume=${p.music.gain}[music]`);mixes.push('[music]');}
filters.push(`${mixes.join('')}amix=inputs=${mixes.length}:normalize=0:duration=first,alimiter=limit=0.97:level=false:latency=true[a]`);
audioArgs.push('-filter_complex',filters.join(';'),'-map','0:v:0','-map','[a]','-c:v','copy','-c:a','aac','-b:a','192k','-t',String(count/p.fps),'-movflags','+faststart',videoPath);
await run(process.env.FFMPEG || 'ffmpeg',audioArgs);
const probe = JSON.parse(await run(process.env.FFPROBE || 'ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', videoPath]));
if (!probe.streams.some(s => s.codec_type === 'video') || !probe.streams.some(s => s.codec_type === 'audio')) throw new Error('成片缺少视频或音频流');
if (Math.abs(Number(probe.format.duration) - count / p.fps) > 0.2) throw new Error('成片时长不符');
await run(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-i', videoPath, '-f', 'null', '-']);
function stamp(s) { const ms = Math.round(s * 1000); return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`; }
fs.writeFileSync(subtitlePath, p.captions.filter(c => c.start < duration).map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(Math.min(c.end, duration))}\n${c.text}\n`).join('\n'));
const result = { videoPath, coverPath, subtitlePath, duration: Number(probe.format.duration), cacheHit: false };
const hashes = Object.fromEntries([videoPath, coverPath, subtitlePath].map(f => [path.basename(f), createHash('sha256').update(fs.readFileSync(f)).digest('hex')]));
fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify({ fingerprint, result, hashes, frames: count, fullDecode: 'pass', narrationSpeed: 'unchanged', audioMix:{sfxCount:p.sfx?.length??0,musicGain:p.music?.gain??0,normalize:false}, humanReview: 'required', upstream: 'kaomei/stickman-video-director@222fe9d59f2e7952b02c0d51a03aaf23fc659fee' }, null, 2));
