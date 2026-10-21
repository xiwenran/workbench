import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export class MobileDouyinError extends Error {}
export interface PhoneMusic { id: string; name: string; artist?: string; version?: string; seconds?: number }
interface ImageFile { path: string; sha256: string; extension: string }
export interface PhoneNote {
  id: string; name: string; images: ImageFile[]; sourceDirectory?: string; status: string;
  runId?: string; title?: string; tags?: string[]; coverText?: string; music?: PhoneMusic; musicFallback?: string;
  error?: string; cleanup?: { state: 'requested' | 'completed' | 'unknown'; targets: string[] };
}
interface PhoneProject { notes: PhoneNote[] }
interface PhonePreferences { music: PhoneMusic[]; selectedMusicId: string }
interface Receipt {
  status: string; images: Array<{ sha256: string }>; music_selection?: PhoneMusic;
  verification?: { editor_screenshot: string; editor_sha256: string; image_count: number;
    title: boolean; tags: boolean; cover?: boolean; music_retained?: boolean };
}
export interface MobileDouyinOptions {
  appDataDir: string; resourceRoot: string; codexHome: string;
  projectRoot(projectId: string): Promise<string>;
  runWorker?: (action: string, input: Record<string, unknown>, dataRoot: string) => Promise<void>;
  trash?: (targets: string[]) => Promise<void>;
  platform?: NodeJS.Platform;
}
const seedMusic: PhoneMusic[] = [
  { id: 'bgm-yuchuan', name: '不烧心BGM', artist: '语川', version: '剪辑版', seconds: 26 },
  { id: 'bgm-muyu', name: '不烧心BGM', artist: '沐语', version: '剪辑版', seconds: 39 },
  { id: 'xiloubiexu', name: '西楼别序', seconds: 227 }
];
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new MobileDouyinError('参数格式无效。');
  return value as Record<string, unknown>;
}
function text(value: unknown, label: string, limit = 4096): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\x00-\x1f]/.test(value)) throw new MobileDouyinError(`${label}无效。`);
  return value.trim();
}
function missing(error: unknown) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
async function readJson<T>(file: string, fallback: T): Promise<T> {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) as T; }
  catch (error) { if (missing(error)) return fallback; throw new MobileDouyinError('手机抖音记录无法读取，请保留原文件后检查。'); }
}
async function writeJson(file: string, value: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
  await fs.rename(tmp, file);
}
async function imageFile(file: string): Promise<ImageFile> {
  if (!path.isAbsolute(file)) throw new MobileDouyinError('请选择实际图片路径。');
  const absolute = path.resolve(file);
  if (absolute.split(path.sep).some(value => /^(\.git|\.ssh|\.env.*)$|credentials|secrets|\.(key|pem)$/i.test(value))) throw new MobileDouyinError('不能使用受保护路径。');
  if (await fs.realpath(absolute) !== absolute || !(await fs.lstat(absolute)).isFile()) throw new MobileDouyinError('图片必须是实际普通文件，不能通过链接读取。');
  const extension = path.extname(absolute).toLowerCase();
  if (!['.png', '.jpg', '.jpeg'].includes(extension)) throw new MobileDouyinError('目前只支持 PNG 和 JPG 图片。');
  const stat = await fs.stat(absolute);
  if (stat.size < 1 || stat.size > 40 * 1024 * 1024) throw new MobileDouyinError('单张图片必须介于 1 字节与 40 MB。');
  const data = await fs.readFile(absolute);
  const png = data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  const jpg = data[0] === 255 && data[1] === 216 && data[2] === 255;
  if (!(extension === '.png' ? png : jpg)) throw new MobileDouyinError('图片内容与扩展名不一致。');
  return { path: absolute, extension, sha256: createHash('sha256').update(data).digest('hex') };
}
function musicValue(input: unknown, id: string = randomUUID()): PhoneMusic {
  const data = object(input);
  return { id, name: text(data.name, '歌名', 100),
    ...(data.artist ? { artist: text(data.artist, '作者', 100) } : {}),
    ...(data.version ? { version: text(data.version, '版本', 100) } : {}),
    ...(typeof data.seconds === 'number' && Number.isSafeInteger(data.seconds) && data.seconds > 0 ? { seconds: data.seconds } : {}) };
}
export class MobileDouyinWorkspaceService {
  private readonly active = new Set<string>();
  private readonly backgroundErrors = new Map<string,string>();
  private readonly updates = new Map<string, Promise<unknown>>();
  readonly dataRoot: string;
  constructor(private readonly options: MobileDouyinOptions) { this.dataRoot = path.join(options.appDataDir, 'mobile-douyin'); }
  private async project(projectId: string) {
    const root = await fs.realpath(await this.options.projectRoot(text(projectId, '项目', 200)));
    return { root, file: path.join(this.dataRoot, 'projects', createHash('sha256').update(root).digest('hex') + '.json') };
  }
  private async serial<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.updates.get(key) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    this.updates.set(key, current);
    try { return await current; } finally { if (this.updates.get(key) === current) this.updates.delete(key); }
  }
  async preferences() {
    return readJson<PhonePreferences>(path.join(this.dataRoot, 'preferences.json'),
      { music: seedMusic.map(value => ({ ...value })), selectedMusicId: seedMusic[0]!.id });
  }
  async updateMusic(input: unknown) {
    return this.serial('music', async () => {
      const data = object(input); const prefs = await this.preferences();
      if (data.add) {
        if (prefs.music.length >= 30) throw new MobileDouyinError('常用音乐最多保留 30 首。');
        const music = musicValue(data.add); prefs.music.push(music); prefs.selectedMusicId = music.id;
      }
      if (data.selectedMusicId !== undefined) {
        const selected = text(data.selectedMusicId, '音乐', 100);
        if (!prefs.music.some(value => value.id === selected)) throw new MobileDouyinError('音乐不存在。');
        prefs.selectedMusicId = selected;
      }
      await writeJson(path.join(this.dataRoot, 'preferences.json'), prefs); return prefs;
    });
  }
  private async current(projectId: string) {
    const project = await this.project(projectId);
    return { ...project, state: await readJson<PhoneProject>(project.file, { notes: [] }) };
  }
  private statePath(runId: string) {
    if (!/^[a-f0-9]{8}$/.test(runId)) throw new MobileDouyinError('任务编号无效。');
    return path.join(this.dataRoot, 'states', runId + '.json');
  }
  private async live(note: PhoneNote) {
    if (!note.runId) return note;
    const receipt = await readJson<Receipt | null>(this.statePath(note.runId), null);
    return { ...note, ...(receipt ? { phase: receipt.status, verification: receipt.verification, actualMusic: receipt.music_selection } : {}),
      status: note.status === 'completed' || note.cleanup ? note.status : this.active.has(note.runId) ? 'running' : note.error || this.backgroundErrors.has(note.runId) ? 'failed' : receipt?.status ?? 'interrupted',
      ...(this.backgroundErrors.has(note.runId)?{error:this.backgroundErrors.get(note.runId)}:{}),
      timing: await readJson(this.statePath(note.runId).replace(/\.json$/, '.timing.json'), null) };
  }
  async workspace(projectId: string) {
    const current = await this.current(projectId);
    return { ...(await this.preferences()),
      binding: { name: 'mobile-douyin', path: path.join(this.options.codexHome, 'skills/mobile-douyin/SKILL.md') },
      notes: await Promise.all(current.state.notes.map(async note => ({ ...await this.live(note),
        previewUrl: `/api/mobile-douyin/notes/${note.id}/preview?projectId=${encodeURIComponent(projectId)}` }))) };
  }
  async addNote(projectId: string, input: unknown, fromPicker=false) {
    const project = await this.project(projectId);
    return this.serial(project.file, async () => {
      const data = object(input);
      if (Boolean(data.sourceDirectory) === Boolean(data.imagePaths)) throw new MobileDouyinError('请选择一套图片目录或一组成品图片。');
      let files: string[]; let sourceDirectory: string | undefined;
      if (data.sourceDirectory) {
        sourceDirectory = text(data.sourceDirectory, '资料目录');
        if (!path.isAbsolute(sourceDirectory) || sourceDirectory === os.homedir() || sourceDirectory === path.parse(sourceDirectory).root || await fs.realpath(sourceDirectory) !== sourceDirectory) throw new MobileDouyinError('请选择实际的独立笔记目录。');
        if(!fromPicker&&!sourceDirectory.startsWith(project.root+path.sep))throw new MobileDouyinError('请先通过左栏添加笔记，选择并登记这个项目外的目录。');
        const entries = await fs.readdir(sourceDirectory);
        files = entries.filter(name => /^\d+\.(png|jpe?g)$/i.test(name)).sort((a,b) => Number(path.parse(a).name)-Number(path.parse(b).name)).map(name => path.join(sourceDirectory!, name));
        if (files.some((file,index) => Number(path.parse(file).name) !== index)) throw new MobileDouyinError('封面从 0 开始，图片需要连续编号。');
        await this.checkDirectory(sourceDirectory, files);
      } else {
        if (!Array.isArray(data.imagePaths) || data.imagePaths.some(value => typeof value !== 'string')) throw new MobileDouyinError('成品图片清单无效。');
        files = data.imagePaths as string[];
        if (files.some(file => !path.resolve(file).startsWith(project.root + path.sep))) throw new MobileDouyinError('成品图片必须属于当前项目。');
      }
      if (files.length < 1 || files.length > 18 || new Set(files).size !== files.length) throw new MobileDouyinError('每篇需要 1 至 18 张不重复图片，第一张为封面。');
      const images = await Promise.all(files.map(imageFile));
      const state = await readJson<PhoneProject>(project.file, { notes: [] });
      const key = images.map(image => image.path + ':' + image.sha256).join('|');
      const existing = state.notes.find(note => note.images.map(image => image.path + ':' + image.sha256).join('|') === key);
      if (existing) return existing;
      const note: PhoneNote = { id: randomUUID(), name: data.name ? text(data.name, '笔记名称', 100) : path.basename(sourceDirectory ?? path.dirname(files[0]!)), images, sourceDirectory, status: 'queued' };
      state.notes.push(note); await writeJson(project.file, state); return note;
    });
  }
  private async checkDirectory(directory: string, images: string[]) {
    if (await fs.realpath(directory) !== directory || !(await fs.lstat(directory)).isDirectory()) throw new MobileDouyinError('套图目录已变化。');
    const expected = new Set(images.map(file => path.basename(file)));
    for (const name of await fs.readdir(directory)) {
      if (expected.has(name)) continue;
      if (!name.startsWith('._') || !expected.has(name.slice(2))) throw new MobileDouyinError('套图目录含其他文件，请先选择独立图片目录；不会移动其他资料。');
      const side = path.join(directory, name);
      if (!(await fs.lstat(side)).isFile() || !(await fs.readFile(side)).subarray(0,4).equals(Buffer.from('00051607','hex'))) throw new MobileDouyinError('套图目录含无法确认的附加文件。');
    }
  }
  private async note(projectId: string, noteId: string) {
    const current = await this.current(projectId);
    const note = current.state.notes.find(value => value.id === noteId);
    if (!note) throw new MobileDouyinError('本次笔记不存在。');
    return { ...current, note };
  }
  private async verifyImages(note: PhoneNote) {
    for (const image of note.images) if ((await imageFile(image.path)).sha256 !== image.sha256) throw new MobileDouyinError('本次原图已变化，停止执行和清理。');
    if (note.sourceDirectory) await this.checkDirectory(note.sourceDirectory, note.images.map(image => image.path));
  }
  private async worker(action: string, payload: Record<string, unknown>) {
    if (this.options.runWorker) return this.options.runWorker(action, payload, this.dataRoot);
    if ((this.options.platform ?? process.platform) !== 'darwin') throw new MobileDouyinError('目前仅适配 macOS 与已验证的小米手机。');
    await new Promise<void>((resolve, reject) => {
      const child = spawn('python3', [path.join(this.options.resourceRoot, 'scripts/worker.py'), '--data-root', this.dataRoot, action], { stdio: ['pipe','pipe','pipe'], shell: false,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'} });
      let output = ''; let errors = '';
      child.stdout.on('data', value => { output = (output + value).slice(-500000); });
      child.stderr.on('data', value => { errors = (errors + value).slice(-10000); });
      child.on('error', reject);
      child.on('close', code => {
        if (code === 0) resolve();
        else { let message = errors || '手机任务未完成，请检查手机页面。'; try { message = JSON.parse(output.trim()).error ?? message; } catch {} reject(new MobileDouyinError(message)); }
      });
      child.stdin.on('error', reject);
      child.stdin.end(JSON.stringify(payload));
    });
  }
  private payload(note: PhoneNote) {
    return { run_id: note.runId, source: path.join(this.dataRoot, 'source', note.runId!), title: note.title,
      tags: note.tags, cover_text: note.coverText, music: note.music, music_fallback: note.musicFallback };
  }
  async start(projectId: string, input: unknown) {
    const data = object(input); const noteId = text(data.noteId, '笔记', 100);
    return this.serial('phone', async () => {
      if (this.active.size) throw new MobileDouyinError('已有手机任务执行中，请等待结束。');
      if (!this.options.runWorker && (this.options.platform ?? process.platform) !== 'darwin') throw new MobileDouyinError('目前仅适配 macOS 与已验证的小米手机。');
      const project = await this.project(projectId);
      return this.serial(project.file, async () => {
        const current = await this.note(projectId, noteId); const note = current.note;
        if (note.runId) return this.live(note);
        await this.verifyImages(note);
        const title = text(data.title, '标题', 100);
        if ([...title.replace(/[，。！？、,.!?]/g,'')].length > 20) throw new MobileDouyinError('标题去标点后仍超过 20 字，请提供短标题。');
        if (!Array.isArray(data.tags) || data.tags.length !== 5 || data.tags.some(value => typeof value !== 'string' || !value.trim() || /[#\s]/.test(value)) || new Set(data.tags).size !== 5) throw new MobileDouyinError('请提供五个不重复话题，不带井号和空格。');
        const prefs = await this.preferences();
        note.music = data.music ? musicValue(data.music) : prefs.music.find(value => value.id === prefs.selectedMusicId)!;
        note.musicFallback = data.music && (note.music.artist || note.music.version) ? 'stop' : 'shortest-any';
        note.runId = randomUUID().replace(/-/g,'').slice(0,8); note.title = title; note.tags = data.tags as string[]; note.coverText = text(data.coverText,'封面课题',100);note.name=note.coverText;
        const stage = path.join(this.dataRoot, 'source', note.runId);
        await fs.mkdir(path.dirname(stage), { recursive: true }); await fs.mkdir(stage, { recursive: false });
        for (const [index,image] of note.images.entries()) {
          const copy=path.join(stage,index+image.extension);await fs.copyFile(image.path,copy);
          if((await imageFile(copy)).sha256!==image.sha256)throw new MobileDouyinError('原图在准备时发生变化，未开始手机操作。');
        }
        note.status = 'running'; delete note.error; await writeJson(current.file, current.state);
        this.launch(projectId, note.id, 'run', this.payload(note));
        return this.live(note);
      });
    });
  }
  private launch(projectId: string, noteId: string, action: string, payload: Record<string, unknown>) {
    const runId = String(payload.run_id); this.backgroundErrors.delete(runId);this.active.add(runId);
    void this.worker(action, payload).catch(async error => {
      const project = await this.project(projectId);
      await this.serial(project.file, async () => {
        const current = await this.note(projectId, noteId);
        current.note.error = error instanceof Error ? error.message : String(error); current.note.status = 'failed';
        await writeJson(current.file, current.state);
      });
    }).catch(error=>{this.backgroundErrors.set(runId,`任务结果记录未写入：${error instanceof Error?error.message:String(error)}`);})
      .finally(() => { this.active.delete(runId); });
  }
  async resume(projectId: string, noteId: string) {
    return this.serial('phone', async () => {
      const project=await this.project(projectId);
      return this.serial(project.file, async () => {
        const current = await this.note(projectId,noteId); const note = current.note;
        if (!note.runId) throw new MobileDouyinError('笔记尚未开始，请先提供标题和话题。');
        if (note.status === 'completed') return note;
        if (this.active.size) throw new MobileDouyinError('已有手机任务执行中。');
        if (note.cleanup) throw new MobileDouyinError('原图移动已有结果记录，请核对结果，不能重新操作手机。');
        await this.verifyImages(note); note.status='running'; delete note.error; await writeJson(current.file,current.state);
        this.launch(projectId,noteId,'resume',this.payload(note)); return this.live(note);
      });
    });
  }
  async review(projectId: string, noteId: string) {
    const { note } = await this.note(projectId,noteId);
    if (!note.runId || this.active.has(note.runId)) throw new MobileDouyinError('请先等待手机回查结束。');
    const state = await readJson<Receipt | null>(this.statePath(note.runId),null);
    if (!state || state.status !== 'content_verified' || !state.verification || state.verification.image_count !== note.images.length || !state.verification.title || !state.verification.tags) throw new MobileDouyinError('尚未完成文字和实际图片数回查。');
    if (state.images.length !== note.images.length || state.images.some((image,index) => image.sha256 !== note.images[index]!.sha256)) throw new MobileDouyinError('验收图片与本次登记不一致。');
    const file = state.verification.editor_screenshot;
    if (typeof file !== 'string' || !file.startsWith(this.dataRoot + path.sep) || await fs.realpath(file) !== file) throw new MobileDouyinError('验收截图路径无效。');
    const sha256 = createHash('sha256').update(await fs.readFile(file)).digest('hex');
    if (sha256 !== state.verification.editor_sha256) throw new MobileDouyinError('本次验收截图已经变化。');
    return { screenshot: file, screenshotSha256: sha256, imageCount: state.verification.image_count, music: state.music_selection };
  }
  async approve(projectId: string, input: unknown) {
    const data=object(input); const noteId=text(data.noteId,'笔记',100);
    return this.serial('phone',async () => {
      const project=await this.project(projectId);
      return this.serial(project.file,async () => {
        const current=await this.note(projectId,noteId);const note=current.note;
        if (note.status==='completed') return this.live(note);
        if (this.active.size || note.cleanup) throw new MobileDouyinError('本次任务已有执行或清理记录，请先核对结果。');
        const review=await this.review(projectId,noteId);
        if (data.visualConfirmed!==true || data.screenshotSha256!==review.screenshotSha256) throw new MobileDouyinError('请实际查看本次封面与音乐截图后确认。');
        await this.verifyImages(note);
        await this.worker('approve',{run_id:note.runId,screenshot_sha256:review.screenshotSha256});
        const receipt=await readJson<Receipt | null>(this.statePath(note.runId!),null);
        if (receipt?.status!=='verified' || !receipt.verification?.cover || !receipt.verification.music_retained) throw new MobileDouyinError('最终验收尚未确认，原图保留。');
        await this.verifyImages(note);
        const targets=note.images.map(image=>image.path);
        if(note.sourceDirectory)for(const image of note.images){
          const sidecar=path.join(note.sourceDirectory,'._'+path.basename(image.path));
          try {
            const stat=await fs.lstat(sidecar);
            if(!stat.isFile()||!(await fs.readFile(sidecar)).subarray(0,4).equals(Buffer.from('00051607','hex')))throw new MobileDouyinError('图片伴随文件已变化，停止移动。');
            targets.push(sidecar);
          } catch(error) { if(!missing(error))throw error; }
        }
        note.cleanup={state:'requested',targets};await writeJson(current.file,current.state);
        try {
          // macOS moves AppleDouble metadata with its image. Keep sidecars in
          // the receipt and post-check, but do not submit them a second time.
          const images=note.images.map(image=>image.path);
          if (this.options.trash) await this.options.trash(images);
          else { if ((this.options.platform??process.platform)!=='darwin') throw new MobileDouyinError('当前系统不支持已验收的废纸篓操作。'); await exec('/usr/bin/trash',images); }
          for (const target of targets) { try { await fs.lstat(target); throw new MobileDouyinError('部分原图仍在原处，请核对废纸篓。'); } catch(error) { if (!missing(error)) throw error; } }
          note.cleanup.state='completed';note.status='completed';delete note.error;
          await writeJson(current.file,current.state);return this.live(note);
        } catch(error) {
          note.cleanup.state='unknown';note.error=error instanceof Error?error.message:String(error);await writeJson(current.file,current.state);
          throw new MobileDouyinError('草稿已验收，原图移动结果需核对；不会重新保存或再次移动。');
        }
      });
    });
  }
  async preview(projectId: string,noteId: string) {
    const {note}=await this.note(projectId,noteId);const first=note.images[0]!;
    const file=note.runId ? path.join(this.dataRoot,'source',note.runId,'0'+first.extension) : first.path;
    if (!note.runId && (await imageFile(file)).sha256!==first.sha256) throw new MobileDouyinError('封面已变化。');
    return { bytes:await fs.readFile(file),contentType:first.extension==='.png'?'image/png':'image/jpeg' };
  }
  async execute(projectId: string,operation: string,input: unknown):Promise<unknown> {
    const args=object(input);
    switch(operation) {
      case 'workspace':return this.workspace(projectId);
      case 'add_note':return this.addNote(projectId,args);
      case 'start':return this.start(projectId,args);
      case 'status':return this.live((await this.note(projectId,text(args.noteId,'笔记',100))).note);
      case 'resume':return this.resume(projectId,text(args.noteId,'笔记',100));
      case 'review':return this.review(projectId,text(args.noteId,'笔记',100));
      case 'approve_visual':return this.approve(projectId,args);
      default:throw new MobileDouyinError('不支持的手机抖音操作。');
    }
  }
}
