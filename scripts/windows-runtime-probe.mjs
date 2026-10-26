import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tsImport } from 'tsx/esm/api';
import { execute } from './windows-runtime-common.mjs';
import { probeWindowsVideo } from './windows-runtime-video.mjs';

export async function probeWindowsRuntime(resourceRoot, output) {
  if (process.platform !== 'win32') throw new Error('必须在 Windows 真正执行运行验证');
  const { resolveEchoRuntimeBundle } = await tsImport('../packages/core/src/echo-runtime-bundle.ts', import.meta.url);
  const { verifyVideoRuntime } = await tsImport('../packages/core/src/video-runtime.ts', import.meta.url);
  await resolveEchoRuntimeBundle(resourceRoot, 'win32', 'x64');
  await verifyVideoRuntime(resourceRoot);
  await probeWindowsVideo(resourceRoot);
  await fs.mkdir(output, { recursive: true });
  const video = path.join(output, 'windows-runtime-probe.mp4');
  await execute(path.join(resourceRoot, 'bin/ffmpeg.exe'), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=white:s=128x128:r=12:d=1', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', video], { timeout: 60000 });
  const { stdout } = await execute(path.join(resourceRoot, 'bin/ffprobe.exe'), ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', video], { timeout: 30000 });
  const result = JSON.parse(stdout);
  if (!result.streams.some(s => s.codec_type === 'video') || !result.streams.some(s => s.codec_type === 'audio') || Math.abs(Number(result.format.duration) - 1) > 0.2) throw new Error('Windows 短视频音画流验证失败');
  await execute(path.join(resourceRoot, 'bin/ffmpeg.exe'), ['-v', 'error', '-i', video, '-f', 'null', '-'], { timeout: 30000 });
  await fs.writeFile(path.join(output, 'windows-runtime-probe.json'), JSON.stringify({ python: 'pass', canvas: 'pass', ffmpeg: 'pass', ffprobe: 'pass', video: result }, null, 2) + '\n');
  return video;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(await probeWindowsRuntime(path.resolve(process.argv[2]), path.resolve(process.argv[3])));
