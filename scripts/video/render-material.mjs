import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { run } from './render-common.mjs';

const [manifest, output, fingerprint, preview] = process.argv.slice(2);
const plan = JSON.parse(await fs.readFile(manifest, 'utf8'));
if (plan.version !== 1 || plan.style !== 'MATERIAL') throw new Error('需要动效讲解清单。');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let tool = path.join(root, 'material-video/tools/material-video/cli.mjs');
try { await fs.access(tool); } catch (error) {
  if (error.code !== 'ENOENT') throw error;
  tool = path.join(root, 'tools/material-video/cli.mjs');
}
const duration = preview ? Math.min(plan.duration, Number(preview)) : plan.duration;
if (!Number.isFinite(duration) || duration <= 0) throw new Error('动效视频时长无效。');
const input = {...plan, duration,
  scenes: plan.scenes.filter(s => s.start < duration).map(s => ({...s, end:Math.min(s.end,duration)})),
  subtitles: plan.subtitles.filter(c => c.start < duration).map(c => ({...c,end:Math.min(c.end,duration)}))
};
// Keep paths relative to the video project, even when exporting only a preview.
const source = path.join(path.dirname(manifest), `material-${path.basename(output)}.json`);
await fs.writeFile(source, JSON.stringify(input), {flag:'wx'});
const folder = path.join(output,'material');
await run(process.execPath,[tool,'render',source,'--out',folder]);
const result = {videoPath:path.join(folder,'video.mp4'),coverPath:path.join(folder,'frames/01.png'),subtitlePath:path.join(folder,'captions.srt'),duration};
const hashes = {};
for (const file of [result.videoPath,result.coverPath,result.subtitlePath]) {
  hashes[path.basename(file)] = createHash('sha256').update(await fs.readFile(file)).digest('hex');
}
await fs.writeFile(path.join(output,'report.json'),JSON.stringify({fingerprint,hashes,result,renderer:'material',visualStatus:'待审阅'},null,2),{flag:'wx'});
