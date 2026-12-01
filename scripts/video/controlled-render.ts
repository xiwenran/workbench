import fs from 'node:fs/promises';
import { constants, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import { VideoWorkspaceService } from '../../packages/core/src/video-workspace.js';
import { renderVideo, validateVideoRenderInput } from '../../packages/core/src/video-renderer.js';
import { resolveVideoTool, verifyVideoRuntime } from '../../packages/core/src/video-runtime.js';

const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const execute = promisify(execFile);

async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

async function main() {
  const [mode, resourcesArg, rootArg, project, video, version, jobId, approvedFingerprint] = process.argv.slice(2);
  const revision = Number(version);
  if (!(mode === 'describe' || mode === 'preview' || mode === 'final') || !resourcesArg
    || !rootArg || !project || !video || !guid.test(project) || !guid.test(video)
    || !version || !/^[1-9][0-9]*$/.test(version) || !Number.isSafeInteger(revision)
    || (mode !== 'describe' && (!jobId || !guid.test(jobId) || !approvedFingerprint || !/^[0-9a-f]{64}$/.test(approvedFingerprint)))) {
    throw new Error('视频渲染申请无效');
  }
  const resources = await fs.realpath(resourcesArg);
  const root = await fs.realpath(rootArg);
  if (resources !== resourcesArg || root !== rootArg || path.basename(root) !== video
    || path.basename(path.dirname(root)) !== 'video' || !await verifyVideoRuntime(resources)) {
    throw new Error('视频项目或随包资源归属不符');
  }
  const service = new VideoWorkspaceService({
    getProject: async id => {
      if (id !== project) throw new Error('渲染项目归属不符');
      return { path: path.dirname(path.dirname(root)) };
    },
    runtimeRoot: resources,
    fonts: {
      hand: path.join(resources, 'vendor/video/fonts/LXGWWenKai-Regular.ttf'),
      caption: path.join(resources, 'vendor/video/fonts/NotoSansSC-Regular.ttf'),
    },
  });
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  let active: string | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  if (mode !== 'describe' && jobId) {
    const activeDir = path.join(root, 'renders');
    await fs.mkdir(activeDir, { recursive: true });
    if (await fs.realpath(activeDir) !== activeDir) throw new Error('视频工作目录无效');
    active = path.join(activeDir, `active-adapter-${jobId}.json`);
    await fs.writeFile(active, JSON.stringify({ pid: process.pid, host: os.hostname() }), { flag: 'wx', mode: 0o600 });
    timer = setInterval(() => {
      void fs.lstat(path.join(root, 'render', `.stop-${jobId}`)).then(() => controller.abort(), () => {});
    }, 250);
    timer.unref();
  }
  try {
    const record = await service.get(project, video);
    if (record.revision !== revision) throw new Error('视频内容已经变化');
    const { manifest, renderer, previewSeconds } = await service.prepareLocalRender(record, root);
    const input = { projectRoot: root, runtimeRoot: resources, renderer, manifestPath: path.join(root, 'project.json') };
    const fingerprint = await validateVideoRenderInput(input, manifest);
    if (mode === 'describe') return { fingerprint };
    if (fingerprint !== approvedFingerprint || !jobId || !record.jobs.some(job => job.id === jobId && job.kind === 'render'
      && job.revision === revision && job.state === 'running' && job.outputKind === mode && job.fingerprint === fingerprint)
      || mode === 'final' && (record.approval?.revision !== revision || record.approval.fingerprint !== fingerprint)) {
      throw new Error('渲染输入与已登记任务不符');
    }
    controller.signal.throwIfAborted();
    const manifestPath = path.join(root, `render-${jobId}.json`);
    await fs.writeFile(manifestPath, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
    const render = await renderVideo({ ...input, manifestPath, runId: jobId, expectedInputFingerprint: fingerprint,
      ...(mode === 'preview' && previewSeconds ? { previewSeconds } : {}) }, controller.signal);
    const outputParent = path.join(root, 'render');
    if (await fs.realpath(outputParent) !== outputParent) throw new Error('视频成品目录无效');
    const output = path.join(outputParent, jobId);
    await fs.mkdir(output);
    const files = [['film.mp4', render.videoPath], ['cover.png', render.coverPath], ['captions.srt', render.subtitlePath]] as const;
    const hashes = Object.fromEntries(await Promise.all(files.map(async ([name, source]) => {
      controller.signal.throwIfAborted();
      if (!source.startsWith(path.join(root, 'renders') + path.sep) || await fs.realpath(source) !== source
        || !(await fs.lstat(source)).isFile()) throw new Error('视频成品路径越界');
      const destination = path.join(output, name);
      await fs.copyFile(source, destination, constants.COPYFILE_EXCL);
      return [name, await digest(destination)] as const;
    })));
    const movie = path.join(output, 'film.mp4');
    const ffprobe = await resolveVideoTool('ffprobe', resources);
    const ffmpeg = await resolveVideoTool('ffmpeg', resources);
    const media = await execute(ffprobe, ['-v','error','-protocol_whitelist','file,pipe','-show_entries','stream=codec_type',
      '-of','json',movie], { timeout: 60000, signal: controller.signal, maxBuffer: 16384 });
    const streams = JSON.parse(media.stdout).streams as Array<{ codec_type: string }>;
    if (!streams.some(stream => stream.codec_type === 'video') || !streams.some(stream => stream.codec_type === 'audio')) {
      throw new Error('成片缺少视频或音频流');
    }
    await execute(ffmpeg, ['-v','error','-xerror','-protocol_whitelist','file,pipe','-i',movie,'-f','null','-'],
      { timeout: 300000, signal: controller.signal, maxBuffer: 16384 });
    await fs.writeFile(path.join(output, 'report.json'), JSON.stringify({
      renderer: 'workbench-video-adapter', fingerprint, fullDecode: 'pass', hashes, duration: render.duration,
    }), { flag: 'wx', mode: 0o600 });
    return { fingerprint };
  } finally {
    if (timer) clearInterval(timer);
    if (active) await fs.unlink(active).catch(() => {});
  }
}

try {
  process.stdout.write(JSON.stringify(await main()));
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : '视频执行组件未完成').slice(0, 1000));
  process.exitCode = 1;
}
