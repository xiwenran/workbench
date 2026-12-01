import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveVideoTool,verifyVideoRuntime } from './video-runtime.js';

export interface VideoRenderInput {
  projectRoot: string;
  manifestPath: string;
  runId?: string;
  previewSeconds?: number;
  /** Trusted packaged runtime root containing scripts/video and vendor/video. */
  runtimeRoot?: string;
  renderer?: 'autopilot' | 'handdraw' | 'material';
  /** Input digest of the approved preview, independent of preview duration. */
  expectedInputFingerprint?: string;
}
export interface VideoRenderResult {
  videoPath: string;
  coverPath: string;
  subtitlePath: string;
  reportPath: string;
  cacheHit: boolean;
  duration: number;
}
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const inside = (root: string, target: string) => target.startsWith(root + path.sep);
const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

/** Only declarative Autopilot data and project-owned local assets reach the renderer. */
export async function validateVideoRenderInput(input: VideoRenderInput, manifestData?: unknown): Promise<string> {
  const root = await fs.realpath(input.projectRoot);
  const manifest = await fs.realpath(input.manifestPath);
  if (!inside(root, manifest)) throw new Error('视频清单必须位于本视频项目内');
  if (input.runId && !/^[a-zA-Z0-9_-]{1,80}$/.test(input.runId)) throw new Error('无效渲染批次');
  if (input.previewSeconds !== undefined && (!Number.isFinite(input.previewSeconds) || input.previewSeconds <= 0 || input.previewSeconds > 600)) throw new Error('预览时长必须在 0 到 600 秒之间');
  const data = manifestData ?? JSON.parse(await fs.readFile(manifest, 'utf8'));
  const resource = input.runtimeRoot ?? repository;
  let materialRoot = resource;
  const style = { autopilot: 'B1', handdraw: 'HANDDRAW', material: 'MATERIAL' }[input.renderer ?? 'autopilot'];
  if (data.version !== 1 || data.style !== style) throw new Error(`当前渲染器需要 version 1 / ${style} 清单`);
  const files: string[] = [data.voice?.path, data.audio?.path, data.font, data.captionFont, data.music?.path].filter(Boolean);
  if (input.renderer === 'material') {
    materialRoot = await fs.access(path.join(resource,'material-video/tools/material-video')).then(()=>path.join(resource,'material-video'),error=>{
      if (error.code !== 'ENOENT') throw error;
      return resource;
    });
    const {validatePlan} = await import(pathToFileURL(path.join(materialRoot,'tools/material-video/manifest.mjs')).href);
    validatePlan(data);
    if (!data.audio?.path || data.ratio && data.ratio !== '16:9') throw new Error('动效视频需要旁白与横屏画幅。');
    for (const asset of Object.values(data.assets ?? {}) as Array<{path?:string}>) {
      if (typeof asset?.path !== 'string' || !asset.path) throw new Error('动效素材路径无效。');
      files.push(asset.path);
    }
  }
  for (const shot of data.shots ?? []) for (const layer of shot.layers ?? []) if (layer.type === 'image') files.push(layer.path);
  for (const action of data.actions ?? []) {
    if (action.path) files.push(action.path);
    if (action.outlineMask !== undefined) files.push(action.outlineMask);
    if (action.context?.path !== undefined) files.push(action.context.path);
  }
  if (data.hand?.path) files.push(data.hand.path);
  for (const layer of data.overlays ?? []) if (layer.kind === 'image' || layer.kind === 'waveform') files.push(layer.path);
  const fingerprints: string[] = [];
  for (const file of files) {
    if (typeof file !== 'string' || /^(?:[a-z]+:|[\\/])/i.test(file) || file.includes('\\')) throw new Error('素材必须使用项目内相对路径');
    if (file.startsWith('@b1/')) {
      const bundled = await fs.realpath(path.join(resource, 'vendor/video/stickman/assets/b1', file.slice(4)));
      if (!inside(path.join(resource, 'vendor/video/stickman/assets/b1'), bundled)) throw new Error('内置素材路径越界');
      fingerprints.push(hash(await fs.readFile(bundled))); continue;
    }
    const candidate = path.resolve(path.dirname(manifest), file);
    const resolved = await fs.realpath(candidate);
    if (!inside(root, resolved) || resolved !== candidate) throw new Error('素材路径越过本视频项目或指向链接');
    const entry = await fs.stat(resolved);
    if (!entry.isFile() || entry.nlink !== 1) throw new Error('素材必须为归属本视频的普通文件');
    fingerprints.push(hash(await fs.readFile(resolved)));
  }
  for (const owned of ['renders']) {
    const dir = path.join(root, owned);
    try { if ((await fs.lstat(dir)).isSymbolicLink()) throw new Error('渲染目录不能是符号链接'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const engine: string[] = [];
  const packaged=await verifyVideoRuntime(resource);if(packaged)engine.push(packaged);
  async function fingerprintDirectory(dir: string) {
    for (const entry of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '__pycache__') continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await fingerprintDirectory(file);
      else if (entry.isFile()) engine.push(hash(Buffer.concat([Buffer.from(path.relative(resource,file)),await fs.readFile(file)])));
    }
  }
  await fingerprintDirectory(path.join(resource, 'scripts/video'));
  if (input.renderer === 'material') {
    await fingerprintDirectory(path.join(materialRoot,'tools/material-video'));
    await fingerprintDirectory(path.join(materialRoot,'scripts/video'));
  }
  await fingerprintDirectory(path.join(resource, 'vendor/video'));
  if(!packaged){
    const packages=path.join(resource,'node_modules/@napi-rs');
    for(const name of (await fs.readdir(packages)).filter(name=>name==='canvas'||name.startsWith(`canvas-${process.platform}-${process.arch}`)).sort())await fingerprintDirectory(path.join(packages,name));
  }
  return hash(JSON.stringify({ data, fingerprints, engine, renderer: input.renderer ?? 'autopilot', previewSeconds: input.previewSeconds }));
}

export async function renderVideo(input: VideoRenderInput, signal?: AbortSignal): Promise<VideoRenderResult> {
  signal?.throwIfAborted();
  if (input.expectedInputFingerprint && input.expectedInputFingerprint !== await validateVideoRenderInput({ ...input, previewSeconds: undefined })) throw new Error('短样确认后的素材或渲染资源已变化，请重新预览');
  const fingerprint = await validateVideoRenderInput(input);
  const root = await fs.realpath(input.projectRoot);
  const cacheRoot = path.join(root, 'renders', fingerprint);
  await fs.mkdir(cacheRoot, { recursive: true });
  if (!inside(root, await fs.realpath(cacheRoot))) throw new Error('渲染输出路径越界');
  for (const entry of await fs.readdir(cacheRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const reportPath = path.join(cacheRoot, entry.name, 'report.json');
    try {
      const prior = JSON.parse(await fs.readFile(reportPath, 'utf8'));
      const result = prior.result as VideoRenderResult;
      if (!result || !prior.hashes || [result.videoPath, result.coverPath, result.subtitlePath].some(f => typeof f !== 'string')) continue;
      for (const f of [result.videoPath, result.coverPath, result.subtitlePath, reportPath]) if (!inside(cacheRoot, await fs.realpath(f))) throw new Error('缓存路径越界');
      const valid = await Promise.all([result.videoPath, result.coverPath, result.subtitlePath].map(async f => hash(await fs.readFile(f)) === prior.hashes[path.basename(f)]));
      if (prior.fingerprint === fingerprint && valid.every(Boolean)) { signal?.throwIfAborted(); return { ...result, reportPath, cacheHit: true }; }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  }
  const runId = input.runId ?? randomUUID();
  const output = path.join(cacheRoot, runId);
  await fs.mkdir(output); // Exclusive run directory: retry cannot overwrite a previous run.
  const runner = path.join(input.runtimeRoot ?? repository, 'scripts/video', input.renderer === 'material' ? 'render-material.mjs' : input.renderer === 'handdraw' ? 'render-native.mjs' : 'render-autopilot.mjs');
  const runtimeRoot = input.runtimeRoot ?? repository;
  const [ffmpeg, ffprobe] = await Promise.all([resolveVideoTool('ffmpeg', runtimeRoot), resolveVideoTool('ffprobe', runtimeRoot)]);
  const python = input.renderer === 'handdraw' ? await resolveVideoTool('python3', runtimeRoot) : undefined;
  const args = [runner, await fs.realpath(input.manifestPath), output, fingerprint];
  if (input.previewSeconds !== undefined) args.push(String(input.previewSeconds));
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, args, { shell: false, env: { ...process.env, FFMPEG: ffmpeg, FFPROBE: ffprobe, PATH:[path.dirname(ffmpeg),path.dirname(ffprobe),process.env.PATH].filter(Boolean).join(path.delimiter), ...(python ? { VIDEO_PYTHON: python } : {}), VIDEO_PYTHON_PACKAGES:path.join(runtimeRoot,'video/python-packages'), ELECTRON_RUN_AS_NODE: '1', PYTHONDONTWRITEBYTECODE: '1' }, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    // 登记渲染进程：宿主异常退出后，恢复流程据此确认旧渲染是否仍在运行。
    const activePath = path.join(cacheRoot, '..', `active-${runId}.json`);
    const registered = child.pid ? fs.writeFile(activePath, JSON.stringify({ pid: child.pid, host: os.hostname() }), { flag: 'wx', mode: 0o600 }).catch(() => undefined) : Promise.resolve();
    const stop = (force = false) => {
      if (!child.pid) return;
      try {
        if (process.platform === 'win32') {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { shell: false, stdio: 'ignore' });
          killer.on('error', () => child.kill());
        } else process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM');
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(); }
    };
    const abort = () => { stop(true); };
    child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000); });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.on('error', reject);
    child.on('close', code => {
      void registered.then(() => fs.unlink(activePath)).catch(() => undefined);
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason ?? new Error('渲染已取消'));
      else if (code !== 0) reject(new Error(`视频渲染失败：${stderr}`)); else resolve();
    });
  });
  const reportPath = path.join(output, 'report.json');
  const report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
  if (fingerprint !== await validateVideoRenderInput(input)) throw new Error('渲染期间输入素材已变化，本次结果未登记，请重新预览');
  return { ...report.result, reportPath, cacheHit: false };
}

/** 返回仍在本机运行的已登记渲染进程号；登记文件位于视频根目录的 renders/ 下。 */
export async function liveVideoRenderer(projectRoot: string): Promise<number | undefined> {
  const dir = path.join(projectRoot, 'renders');
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
    if (!/^active-[A-Za-z0-9-]+\.json$/.test(name)) continue;
    let owner: { pid?: unknown; host?: unknown };
    try { owner = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8')); } catch { continue; }
    if (owner.host !== os.hostname() || !Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 0) continue;
    try { process.kill(owner.pid as number, 0); return owner.pid as number; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') return owner.pid as number; }
  }
  return undefined;
}
