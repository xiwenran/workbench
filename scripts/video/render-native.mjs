import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probe, mediaPath } from '../../vendor/video/stickman/scripts/autopilot-core.mjs';
import { run, finishVideo } from './render-common.mjs';
import { captionClosingMarks, normalizeCaptionText } from './production-output.mjs';

const [manifest, output, fingerprint, preview] = process.argv.slice(2);
const p = JSON.parse(fs.readFileSync(manifest, 'utf8'));
const base = path.dirname(manifest);
const number = (x, min, max) => { if (!Number.isFinite(x) || x < min || x > max) throw new Error('Invalid numeric video parameter'); return x; };
for (const n of [p.width, p.height]) if (!Number.isInteger(n) || n % 2) throw new Error('Even video dimensions required');
number(p.width, 256, 3840); number(p.height, 256, 3840); number(p.fps, 12, 60);
if (!Number.isInteger(p.fps)) throw new Error('Integer fps required');
p.voicePath = mediaPath(base, p.voice.path);
const info = probe(p.voicePath);
if (!info.streams.some(s => s.codec_type === 'audio')) throw new Error('旁白文件没有音频流');
p.lead = number(p.voice.lead ?? 0, 0, 5);
p.duration = number(Number(info.format.duration), 0.01, 3600) + p.lead + number(p.voice.tail ?? 0, 0, 5);
const duration = preview ? Math.min(p.duration, number(Number(preview), 0.01, 600)) : p.duration;
let end = 0;
if (!Array.isArray(p.captions) || !p.captions.length) throw new Error('需要已对齐的字幕');
for (const cue of p.captions) {
  // FFprobe 的秒数保留六位小数，PCM 样本时间可能多出不足一微秒。
  number(cue.start, end, p.duration + 1e-6); number(cue.end, cue.start + 0.01, p.duration + 1e-6); end = cue.end;
  if (typeof cue.text !== 'string' || !cue.text.trim() || cue.text.length > 240) throw new Error('Invalid caption');
  cue.text = normalizeCaptionText(cue.text);
  if (!cue.text || cue.text.split('\n').length > 2) throw new Error('字幕需要正文且最多两行，请整理标点或拆句');
}
if (p.music) {
  p.music = { path: mediaPath(base, p.music.path), gain: number(p.music.gain ?? .16, 0, .2) };
  if (p.music.path === p.voicePath || !probe(p.music.path).streams.some(s => s.codec_type === 'audio')) throw new Error('BGM 必须是与旁白分开的音频文件');
}
if (p.sfx?.length) throw new Error('此适配尚未接入独立音效');
if (p.style === 'HANDDRAW') {
  const here = path.dirname(fileURLToPath(import.meta.url));
  await run(process.env.VIDEO_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), [path.join(here, 'render-handdraw.py'), manifest, output, String(duration), captionClosingMarks], JSON.stringify(p.captions));
  await finishVideo(p, path.join(output, 'picture.mp4'), output, fingerprint, duration, 'sweety-handdraw draw-v2 bounded adapter');
} else throw new Error('仅支持手绘原生渲染。');
