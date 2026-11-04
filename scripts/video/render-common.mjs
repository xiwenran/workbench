import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { duckedMusicFilters } from './production-output.mjs';

export function run(executable, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { shell: false, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    if (input !== undefined) {
      child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
      child.stdin.end(input);
    }
    child.stdout.on('data', b => { stdout = (stdout + b).slice(-1000000); });
    child.stderr.on('data', b => { stderr = (stderr + b).slice(-4000); });
    child.on('error', reject); child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(stderr)));
  });
}
export async function encodeFrames(p, frame, output, duration) {
  const count = Math.ceil(duration * p.fps - 1e-6);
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
  return silentPath;
}
export async function finishVideo(p, picturePath, output, fingerprint, duration, renderer) {
  const count = Math.ceil(duration * p.fps - 1e-6);
  const videoPath = path.join(output, 'film.mp4'), coverPath = path.join(output, 'cover.png'), subtitlePath = path.join(output, 'captions.srt');
  const args = ['-v', 'error', '-y', '-i', picturePath, '-i', p.voicePath];
  const filters = [`[1:a]adelay=${Math.round((p.lead || 0) * 1000)}:all=1,apad,atrim=0:${count / p.fps}[voice]`];
  if (p.music) {
    args.push('-stream_loop', '-1', '-i', p.music.path);
    filters.push(...duckedMusicFilters('[voice]', '[2:a:0]', p.music.gain));
  } else {
    filters.push('[voice]amix=inputs=1:normalize=0:duration=first,alimiter=limit=0.97:level=false:latency=true[a]');
  }
  args.push('-filter_complex', filters.join(';'), '-map', '0:v:0', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-t', String(count / p.fps), '-movflags', '+faststart', videoPath);
  await run(process.env.FFMPEG || 'ffmpeg', args);
  const probe = JSON.parse(await run(process.env.FFPROBE || 'ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', videoPath]));
  if (!probe.streams.some(s => s.codec_type === 'video') || !probe.streams.some(s => s.codec_type === 'audio')) throw new Error('成片缺少视频或音频流');
  if (Math.abs(Number(probe.format.duration) - count / p.fps) > 0.2) throw new Error('成片时长不符');
  await run(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-i', videoPath, '-f', 'null', '-']);
  function stamp(s) { const ms = Math.round(s * 1000); return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`; }
  fs.writeFileSync(subtitlePath, p.captions.filter(c => c.start < duration).map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(Math.min(c.end, duration))}\n${c.text}\n`).join('\n'));
  const result = { videoPath, coverPath, subtitlePath, duration: Number(probe.format.duration), cacheHit: false };
  const hashes = Object.fromEntries([videoPath, coverPath, subtitlePath].map(f => [path.basename(f), createHash('sha256').update(fs.readFileSync(f)).digest('hex')]));
  const audioMix = p.music ? { musicGain: p.music.gain, ducking: 'sidechain' } : { mode: 'provided-audio' };
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify({ fingerprint, result, hashes, frames: count, fullDecode: 'pass', narrationSpeed: 'unchanged', audioMix, humanReview: 'required', renderer }, null, 2));
}
