import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, lstat, mkdtemp, readFile, readdir, realpath, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { maxVideoBytes, youtubeVideoUrl, type DownloadFile } from './downloads.js';
import { openYoutubeProxy } from './youtube-proxy.js';
import { resolveResearchRuntimeBundle } from './runtime-bundle.js';
import { resolveVideoTool } from '../video-runtime.js';
import { ResearchRuntimeError } from './open-source.js';

export const youtubeReservation = 3 * maxVideoBytes + 128 * 1024 ** 2;
const subtitleLimit = 8 * 1024 ** 2;
export const youtubeFileTypes: Record<string, string> = {
  mkv: 'video/x-matroska', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg',
  vtt: 'text/vtt', json: 'application/json'
};
export interface YoutubeDownload {
  title: string; description: string; author: string; files: DownloadFile[]; stagingBytes: number;
}
type Bundle = Awaited<ReturnType<typeof resolveResearchRuntimeBundle>>;

function runIsolated(policy: string, command: string, args: string[], root: string, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const child = spawn('/usr/bin/sandbox-exec', ['-f', policy, command, ...args], {
      cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root, LANG: 'en_US.UTF-8' }
    });
    let out = '', stderr = '', killTimer: ReturnType<typeof setTimeout> | undefined;
    function stop() {
      if (!child.pid || killTimer) return;
      try { process.kill(-child.pid, 'SIGTERM'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGTERM');
      }
      killTimer = setTimeout(() => {
        try { process.kill(-child.pid!, 'SIGKILL'); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL');
        }
      }, 3000);
      killTimer.unref();
    }
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (out.length + chunk.length > 256_000) stop();
      else out += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-6000); });
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    child.once('error', reject);
    child.once('close', async (code) => {
      signal.removeEventListener('abort', stop);
      clearTimeout(killTimer);
      if (child.pid && !await confirmGroupExit(child.pid)) {
        reject(new ResearchRuntimeError('stop_unverified', 'YouTube 下载进程退出状态尚未确认'));
        return;
      }
      if (signal.aborted) reject(signal.reason);
      else if (code === 0 && !killTimer) resolve(out);
      else if (/sign in|login required|age.restricted|not a bot/i.test(stderr)) reject(new Error('YouTube 要求登录或验证，本次未保存'));
      else reject(new Error('YouTube 媒体未完整下载或无法处理'));
    });
  });
}

async function confirmGroupExit(pid: number) {
  try { process.kill(-pid, 'SIGKILL'); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  for (let attempts = 0; attempts < 15; attempts++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    try { process.kill(-pid, 0); }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  }
  return false;
}

function label(value: unknown, limit: number) {
  return typeof value === 'string' ? value.replace(/\u0000/g, '').slice(0, limit) : '';
}

export async function downloadYoutubeVideo(id: string, directory: string, resourceRoot: string, signal: AbortSignal): Promise<YoutubeDownload> {
  const bundle = await resolveResearchRuntimeBundle(resourceRoot);
  if (!bundle.youtubeTool) throw new Error('当前采集组件未包含 YouTube 下载，请先准备新版采集组件');
  return downloadWithBundle(id, directory, resourceRoot, bundle, signal);
}

async function downloadWithBundle(id: string, directory: string, resourceRoot: string, bundle: Bundle, signal: AbortSignal): Promise<YoutubeDownload> {
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw new Error('YouTube 作品编号无效');
  const space = await statfs(directory);
  if (Number(space.bavail) * Number(space.bsize) < youtubeReservation) throw new Error('项目磁盘空间不足，无法准备 YouTube 下载');
  const [ffmpeg, ffprobe, python] = await Promise.all([
    resolveVideoTool('ffmpeg', resourceRoot).then(file => realpath(file)),
    resolveVideoTool('ffprobe', resourceRoot).then(file => realpath(file)),
    realpath(path.join(bundle.portablePython.root, 'bin/python3'))
  ]);
  const browserModule = (name: string) => pathToFileURL(path.join(bundle.root, 'browser', name)).href;
  const [{ networkPreflight }, { isolationPolicy }] = await Promise.all([
    import(browserModule('network-preflight.mjs')), import(browserModule('isolation.mjs'))
  ]);
  const budget = AbortSignal.any([signal, AbortSignal.timeout(120 * 60_000)]);
  await networkPreflight({ signal: budget });
  const root = await mkdtemp(path.join(directory, '.youtube-'));
  const policy = path.join(root, 'sandbox.sb');
  const proxy = await openYoutubeProxy(maxVideoBytes + 16 * 1024 ** 2, budget);
  try {
    await writeFile(policy, isolationPolicy({ root, readPaths: [bundle.root, ffmpeg, ffprobe], proxyPort: proxy.port }), { mode: 0o600, flag: 'wx' });
    const prefix = 'youtube-' + id;
    const stdout = await runIsolated(policy, python, ['-I', '-B', bundle.youtubeTool!,
      '--ignore-config', '--no-plugin-dirs', '--no-cookies', '--no-cache-dir', '--no-playlist',
      '--no-js-runtimes', '--use-extractors', 'youtube', '--match-filters', '!is_live',
      '--proxy', proxy.url, '--socket-timeout', '30', '--retries', '0', '--fragment-retries', '0',
      '--abort-on-unavailable-fragments', '--max-filesize', '512M', '--keep-video',
      '--ffmpeg-location', ffmpeg, '--merge-output-format', 'mkv',
      '--write-subs', '--write-auto-subs', '--sub-langs', 'en,zh,zh-Hans,zh-Hant', '--sub-format', 'vtt',
      '--print', 'after_move:%(.{id,title,description,uploader,duration,width,height,filepath})j',
      '-o', prefix + '.%(ext)s', '--', youtubeVideoUrl(id)], root, budget);
    const meta = JSON.parse(stdout);
    const video = path.basename(typeof meta.filepath === 'string' ? meta.filepath : '');
    if (meta.id !== id || !['.mkv', '.mp4', '.webm'].some(ext => video === prefix + ext))
      throw new Error('YouTube 作品归属或视频格式未通过核验');
    const videoFile = path.join(root, video);
    await checkedSize(videoFile, maxVideoBytes);
    const probe = JSON.parse(await runIsolated(policy, ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', videoFile], root, budget));
    if (!(Number(probe.format?.duration) > 0) || !['video', 'audio'].every(type => probe.streams?.some((s: {codec_type?: string}) => s.codec_type === type)))
      throw new Error('YouTube 视频缺少可读取的画面或音轨');
    const audio = prefix + '.mp3';
    await runIsolated(policy, ffmpeg, ['-nostdin', '-v', 'error', '-n', '-i', videoFile, '-vn', '-c:a', 'libmp3lame', '-q:a', '2',
      '-fs', String(maxVideoBytes), path.join(root, audio)], root, budget);
    if (await checkedSize(path.join(root, audio), maxVideoBytes) >= maxVideoBytes - 8192)
      throw new Error('YouTube 音频超过单文件大小限制');
    const info = prefix + '.json';
    const title = label(meta.title, 400) || 'YouTube 视频', description = label(meta.description, 12_000), author = label(meta.uploader, 120);
    await writeFile(path.join(root, info), JSON.stringify({ id, url: youtubeVideoUrl(id), title, description, author,
      durationSeconds: Number(probe.format.duration), width: meta.width ?? null, height: meta.height ?? null }, null, 2), { mode: 0o600, flag: 'wx' });
    const entries = await readdir(root, { withFileTypes: true });
    const captions = entries.filter(e => e.isFile() && ['en', 'zh', 'zh-Hans', 'zh-Hant'].some(lang => e.name === `${prefix}.${lang}.vtt`)).map(e => e.name).sort();
    for (const caption of captions) {
      const file = path.join(root, caption);
      await checkedSize(file, subtitleLimit);
      if (!(await readFile(file, 'utf8')).startsWith('WEBVTT')) throw new Error('YouTube 字幕格式未通过核验');
    }
    const files: DownloadFile[] = [];
    for (const name of [video, audio, ...captions, info]) {
      const file = path.join(root, name), bytes = await checkedSize(file, maxVideoBytes);
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(file, { signal: budget })) hash.update(chunk);
      files.push({ name, mime: youtubeFileTypes[path.extname(name).slice(1)]!, bytes, sha256: hash.digest('hex') });
    }
    const sizes = await Promise.all(entries.map(e => lstat(path.join(root, e.name))));
    const stagingBytes = sizes.reduce((sum, item) => sum + item.size, 0);
    if (stagingBytes > youtubeReservation) throw new Error('YouTube 本次下载达到容量上限');
    budget.throwIfAborted();
    for (const entry of files) await link(path.join(root, entry.name), path.join(directory, entry.name));
    return { title, description, author, files, stagingBytes };
  } catch (error) {
    if (error instanceof ResearchRuntimeError) throw error;
    if (proxy.exceeded) throw new Error('YouTube 本次传输达到容量上限');
    if (proxy.rejected) throw new Error('YouTube 返回未登记的媒体来源，本次未保存');
    throw error;
  } finally { proxy.close(); }
}

async function checkedSize(file: string, maximum: number) {
  const entry = await lstat(file);
  if (!entry.isFile() || entry.size < 12 || entry.size > maximum || await realpath(file) !== file)
    throw new Error('YouTube 下载文件大小或路径异常');
  return entry.size;
}
