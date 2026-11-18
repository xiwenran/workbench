import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { RongjingWorker, confinedFile, imageDimensions } from './rongjing-worker.js';
import { allocateDewatermarkFile, allocateUniqueDirectory, cleanFilename, copyPublishedTree, sanitizeSourceName, uniqueTemplateLabels } from './rongjing-output-paths.js';
import {RongjingBackupService,type RongjingBackupPreferencesAccess} from './rongjing-backup.js';

type ProductionFile = { path: string; dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number; output?: string };
type ProductionUse = { files: Map<string, ProductionFile>; inputs: Set<string> };
export interface RongjingTemplateInput { backgroundId?: string; name: string; category?: string; points: number[][]; templateType: 'screen'|'document_paper'; outputWidth?: number; outputHeight?: number }
export interface RongjingTemplateDTO { key: string; name: string; category: string; templateType: 'screen'|'document_paper'; points: number[][]; outputWidth: number; outputHeight: number; width: number; height: number; backgroundUrl: string }
export type RongjingSource = {sourceId: string} | {artifactId: string; imageIndex: number};
export interface RongjingBatchInput { groups: {id: string; name: string; sources: RongjingSource[]; templateKeys: string[]}[]; format: 'PNG'|'JPEG'; fit: 'stretch'|'contain'|'cover'; maxWidth?: number; realismEnabled: boolean; realismStrength: number; diversify?: 'none'|'low'|'medium'|'high'; outputDirectory?: string }
export interface RongjingCollageTemplate { name: string; layout: 'grid'|'horizontal'|'vertical'|'hero'; rows: number; cols: number; gap: number; padding: number; backgroundColor: string; cellAspectRatio: number; outputWidth: number; outputHeight: number; outputCount: number }
export interface RongjingAIInput { target: string; device: string; scene: string; greenscreen: boolean; decor: string; light: string; angle: string; extra: string; aspectRatio: '1:1'|'16:9'|'9:16'|'4:3'|'3:4'; count: number }
export interface RongjingVideoOptions { realismEnabled: boolean; realismStrength: number; maxWidth: 0|1920|2560|3840 }
export type RongjingOperationInput = (
  | { kind: 'office'; assetIds: string[]; documentType: 'ppt'|'word'; maxPages: number; backend: 'auto'|'ppt_mac'|'word_mac'|'libreoffice'|'ppt_com'|'word_com' }
  | { kind: 'collage'; sources: RongjingSource[]; template: RongjingCollageTemplate; format: 'PNG'|'JPEG'; diversify?: 'none'|'low'|'medium'|'high'; backgroundId?: string; backgroundBlur?: number; sourceName?: string }
  | { kind: 'dewatermark'; sources: RongjingSource[]; strength: 'low'|'medium'|'high'; format: 'PNG'|'JPEG'|'original' }
  | ({ kind: 'video'; assetIds: string[]; templateKeys: string[] } & RongjingVideoOptions)
  | ({ kind: 'page-video'; groups: RongjingBatchInput['groups']; holdSeconds: number; turnSeconds: number; fps: number; direction: 'right_to_left'|'left_to_right'; musicMode: 'none'|'fixed'|'random'; musicIds: string[]; musicVolume: number } & RongjingVideoOptions)
  | ({ kind: 'ai-background' } & RongjingAIInput)
) & { outputDirectory?: string };
export interface RongjingAsset { assetId: string; name: string; kind: 'office'|'video'|'audio'; bytes: number }
export interface RongjingAIConnection { apiKey: string|null; baseUrl: string; model: string }
export type RongjingAIConnectionReader = ()=>Promise<RongjingAIConnection>;
export type RongjingCachePreferencesReader = ()=>Promise<{autoCleanup:boolean;retentionDays:number}>;
export type RongjingBackgroundRef = {backgroundId:string;templateKey?:never}|{templateKey:string;backgroundId?:never};
export type RongjingTemplateDetectInput = RongjingBackgroundRef & {templateType:'screen'|'document_paper'};
export type RongjingTemplatePreviewInput = RongjingTemplateDetectInput & {sourceBackgroundId:string;points:number[][];fit:'stretch'|'contain'|'cover'};
export type RongjingPreviewInput = {kind:'dewatermark';source:RongjingSource;strength:'low'|'medium'|'high'} | {kind:'page-video';sources:RongjingSource[];templateKeys:string[];direction:'right_to_left'|'left_to_right';realismEnabled:boolean;realismStrength:number;musicMode:'none'|'fixed'|'random';musicIds:string[];musicVolume:number};
export interface RongjingPreviewJob {previewId:string;projectId:string;kind:'dewatermark'|'page-video';status:'running'|'completed'|'cancelled'|'failed';progress?:{done:number;total:number};previewUrl?:string;sourcePreviewUrl?:string;width?:number;height?:number;error?:string;expiresAt:number}
export interface RongjingJob { id: string; projectId: string; kind?: RongjingOperationInput['kind']; status: 'running'|'completed'|'cancelled'|'failed'; total: number; completed: number; progress?: {done:number;total:number}; results: {id: string; groupId: string; templateKey: string; artifactId: string; imagePath: string; previewUrl: string; kind?: 'image'|'video'; sourceKey?: string; sourceName?: string; publishRel?: string; outputName?: string}[]; outputDirectory?: string; error?: string; cleanupWarning?: string; updatedAt?: number }
export const rongjingCapabilities = { templates: true, createTemplate: true, editTemplate: true, deleteTemplate: true, autoDetect: true, templatePreview: true, imageBatch: true, imageImport: true, resolution: true, templateOutputSize: true, realism: true, folder: false, video: true, pageVideo: true, bgm: true, office: true, collage: true, collageBackground: true, collageTemplates: true, diversify: true, aiBackground: true, dewatermark: true,backup:true,restore:true,cacheStats:true,manualCacheCleanup:true,dewatermarkPreview:true,pageVideoPreview:true };

type OwnedDirectory = { root: string; dev: number; ino: number };
async function ownedDirectory(root:string):Promise<OwnedDirectory> {
  const info=await fs.lstat(root);
  if(!info.isDirectory()||await fs.realpath(root)!==root)throw new Error('临时目录包含异常链接');
  return {root,dev:info.dev,ino:info.ino};
}
async function removeOwnedDirectory(directory:OwnedDirectory) {
  const current=await ownedDirectory(directory.root);
  if(current.dev!==directory.dev||current.ino!==directory.ino)throw new Error('临时目录身份已变化');
  await fs.rm(directory.root,{recursive:true});
}

export class RongjingWorkspace {
  private jobs = new Map<string, {job: RongjingJob; controller: AbortController; keys: Set<string>;done?:Promise<void>}>();
  private gate: Promise<void> = Promise.resolve();
  private sessionInputRoot?: Promise<OwnedDirectory>;
  private sessionInputs = new Map<string, string>();
  private productionUse = new Map<string, ProductionUse>();
  private directResults = new Map<string, {jobId:string;file:string;dev:number;ino:number;size:number;mtimeMs:number}>();
  private stopping?: Promise<void>;
  private previews = new Map<string,string>();
  private previewJobs=new Map<string,{job:RongjingPreviewJob;controller:AbortController;done?:Promise<void>}>();
  readonly backup:RongjingBackupService;
  private imageCredentials?: RongjingAIConnectionReader;
  private imageGenerator?: (projectId:string,input:RongjingAIInput,signal:AbortSignal)=>Promise<import('./types.js').ImageGenerateResult>;
  private cachePreferences?: RongjingCachePreferencesReader;
  private protocolVersion=0;
  private collageBackgroundSupported=false;
  setImageCredentialsReader(reader:RongjingAIConnectionReader) {this.imageCredentials=reader;}
  setImageGenerator(generate:NonNullable<RongjingWorkspace['imageGenerator']>) {this.imageGenerator=generate;}
  private async textPreferencesFile() {
    const root=path.join(this.engine().dataRoot,'preferences');await fs.mkdir(root,{recursive:true});
    if(await fs.realpath(root)!==root)throw new Error('常用文字目录包含异常链接');
    const file=path.join(root,'collage-texts.json');
    try{const info=await fs.lstat(file);if(!info.isFile()||info.isSymbolicLink())throw new Error('常用文字文件包含异常链接');}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    return file;
  }
  async commonTexts() {
    const file=await this.textPreferencesFile();let texts:unknown;
    try{texts=JSON.parse(await fs.readFile(file,'utf8'));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {texts:[] as string[]};throw new Error('常用文字读取失败，请检查本机存储');}
    return {texts:this.validateCommonTexts(texts)};
  }
  private validateCommonTexts(value:unknown) {
    if(!Array.isArray(value)||value.length>20||value.some(text=>typeof text!=='string'||!text.trim()||text.length>200))throw new Error('常用文字最多保存二十条，每条一至二百字');
    return [...new Set((value as string[]).map(text=>text.trim()))];
  }
  async saveCommonTexts(value:unknown) {
    const texts=this.validateCommonTexts(value),file=await this.textPreferencesFile(),temporary=`${file}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary,JSON.stringify(texts),{flag:'wx',mode:0o600});await fs.rename(temporary,file);return {texts};
  }
  setCachePreferencesReader(reader:RongjingCachePreferencesReader) {this.cachePreferences=reader;}
  setBackupPreferences(access:RongjingBackupPreferencesAccess){this.backup.setPreferences(access);}
  private async exclusive<T>(action:()=>Promise<T>):Promise<T> {
    const before=this.gate; let release!:()=>void;
    this.gate=new Promise(resolve=>{release=resolve;});
    await before;
    try {return await action();} finally {release();}
  }
  stop() {
    return this.stopping ??= (async () => {
      for (const task of [...this.jobs.values(), ...this.previewJobs.values()]) {
        if (task.job.status === 'running') task.controller.abort();
      }
      await this.gate;
      const tasks = [...this.jobs.values(), ...this.previewJobs.values()];
      for (const task of tasks) if (task.job.status === 'running') task.controller.abort();
      await Promise.allSettled(tasks.map(task => task.done));
      if (!this.sessionInputRoot) return;
      await removeOwnedDirectory(await this.sessionInputRoot);
    })();
  }
  private async inputDirectory(projectId: string, kind: 'assets' | 'sources') {
    if (this.stopping) throw new Error('工作台正在关闭');
    const project = await this.projectPath(projectId);
    const {root} = await (this.sessionInputRoot ??= fs.realpath(tmpdir()).then(directory => fs.mkdtemp(path.join(directory, 'workbench-rongjing-input-'))).then(ownedDirectory));
    return path.join(root, createHash('sha256').update(project).digest('hex'), kind);
  }
  constructor(private worker: RongjingWorker | undefined, private projectPath: (id:string)=>Promise<string>, private artifactSource: (projectId:string,source:RongjingSource)=>Promise<string>) {
    this.backup=new RongjingBackupService(()=>this.engine(),()=>[...this.jobs.values()].some(e=>e.job.status==='running')||[...this.previewJobs.values()].some(e=>e.job.status==='running'),(name,payload)=>this.exclusive(()=>this.action(name,payload)));
  }
  private engine() { if (!this.worker) throw new Error('当前版本尚未准备图片合成资源'); return this.worker; }
  private dto(t:any):RongjingTemplateDTO { return {key:t.key,name:t.name,category:t.category,templateType:t.template_type,points:t.screen_points,outputWidth:t.output_width ?? 0,outputHeight:t.output_height ?? 0,width:t.background.width,height:t.background.height,backgroundUrl:`/api/rongjing/templates/${encodeURIComponent(t.key)}/background`}; }
  private listing?:Promise<any>;
  private listTemplatesRaw() { const engine=this.engine(); if(!this.listing){ const pending=engine.run('list-templates',[]); this.listing=pending; pending.catch(()=>{ if(this.listing===pending) this.listing=undefined; }); } return this.listing; }
  private async rawTemplates() { const result=await this.listTemplatesRaw();this.protocolVersion=result.workspace_version??0;this.collageBackgroundSupported=result.capabilities?.collageBackground===true; if (!Array.isArray(result.templates)) throw new Error('模板列表格式不正确'); return result.templates as any[]; }
  async listTemplates() {
    const unavailable=Object.fromEntries(Object.keys(rongjingCapabilities).map(k=>[k,false])) as typeof rongjingCapabilities;
    if(!this.worker) return {available:false,capabilities:unavailable,templates:[] as RongjingTemplateDTO[],message:'当前版本尚未准备图片合成资源'};
    const result=await this.listTemplatesRaw();
    this.protocolVersion=result.workspace_version??0;this.collageBackgroundSupported=result.capabilities?.collageBackground===true;
    if(!Array.isArray(result.templates)) throw new Error('模板列表格式不正确');
    const current=result.workspace_version>=2;
    const capabilities={...unavailable,templates:true};
    if(current) for(const key of ['createTemplate','editTemplate','imageBatch','imageImport','resolution','templateOutputSize','realism'] as const) capabilities[key]=true;
    if(result.workspace_version>=3) for(const key of Object.keys(capabilities) as (keyof typeof capabilities)[]) if(typeof result.capabilities?.[key]==='boolean') capabilities[key]=result.capabilities[key];
    return {available:true,capabilities,templates:result.templates.map((t:any)=>this.dto(t)),...(!current?{message:'当前图片处理资源仅支持模板浏览，请更新运行资源后使用编辑和批量导出'}:{})};
  }
  private async upload(directory:string,data:string|Buffer) {
    if (!Buffer.isBuffer(data)&&(typeof data!=='string'||data.length>28_000_000||!/^data:image\/(png|jpeg|jpg|webp|bmp|tiff|tif|x-ms-bmp);base64,[A-Za-z0-9+/=]+$/.test(data))) throw new Error('请选择 20 MB 以内的 PNG、JPEG、BMP、WebP 或 TIFF 图片');
    const bytes=Buffer.isBuffer(data)?data:Buffer.from(data.slice(data.indexOf(',')+1),'base64'), info=imageDimensions(bytes);
    if(bytes.length>20*1024*1024||info.width*info.height>40_000_000) throw new Error('图片过大，请缩小后重试');
    await fs.mkdir(directory,{recursive:true}); if(await fs.realpath(directory)!==directory) throw new Error('图片目录包含符号链接');
    const id=`${randomUUID()}.${info.extension}`, file=path.join(directory,id);
    await fs.writeFile(file,bytes,{flag:'wx'});
    await this.engine().run('inspect-image',['--input',file]);
    return {id,width:info.width,height:info.height};
  }
  async uploadBackground(data:string) { const value=await this.upload(path.join(this.engine().dataRoot,'uploads'),data); return {backgroundId:value.id,width:value.width,height:value.height,previewUrl:`/api/rongjing/backgrounds/${value.id}`}; }
  private async storedFile(directory:string,id:string) { if(typeof id!=='string'||! /^[a-f0-9-]+\.(png|jpg|webp|bmp|tif|tiff)$/.test(id)) throw new Error('图片标识无效'); return confinedFile(directory,path.join(directory,id)); }
  async background(id:string) { return this.storedFile(path.join(this.engine().dataRoot,'uploads'),id); }
  async templateBackground(key:string) { const t=(await this.rawTemplates()).find(t=>t.key===key); if(!t) throw new Error('模板不存在'); return confinedFile(path.join(this.engine().dataRoot,'backgrounds'),t.background_path); }
  async saveTemplate(input:RongjingTemplateInput,key?:string) {
    return this.exclusive(()=>this.saveTemplateLocked(input,key));
  }
  private async saveTemplateLocked(input:RongjingTemplateInput,key?:string) {
    if(key&&[...this.jobs.values()].some(v=>v.job.status==='running'&&v.keys.has(key))) throw new Error('模板正在用于批量导出，请完成或停止任务后再编辑');
    if(!input||typeof input.name!=='string'||!input.name.trim()||!['screen','document_paper'].includes(input.templateType)) throw new Error('模板信息不完整');
    const bg=input.backgroundId ? await this.background(input.backgroundId) : key ? await this.templateBackground(key) : undefined;
    if(!bg) throw new Error('请选择背景图片');
    const args=['--bg',bg,'--name',input.name.trim(),'--category',input.category?.trim()||'未分类','--template-type',input.templateType,'--points',JSON.stringify(input.points),'--output-width',String(input.outputWidth??0),'--output-height',String(input.outputHeight??0)];
    if(key) args.push('--template-key',key);
    const result=await this.engine().run(key?'update-template':'create-template',args);
    return {template:this.dto(result.template)};
  }
  async uploadSource(projectId:string,data:string|Buffer,name?:string) {
    const directory=await this.inputDirectory(projectId,'sources');
    const value=await this.upload(directory,data);
    if(typeof name==='string'&&name.trim()) await fs.writeFile(`${path.join(directory,value.id)}.name.txt`,name.trim().slice(0,180),{flag:'wx'});
    this.sessionInputs.set(`${projectId}:${value.id}`,directory);
    return {sourceId:value.id,width:value.width,height:value.height,previewUrl:`/api/projects/${encodeURIComponent(projectId)}/rongjing/sources/${value.id}`};
  }
  private async sourceOriginalName(projectId:string,id:string) {
    try { const value=(await fs.readFile(`${await this.sourceFile(projectId,id)}.name.txt`,'utf8')).trim(); return value||undefined; }
    catch { return undefined; }
  }
  private async assetMeta(projectId:string,id:string,kinds:RongjingAsset['kind'][]) {
    const file=await this.assetFile(projectId,id,kinds);
    return JSON.parse(await fs.readFile(`${file}.json`,'utf8')) as RongjingAsset;
  }
  async sourceFile(projectId:string,id:string) {
    const directory=this.sessionInputs.get(`${projectId}:${id}`)??path.join(await this.projectPath(projectId),'.rongjing','sources');
    return this.storedFile(directory,id);
  }
  async resultFile(projectId:string,jobId:string,index:number) {
    const job=await this.readJob(projectId,jobId), result=job.results[index];
    if(job.outputDirectory)throw new Error('请到成品保存目录查看文件');
    if(!result)throw new Error('成品不存在');
    const project=await this.projectPath(projectId);
    return confinedFile(path.join(project,'visuals'),path.join(project,result.imagePath));
  }
  async readDirectBackground(projectId:string,jobId:string,index:number) {
    const job=await this.readJob(projectId,jobId);
    if(!job.outputDirectory)return undefined;
    const result=job.results[index];
    const identity=result&&this.directResults.get(result.id);
    const target=result&&path.join(job.outputDirectory,result.imagePath);
    if(!target||!identity||identity.jobId!==job.id||identity.file!==target)throw new Error('请到成品保存目录查看文件');
    const file=await fs.open(await confinedFile(job.outputDirectory,target),constants.O_RDONLY|constants.O_NOFOLLOW);
    const unchanged=async()=>{
      const info=await file.stat();
      return info.isFile()&&info.dev===identity.dev&&info.ino===identity.ino&&info.size===identity.size&&info.mtimeMs===identity.mtimeMs;
    };
    try {
      if(identity.size>20*1024*1024||!await unchanged())throw new Error('成品已变化，请到保存目录查看');
      const bytes=Buffer.alloc(identity.size);
      let offset=0;
      while(offset<bytes.length) {
        const {bytesRead}=await file.read(bytes,offset,bytes.length-offset,offset);
        if(!bytesRead)throw new Error('成品已变化，请到保存目录查看');
        offset+=bytesRead;
      }
      if(!await unchanged())throw new Error('成品已变化，请到保存目录查看');
      const contentType=imageDimensions(bytes).extension==='jpg'?'image/jpeg':'image/png';
      return {bytes,contentType};
    }finally{await file.close();}
  }
  private async outputFolder(value: unknown) {
    if(typeof value!=='string'||!path.isAbsolute(value)||value.includes('\0'))throw new Error('请选择导出文件夹');
    const target=await fs.realpath(value).catch(()=>{throw new Error('导出文件夹不存在');});
    if(!(await fs.stat(target)).isDirectory())throw new Error('导出位置不是文件夹');
    return target;
  }
  async copyResults(projectId:string,jobId:string,directory:string) {
    return this.exclusive(()=>this.copyResultsLocked(projectId,jobId,directory));
  }
  private async copyResultsLocked(projectId:string,jobId:string,directory:string) {
    const target=await this.outputFolder(directory);
    const job=await this.readJob(projectId,jobId); if(job.status!=='completed'||!job.results.length) throw new Error('任务尚未生成可导出的成品');
    if(job.outputDirectory) {
      if(target!==job.outputDirectory)throw new Error('本批成品已直接保存，请从原保存目录使用');
      const files=await Promise.all(job.results.map(result=>confinedFile(target,path.join(target,result.imagePath))));
      return {directory:target,files};
    }
    const resolved=await Promise.all(job.results.map((_,index)=>this.resultFile(projectId,jobId,index)));
    const files=await copyPublishedTree(target,job.results,async imagePath=>{
      const index=job.results.findIndex(result=>result.imagePath===imagePath);
      if(index<0) throw new Error('成品不存在');
      return resolved[index]!;
    });
    for (const [index, file] of files.entries()) await this.recordProductionFile(job, file, resolved[index]!);
    return {directory:target,files};
  }

  private async recordProductionFile(job: RongjingJob, file: string, output?: string) {
    const use = this.productionUse.get(job.id) ?? { files: new Map<string, ProductionFile>(), inputs: new Set<string>() };
    this.productionUse.set(job.id, use);
    if (!output) use.inputs.add(file);
    if (!/\.(pptx?|png|jpe?g|webp)$/i.test(file)) return;
    if (!output && this.sessionInputs.get(`${job.projectId}:${path.basename(file)}`) !== path.dirname(file)) return;
    const info = await fs.lstat(file);
    if (info.isFile() && info.nlink === 1 && await fs.realpath(file) === file) {
      use.files.set(file, { path: file, dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, output });
    }
  }

  async releaseUploadedProduction(projectId: string, jobIds: string[], uploaded: string[], inUse: string[] = []) {
    return this.exclusive(async () => {
      const held = (reason: string) => ({ state: 'kept' as const, removed: [], reason });
      const eligible = new Map([...this.productionUse].filter(([id]) => {
        const job = this.jobs.get(id)?.job;
        return job?.projectId === projectId && job.status === 'completed' && (!jobIds.length || jobIds.includes(id));
      }));
      if (!jobIds.length && ![...eligible.values()].some(use => uploaded.some(file => use.files.get(file)?.output))) {
        return { state: 'none' as const, removed: [] };
      }
      if (jobIds.some(id => !eligible.has(id)) || !uploaded.length) return held('制作任务未完成或本次会话缺少文件归属记录');
      const used = new Set(uploaded), usedAsInput = new Set<string>(), related = new Map<string, ProductionFile[]>();
      let advanced = true;
      while (advanced) {
        advanced = false;
        for (const [id, use] of eligible) {
          if (related.has(id)) continue;
          const output = [...use.files.values()].filter(file => file.output);
          const covered = new Set(output.filter(file => used.has(file.path)).map(file => file.output));
          const job = this.jobs.get(id)!.job;
          const intermediateOffice = job.kind === 'office' && output.some(file => usedAsInput.has(file.path));
          const completeOutput = output.every(file => covered.has(file.output));
          if (!output.length || (!intermediateOffice && !completeOutput)) continue;
          if (completeOutput) related.set(id, [...use.files.values()]);
          else {
            const directory = job.outputDirectory ?? await this.projectPath(projectId);
            const assets = new Set(job.results.filter(result => covered.has(path.join(directory, result.imagePath)))
              .map(result => result.sourceKey));
            related.set(id, [...use.files.values()].filter(file => file.output ? covered.has(file.output) : assets.has(path.basename(file.path))));
          }
          for (const file of use.inputs) {
            used.add(file);
            usedAsInput.add(file);
          }
          advanced = true;
        }
      }
      if (jobIds.some(id => !related.has(id))) return held('制作任务与上传成品不属于同一完整链路');
      const files = new Map<string, ProductionFile>();
      for (const selected of related.values()) for (const file of selected) files.set(file.path, file);
      if (!uploaded.some(file => files.get(file)?.output)) return held('上传文件与本批制作成品未全部对应');
      if (inUse.some(file => files.has(file))) return held('本批文件还有其他上传任务引用');
      for (const [id, use] of this.productionUse) {
        if (!related.has(id) && ([...use.inputs].some(file => files.has(file)) ||
          [...use.files.keys()].some(file => files.has(file)))) return held('本批文件还有其他制作任务引用');
      }
      const removed: string[] = [], errors: string[] = [];
      for (const file of files.values()) {
        try {
          const info = await fs.lstat(file.path);
          if (!info.isFile() || info.nlink !== 1 || await fs.realpath(file.path) !== file.path ||
              info.dev !== file.dev || info.ino !== file.ino || info.size !== file.size || info.mtimeMs !== file.mtimeMs || info.ctimeMs !== file.ctimeMs) {
            throw new Error('文件身份已变化，保留');
          }
          await fs.unlink(file.path);
          removed.push(file.path);
          const key = `${projectId}:${path.basename(file.path)}`;
          if (this.sessionInputs.get(key) === path.dirname(file.path)) this.sessionInputs.delete(key);
          for (const id of related.keys()) this.productionUse.get(id)?.files.delete(file.path);
        } catch (error) {
          errors.push(`${file.path}: ${(error as NodeJS.ErrnoException).code === 'ENOENT' ? '原路径已不存在' : (error as Error).message}`);
        }
      }
      if (!errors.length) for (const id of related.keys()) {
        if (!this.productionUse.get(id)?.files.size) this.productionUse.delete(id);
      }
      return { state: errors.length ? 'partial' as const : 'released' as const, removed, ...(errors.length ? { errors } : {}) };
    });
  }
  job(projectId:string,id:string) { const entry=this.jobs.get(id); if(!entry||entry.job.projectId!==projectId) throw new Error('批量任务不存在'); return structuredClone(entry.job); }
  cancel(projectId:string,id:string) { this.job(projectId,id); const entry=this.jobs.get(id)!; if(entry.job.status==='running') entry.controller.abort(); return this.job(projectId,id); }
  private async action(action:string,payload:unknown,signal?:AbortSignal,extra?:{secrets?:unknown;onProgress?:(done:number,total:number)=>void;output?:string}) {
    const engine=this.engine(), output=extra?.output??path.join(path.dirname(engine.dataRoot),`${path.basename(engine.dataRoot)}-workspace-runs`,randomUUID());
    await fs.mkdir(output,{recursive:true}); if(await fs.realpath(output)!==output) throw new Error('处理目录包含符号链接');
    this.listing=undefined;
    try { return await engine.run('workspace',['--action',action,'--output',output],signal,{payload,secrets:extra?.secrets,onProgress:extra?.onProgress}); } finally { this.listing=undefined; }
  }
  private async activity(action:'activity-begin'|'activity-end'|'activity-renew',id:string,extra:Record<string,unknown>={}) {
    if(!this.protocolVersion)await this.rawTemplates();
    if(this.protocolVersion<4)return {ok:true,expiresAt:Date.now()+90000};
    return this.action(action,{id,pid:process.pid,...extra});
  }
  private async finishActivity(job:RongjingJob) {
    try {await this.activity('activity-end',job.id);}catch {job.status='failed';job.error='处理结果已保留，但操作占用尚未释放，请重开后检查';}
  }
  previewJob(projectId:string,id:string) {
    const entry=this.previewJobs.get(id);if(!entry||entry.job.projectId!==projectId)throw new Error('预览不存在或不属于当前项目');return structuredClone(entry.job);
  }
  async cancelPreview(projectId:string,id:string){
    this.previewJob(projectId,id);const entry=this.previewJobs.get(id)!;
    if(entry.job.status==='running'){entry.controller.abort();await entry.done;}
    else if(entry.job.status==='completed')await this.activity('activity-end',id);
    return this.previewJob(projectId,id);
  }
  async leasePreview(projectId:string,id:string,playing:boolean){this.previewJob(projectId,id);if(typeof playing!=='boolean')throw new Error('预览占用状态无效');const value=await this.activity('activity-renew',id,{playing});return {expiresAt:value.expiresAt};}
  async startPreview(projectId:string,input:RongjingPreviewInput):Promise<RongjingPreviewJob>{
    if(this.stopping)throw new Error('工作台正在关闭');
    const capabilities=(await this.listTemplates()).capabilities;
    if(!input||!['dewatermark','page-video'].includes(input.kind))throw new Error('预览类型无效');
    if(input.kind==='dewatermark'?!capabilities.dewatermarkPreview:!capabilities.pageVideoPreview)throw new Error('当前图片资源尚未支持这项预览，请更新运行资源');
    if(input.kind==='dewatermark'&&!['low','medium','high'].includes(input.strength))throw new Error('预览强度无效');
    const id=randomUUID(),job:RongjingPreviewJob={previewId:id,projectId,kind:input.kind,status:'running',expiresAt:Date.now()+90000},controller=new AbortController();
    this.previewJobs.set(id,{job,controller});
    const done=this.runPreview(job,structuredClone(input),controller.signal);this.previewJobs.get(id)!.done=done;return structuredClone(job);
  }
  private async runPreview(job:RongjingPreviewJob,input:RongjingPreviewInput,signal:AbortSignal){
    let began=false;
    let scratch:OwnedDirectory|undefined;
    try{
      await this.activity('activity-begin',job.previewId,{kind:'preview-generation'});began=true;
      const project=await this.projectPath(job.projectId),parent=path.join(this.engine().dataRoot,'preview-work');
      await fs.mkdir(parent,{recursive:true});
      if(await fs.realpath(parent)!==parent)throw new Error('预览工作目录包含符号链接');
      const work=path.join(parent,job.previewId);
      await fs.mkdir(work);
      scratch=await ownedDirectory(work);
      const refs=input.kind==='dewatermark'?[input.source]:input.sources;
      if(!Array.isArray(refs)||refs.length<(input.kind==='dewatermark'?1:2))throw new Error('请选择足够的有效页面图片');
      const sources:string[]=[];
      for(const ref of refs){signal.throwIfAborted();const original='sourceId' in ref?await this.sourceFile(job.projectId,ref.sourceId):await confinedFile(project,await this.artifactSource(job.projectId,ref));
        const file=path.join(work,`${randomUUID()}${path.extname(original)}`);await fs.copyFile(original,file,constants.COPYFILE_EXCL);
        try{await this.engine().run('inspect-image',['--input',file],signal);sources.push(file);}catch(error){if(signal.aborted||input.kind==='dewatermark')throw error;}
        if(sources.length===(input.kind==='dewatermark'?1:2))break;
      }
      if(sources.length!==(input.kind==='dewatermark'?1:2))throw new Error('至少需要两张可解码的页面图片');
      let payload:Record<string,unknown>={source_root:work,sources};
      if(input.kind==='dewatermark')payload={...payload,strength:input.strength};
      else{
        if(!Array.isArray(input.templateKeys)||!['right_to_left','left_to_right'].includes(input.direction)||!['none','fixed','random'].includes(input.musicMode)||typeof input.realismEnabled!=='boolean'||!Number.isInteger(input.realismStrength)||input.realismStrength<0||input.realismStrength>100||!Number.isInteger(input.musicVolume)||input.musicVolume<0||input.musicVolume>100||!Array.isArray(input.musicIds)||input.musicIds.some(id=>! /^[a-f0-9]{64}$/.test(id)))throw new Error('翻页预览参数无效');
        const templates=await this.rawTemplates(),key=input.templateKeys.find(key=>templates.some(t=>t.key===key&&t.template_type==='screen'));if(!key)throw new Error('请选择屏幕类场景模板');
        payload={...input,...payload,templateKeys:[key]};
      }
      const result=await this.action(input.kind==='dewatermark'?'dewatermark-preview':'page-video-preview',payload,signal,{output:path.join(work,'output'),onProgress:(done,total)=>{job.progress={done,total};}});
      signal.throwIfAborted();
      const directory=path.join(await this.previewDirectory(),job.previewId);await fs.mkdir(directory,{recursive:false});
      const allowed=input.kind==='dewatermark'?['original.png','preview.png']:['preview.mp4'];
      const files=[];
      for(const name of allowed){const artifact=result.artifacts.find((value:{path:string})=>path.basename(value.path)===name);if(!artifact)throw new Error('预览未返回完整成品');await fs.copyFile(artifact.path,path.join(directory,name),constants.COPYFILE_EXCL);files.push({name,sha256:artifact.sha256,bytes:(await fs.stat(path.join(directory,name))).size});if(name.startsWith('preview.')){job.width=artifact.width;job.height=artifact.height;this.previews.set(job.previewId,path.join(directory,name));}}
      await fs.writeFile(path.join(directory,'manifest.json'),JSON.stringify({kind:'tuyan-rongjing-preview',version:2,type:input.kind,id:job.previewId,createdAt:Date.now(),files}),{flag:'wx',mode:0o600});
      job.previewUrl=`/api/rongjing/previews/${job.previewId}`;if(input.kind==='dewatermark')job.sourcePreviewUrl=`/api/rongjing/previews/${job.previewId}?variant=original`;
      job.status='completed';job.expiresAt=(await this.activity('activity-renew',job.previewId,{playing:true})).expiresAt;
    }catch(error){job.status=signal.aborted?'cancelled':'failed';if(!signal.aborted)job.error=this.safeError(error);}
    finally{
      if(scratch)try{await removeOwnedDirectory(scratch);}catch{job.error='预览临时文件未能清理，请核对磁盘占用';}
      if(began&&job.status!=='completed')try{await this.activity('activity-end',job.previewId);}catch{job.error='预览已停止，但操作占用尚未释放，请重开后检查';}
    }
  }
  private async backgroundRef(input:RongjingBackgroundRef) {
    if(!input||Boolean(input.backgroundId)===Boolean(input.templateKey))throw new Error('请提供单个背景或模板');
    if(input.backgroundId)await this.background(input.backgroundId);else await this.templateBackground(input.templateKey!);
  }
  async detectTemplate(input:RongjingTemplateDetectInput) {
    await this.backgroundRef(input);
    return this.action('detect',input) as Promise<{points:number[][];width:number;height:number}>;
  }
  async previewTemplate(input:RongjingTemplatePreviewInput) {
    await this.backgroundRef(input); await this.background(input.sourceBackgroundId);
    const cleanup=await this.cleanupDerivedPreviews();
    const id=randomUUID(),output=path.join(await this.previewDirectory(),id);
    await this.activity('activity-begin',id,{kind:'preview-generation'});
    let completed=false;
    try {
      const result=await this.action('preview',input,undefined,{output});
      if(result.artifacts.length!==1) throw new Error('预览未返回单张图片');
      await fs.writeFile(path.join(output,'manifest.json'),JSON.stringify({kind:'tuyan-rongjing-preview',id,createdAt:Date.now(),sha256:result.artifacts[0].sha256}),{flag:'wx',mode:0o600});
      this.previews.set(id,result.artifacts[0].path);
      await this.activity('activity-renew',id,{playing:true});completed=true;
      return {previewId:id,previewUrl:`/api/rongjing/previews/${id}`,...(cleanup.retained?{cacheNotice:'部分旧预览缓存未通过归属校验，已保留，请检查缓存目录'}:{})};
    }finally {if(!completed)await this.activity('activity-end',id);}
  }
  private async previewDirectory() {
    const root=this.engine().dataRoot;
    if(!path.isAbsolute(root)||await fs.realpath(root)!==root)throw new Error('预览数据目录包含符号链接');
    const directory=path.join(root,'derived-previews');await fs.mkdir(directory,{recursive:true});
    if(await fs.realpath(directory)!==directory)throw new Error('预览缓存目录包含符号链接');return directory;
  }
  async previewFile(id:string,variant='processed') {
    const file=this.previews.get(id);if(!file)throw new Error('预览已过期，请重新生成');
    if(!['original','processed'].includes(variant))throw new Error('预览版本无效');
    let selected=file;
    if(variant==='original'){const entry=this.previewJobs.get(id);if(entry?.job.kind!=='dewatermark'||entry.job.status!=='completed')throw new Error('此预览没有原图版本');selected=path.join(path.dirname(file),'original.png');}
    await this.activity('activity-renew',id,{playing:true});return confinedFile(await this.previewDirectory(),selected);
  }
  async cleanupDerivedPreviews() {
    const prefs=await this.cachePreferences?.();
    if(!prefs?.autoCleanup)return {removed:0,retained:0};
    if(typeof prefs.autoCleanup!=='boolean'||!Number.isInteger(prefs.retentionDays)||prefs.retentionDays<1||prefs.retentionDays>365)throw new Error('预览缓存保留设置无效');
    if(!this.protocolVersion)await this.rawTemplates();
    if(this.protocolVersion>=4){
      const plan=await this.backup.cachePreview(prefs.retentionDays),result=await this.backup.cacheCommit({planId:plan.planId,confirm:true});
      return {removed:result.removedCount,retained:plan.stats.rejectedCount+result.errors.length};
    }
    const root=await this.previewDirectory();let removed=0,retained=0;
    const cutoff=Date.now()-prefs.retentionDays*86400000;
    for(const id of (await fs.readdir(root)).slice(0,200)) {
      if(!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)){retained++;continue;}
      const directory=path.join(root,id);
      try {
        const folder=await fs.lstat(directory);if(!folder.isDirectory()||folder.isSymbolicLink()||await fs.realpath(directory)!==directory){retained++;continue;}
        const names=(await fs.readdir(directory)).sort();if(names.join(',')!=='manifest.json,preview.png'){retained++;continue;}
        const metadataFile=path.join(directory,'manifest.json'),imageFile=path.join(directory,'preview.png');
        const metadataStat=await fs.lstat(metadataFile),imageStat=await fs.lstat(imageFile);
        if(!metadataStat.isFile()||metadataStat.isSymbolicLink()||metadataStat.size>4096||!imageStat.isFile()||imageStat.isSymbolicLink()||imageStat.size>200*1024*1024){retained++;continue;}
        const metadata=JSON.parse(await fs.readFile(metadataFile,'utf8'));
        if(metadata.kind!=='tuyan-rongjing-preview'||metadata.id!==id||!Number.isSafeInteger(metadata.createdAt)||metadata.createdAt<0||metadata.createdAt>Date.now()||! /^[a-f0-9]{64}$/.test(metadata.sha256)){retained++;continue;}
        if(metadata.createdAt>=cutoff)continue;
        if(createHash('sha256').update(await fs.readFile(imageFile)).digest('hex')!==metadata.sha256){retained++;continue;}
        // 执行前再核对固定两文件的身份；只清理此请求识别出的派生预览。
        const same=(before:Awaited<ReturnType<typeof fs.lstat>>,after:Awaited<ReturnType<typeof fs.lstat>>)=>before.dev===after.dev&&before.ino===after.ino&&before.size===after.size&&before.mtimeMs===after.mtimeMs&&!after.isSymbolicLink();
        if(!same(folder,await fs.lstat(directory))||!same(metadataStat,await fs.lstat(metadataFile))||!same(imageStat,await fs.lstat(imageFile))||(await fs.readdir(directory)).sort().join(',')!==names.join(',')){retained++;continue;}
        await fs.unlink(imageFile);await fs.unlink(metadataFile);await fs.rmdir(directory);this.previews.delete(id);removed++;
      }catch {retained++;}
    }
    return {removed,retained};
  }
  async trashTemplate(key:string,input:{confirm:boolean;expectedKey:string}) {
    return this.exclusive(async()=>{
      if([...this.jobs.values()].some(v=>v.job.status==='running'&&v.keys.has(key))) throw new Error('模板正在用于导出，请停止任务后再移除');
      if(input?.confirm!==true||input.expectedKey!==key) throw new Error('请确认要移除的单个模板');
      await this.templateBackground(key);
      return this.action('trash-template',{key,confirm:true,expectedKey:key}) as Promise<{ok:true}>;
    });
  }
  async collageTemplates() {return this.action('collage-template-list',{}) as Promise<{templates:RongjingCollageTemplate[]}>;}
  async saveCollageTemplate(name:string,template:RongjingCollageTemplate) {return this.action('collage-template-save',{name,template}) as Promise<{ok:true}>;}
  async trashCollageTemplate(name:string,input:{confirm:boolean;expectedKey:string}) {
    if(input?.confirm!==true||input.expectedKey!==name) throw new Error('请确认要移除的单个拼图模板');
    return this.action('collage-template-trash',{name,confirm:true,expectedKey:name}) as Promise<{ok:true}>;
  }
  private musicDTO(value:{tracks:{id:string;name:string;duration:number}[]}) {return {tracks:value.tracks.map(track=>({...track,previewUrl:`/api/rongjing/music/${encodeURIComponent(track.id)}/content`}))};}
  async music() {return this.musicDTO(await this.action('music-list',{}));}
  async musicFile(id:string) {
    if(!/^[a-f0-9]{64}$/.test(id))throw new Error('音乐标识无效');
    const result=await this.action('music-content',{id});
    return confinedFile(path.join(this.engine().dataRoot,'music'),result.path);
  }
  async officeBackends() {return this.action('office-backends',{}) as Promise<{backends:string[]}>;}
  async uploadAsset(projectId:string,body:ReadableStream<Uint8Array>|null,kind:string,name:string,signal?:AbortSignal):Promise<RongjingAsset> {
    const allowed={office:['.ppt','.pptx','.doc','.docx'],video:['.mp4','.mov','.avi','.mkv','.m4v','.webm'],audio:['.mp3','.wav','.m4a','.aac','.flac','.ogg','.opus','.wma']};
    if(!['office','video','audio'].includes(kind)||typeof name!=='string'||name.length>180||/[\/\\\x00-\x1f]/.test(name)||!allowed[kind as keyof typeof allowed].includes(path.extname(name).toLowerCase())||!body) throw new Error('请选择支持的资料、视频或音乐文件');
    this.engine();
    const directory=await this.inputDirectory(projectId,'assets');
    await fs.mkdir(directory,{recursive:true});if(await fs.realpath(directory)!==directory) throw new Error('素材目录包含符号链接');
    const assetId=`${randomUUID()}${path.extname(name).toLowerCase()}`,file=path.join(directory,assetId),handle=await fs.open(file,'wx',0o600);
    let bytes=0;
    const reader=body.getReader();
    try {while(true) {signal?.throwIfAborted();const next=await reader.read();if(next.done)break;bytes+=next.value.byteLength;await handle.writeFile(next.value);}} catch(error) {await reader.cancel();throw error;} finally {reader.releaseLock();await handle.close();}
    if(!bytes)throw new Error('素材文件为空');
    await this.action('inspect-asset',{source_root:directory,sources:[file],kind},signal);
    const metadata:RongjingAsset={assetId,name,kind:kind as RongjingAsset['kind'],bytes};
    await fs.writeFile(`${file}.json`,JSON.stringify(metadata),{flag:'wx',mode:0o600});
    this.sessionInputs.set(`${projectId}:${assetId}`,directory);
    return metadata;
  }
  private async assetFile(projectId:string,id:string,kinds:RongjingAsset['kind'][]) {
    if(typeof id!=='string'||! /^[a-f0-9-]{36}\.(pptx?|docx?|mp4|mov|avi|mkv|m4v|webm|mp3|wav|m4a|aac|flac|ogg|opus|wma)$/.test(id)) throw new Error('素材标识无效');
    const directory=this.sessionInputs.get(`${projectId}:${id}`)??path.join(await this.projectPath(projectId),'.rongjing','assets');
    const file=await confinedFile(directory,path.join(directory,id));
    const metadata=JSON.parse(await fs.readFile(await confinedFile(directory,`${file}.json`),'utf8')) as RongjingAsset;
    if(metadata.assetId!==id||!kinds.includes(metadata.kind)) throw new Error('素材类型与任务不匹配');
    return file;
  }
  async importMusic(projectId:string,assetId:string) {
    const file=await this.assetFile(projectId,assetId,['audio','video']);
    return this.musicDTO(await this.action('music-import',{source_root:path.dirname(file),sources:[file]}));
  }
  async useResultAsBackground(projectId:string,jobId:string,index:number) {
    const direct=await this.readDirectBackground(projectId,jobId,index);
    if(direct)return this.uploadBackground(`data:${direct.contentType};base64,${direct.bytes.toString('base64')}`);
    const file=await this.resultFile(projectId,jobId,index);
    if(!/\.(png|jpe?g)$/i.test(file))throw new Error('请选择图片成品');
    if((await fs.stat(file)).size>20*1024*1024) throw new Error('背景图片最多 20 MB');
    return this.uploadBackground(`data:image/${file.endsWith('.png')?'png':'jpeg'};base64,${(await fs.readFile(file)).toString('base64')}`);
  }
  private async persistJob(job:RongjingJob) {
    const directory=path.join(await this.projectPath(job.projectId),'.rongjing','job-history');
    await fs.mkdir(directory,{recursive:true});if(await fs.realpath(directory)!==directory)throw new Error('历史目录包含符号链接');
    const staged=path.join(directory,`${job.id}-${randomUUID()}.stage`),destination=path.join(directory,`${job.id}.json`);
    await fs.writeFile(staged,JSON.stringify(job),{flag:'wx',mode:0o600});
    try {await fs.access(destination);throw new Error('任务历史已存在，停止覆盖');}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    await fs.rename(staged,destination);
  }
  private async createJobScratch(project: string, id: string) {
    const parent = path.join(project, '.rongjing', 'jobs');
    await fs.mkdir(parent, { recursive: true });
    if (await fs.realpath(parent) !== parent) throw new Error('任务目录包含符号链接');
    const root = path.join(parent, id);
    await fs.mkdir(root);
    return ownedDirectory(root);
  }
  private async finalizeJob(job: RongjingJob, scratch: OwnedDirectory, began = true) {
    if(began)await this.finishActivity(job);
    try {
      await removeOwnedDirectory(scratch);
    } catch {
      job.cleanupWarning = '本次任务的临时文件未能清理，请核对磁盘占用';
    }
    try { await this.persistJob(job); }
    catch { job.status='failed';job.error='成品已保留，但任务历史保存失败，请检查项目写入权限'; }
  }
  private async readStoredJob(projectId:string,id:string) {
    if(!/^[a-f0-9-]{36}$/.test(id))throw new Error('任务标识无效');
    const project=await this.projectPath(projectId),directory=path.join(project,'.rongjing','job-history');
    const file=await confinedFile(directory,path.join(directory,`${id}.json`));
    const job=JSON.parse(await fs.readFile(file,'utf8')) as RongjingJob;
    if(job.projectId!==projectId||job.id!==id||!['completed','failed','cancelled'].includes(job.status)||!Array.isArray(job.results))throw new Error('历史记录不属于当前项目');
    if(job.outputDirectory!==undefined) {
      if(typeof job.outputDirectory!=='string'||!path.isAbsolute(job.outputDirectory))throw new Error('历史保存目录无效');
      // 外部目录的历史仅展示路径和张数，磁盘上的任务记录不能授权媒体读取。
      for(const result of job.results)result.previewUrl='';
      return job;
    }
    for(const result of job.results) {
      const file=await confinedFile(path.join(project,'visuals'),path.join(project,result.imagePath));
      if(!/\.(png|jpe?g|mp4)$/i.test(file))throw new Error('历史成品格式无效');
      result.previewUrl=`/api/projects/${encodeURIComponent(projectId)}/rongjing/jobs/${id}/results/${job.results.indexOf(result)}`;
    }
    return job;
  }
  async readJob(projectId:string,id:string) {
    const existing=this.jobs.get(id);if(existing){this.job(projectId,id);if(existing.job.status!=='running')await existing.done;return this.job(projectId,id);}
    const job=await this.readStoredJob(projectId,id);
    this.jobs.set(id,{job,controller:new AbortController(),keys:new Set()});return structuredClone(job);
  }
  async history(projectId:string) {
    const directory=path.join(await this.projectPath(projectId),'.rongjing','job-history');
    let names:string[];
    try {names=await fs.readdir(directory);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {jobs:[] as RongjingJob[]};throw error;}
    if(await fs.realpath(directory)!==directory)throw new Error('历史目录包含符号链接');
    const jobs:RongjingJob[]=[];
    const unreadableIds: string[] = [];
    for(const name of names.filter(name=>/^[a-f0-9-]{36}\.json$/.test(name))) {
      const id=name.slice(0,-5),live=this.jobs.get(id);
      try {
        const job=live?await this.readJob(projectId,id):await this.readStoredJob(projectId,id);
        jobs.push({...structuredClone(job),updatedAt:(await fs.stat(path.join(directory,name))).mtimeMs});
      } catch { unreadableIds.push(id); }
    }
    return {jobs:jobs.sort((a,b)=>(b.updatedAt ?? 0)-(a.updatedAt ?? 0) || b.id.localeCompare(a.id)), unreadableIds};
  }
  async aiHistory(projectId:string) {return {jobs:(await this.history(projectId)).jobs.filter(job=>job.kind==='ai-background')};}
  async operation(projectId:string,input:RongjingOperationInput) {
    return this.exclusive(()=>{
      if(this.stopping)throw new Error('工作台正在关闭');
      return this.prepareOperation(projectId,input);
    });
  }
  private async prepareOperation(projectId:string,input:RongjingOperationInput) {
    if(!input||!['office','collage','dewatermark','video','page-video','ai-background'].includes(input.kind))throw new Error('处理类型无效');
    input=structuredClone(input);this.engine();
    if((input.kind==='video'||input.kind==='page-video')&&(![0,1920,2560,3840].includes(input.maxWidth)||typeof input.realismEnabled!=='boolean'||!Number.isInteger(input.realismStrength)||input.realismStrength<0||input.realismStrength>100))throw new Error('视频输出参数无效');
    if(input.kind==='collage'&&!['PNG','JPEG'].includes(input.format))throw new Error('请选择 PNG 或 JPEG 输出');
    if(input.kind==='dewatermark'&&!['PNG','JPEG','original'].includes(input.format))throw new Error('请选择 PNG、JPEG 或保持原格式');
    if(input.kind==='collage'&&!['none','low','medium','high'].includes(input.diversify??'none'))throw new Error('批次差异化强度无效');
    if(input.kind==='collage') {
      if(!Number.isInteger(input.template?.gap)||input.template.gap<0||input.template.gap>200)throw new Error('拼图间距须为零至二百的整数');
      if(input.template.outputWidth<input.template.padding*2+input.template.gap*(input.template.cols-1)+input.template.cols)throw new Error('输出宽度不足，请减小间距、边距或列数');
      const blur=input.backgroundBlur??0;
      if(!Number.isInteger(blur)||blur<0||blur>50)throw new Error('背景模糊须为零至五十的整数');
      if(input.backgroundId!==undefined)await this.background(input.backgroundId);
    }
    if(input.kind==='dewatermark'&&!['low','medium','high'].includes(input.strength))throw new Error('去水印强度无效');
    if(input.kind==='page-video'&&(!['right_to_left','left_to_right'].includes(input.direction)||!['none','fixed','random'].includes(input.musicMode)||!Array.isArray(input.musicIds)||input.musicIds.length>100||input.musicIds.some(id=>typeof id!=='string'||! /^[a-f0-9]{64}$/.test(id))))throw new Error('翻页方向或配乐参数无效');
    const project=await this.projectPath(projectId),id=randomUUID();
    const outputDirectory=input.outputDirectory===undefined?undefined:await this.outputFolder(input.outputDirectory);
    const keys=new Set<string>(),templates=await this.rawTemplates();
    if(input.kind==='collage'&&input.backgroundId!==undefined&&!this.collageBackgroundSupported)throw new Error('当前图片处理资源不支持拼图背景，请更新运行资源');
    const requested=input.kind==='video'?input.templateKeys:input.kind==='page-video'?input.groups.flatMap(g=>g.templateKeys):[];
    if(!Array.isArray(requested)||requested.length>100)throw new Error('模板数量无效');
    for(const key of requested){const template=templates.find(t=>t.key===key);if(!template)throw new Error('请选择有效模板');if(template.template_type!=='screen')throw new Error('视频与页面翻页请选择屏幕模板');keys.add(key);}
    if(input.kind==='office'&&(!Array.isArray(input.assetIds)||!input.assetIds.length||!Number.isInteger(input.maxPages)||input.maxPages<1||input.maxPages>9999))throw new Error('资料每文件页数须为 1 至 9999');
    if(input.kind==='video'&&(!Array.isArray(input.assetIds)||!input.assetIds.length||!input.templateKeys.length))throw new Error('请选择视频与模板');
    if(input.kind==='page-video'&&(!input.groups.length||input.groups.some(group=>!group.templateKeys.length||!group.sources.length)))throw new Error('请选择页面与模板');
    const scratch=await this.createJobScratch(project,id),root=scratch.root;
    const controller=new AbortController(),job:RongjingJob={id,projectId,kind:input.kind,status:'running',total:input.kind==='ai-background'?input.count:1,completed:0,results:[],outputDirectory};
    this.jobs.set(id,{job,controller,keys});
    let began=false;
    try {
      await this.activity('activity-begin',id,{kind:'task'});began=true;
      type OpCall={payload:Record<string,unknown>;groupId:string;sourceName?:string;originalNames?:string[];templateKeys?:string[]};
      const calls:OpCall[]=[];
      const freeze=async(refs:RongjingSource[]|string[],assetKinds?:RongjingAsset['kind'][])=>{
        if(!Array.isArray(refs)||!refs.length)throw new Error('来源数量无效');
        const files:string[]=[],names:string[]=[];
        for(const ref of refs) {
          const original=typeof ref==='string' ? await this.assetFile(projectId,ref,assetKinds??[]) : 'sourceId' in ref ? await this.sourceFile(projectId,ref.sourceId) : await this.artifactSource(projectId,ref);
          await this.recordProductionFile(job, original);
          const size=(await fs.stat(original)).size;
          const disk=await fs.statfs(root);if(disk.bavail*disk.bsize<size*2)throw new Error('项目磁盘空间不足，请释放空间后重试');
          const file=path.join(root,`${randomUUID()}${path.extname(original)}`);await fs.copyFile(original,file,constants.COPYFILE_EXCL);
          if(typeof ref!=='string')await this.engine().run('inspect-image',['--input',file]);
          const name=typeof ref==='string' ? (await this.assetMeta(projectId,ref,assetKinds??[])).name : 'sourceId' in ref ? (await this.sourceOriginalName(projectId,ref.sourceId))||path.basename(original) : path.basename(original);
          files.push(file);names.push(name);
        }
        return {files,names};
      };
      if(input.kind==='page-video') {
        if(!Array.isArray(input.groups)||!input.groups.length||input.groups.length>100)throw new Error('请选择图片分组');
        for(const group of input.groups){const frozen=await freeze(group.sources);calls.push({groupId:group.id,sourceName:group.name||'页面视频',originalNames:frozen.names,templateKeys:group.templateKeys,payload:{...input,source_root:root,sources:frozen.files,templateKeys:group.templateKeys}});}
      } else if(input.kind==='ai-background') {
        if(!Number.isInteger(input.count)||input.count<1||input.count>8)throw new Error('生成张数须为 1 至 8');
        if(!['1:1','16:9','9:16','4:3','3:4'].includes(input.aspectRatio)||typeof input.greenscreen!=='boolean')throw new Error('请选择有效的背景比例和屏幕方式');
        for(const key of ['target','device','scene','decor','light','angle','extra'] as const)if(typeof input[key]!=='string'||input[key].length>10000)throw new Error('背景描述参数无效');
        calls.push({groupId:'ai-background',sourceName:'AI背景',payload:{...input}});
      } else if(input.kind==='office') {
        for(const assetId of input.assetIds){const meta=await this.assetMeta(projectId,assetId,['office']);const frozen=await freeze([assetId],['office']);calls.push({groupId:assetId,sourceName:meta.name,originalNames:frozen.names,payload:{...input,assetIds:[assetId],source_root:root,sources:frozen.files}});}
      } else if(input.kind==='video') {
        for(const assetId of input.assetIds){const meta=await this.assetMeta(projectId,assetId,['video']);const frozen=await freeze([assetId],['video']);calls.push({groupId:assetId,sourceName:meta.name,originalNames:frozen.names,templateKeys:input.templateKeys,payload:{...input,assetIds:[assetId],source_root:root,sources:frozen.files}});}
      } else if(input.kind==='dewatermark'&&input.format==='original') {
        for(const source of input.sources){const frozen=await freeze([source]);const ext=path.extname(frozen.names[0]||'').toLowerCase();calls.push({groupId:'dewatermark',originalNames:frozen.names,payload:{...input,source_root:root,sources:frozen.files,format:ext==='.png'?'PNG':'JPEG'}});}
      } else {
        const frozen=await freeze(input.sources);
        calls.push({groupId:input.kind,sourceName:input.kind==='collage'?(input.sourceName||'拼图'):undefined,originalNames:frozen.names,payload:{...input,...(input.kind==='collage'?{template:{...input.template,name:input.template.name.trim()||'拼图'}}:{}),source_root:root,sources:frozen.files}});
      }
      const done=this.executeOperation(project,scratch,input,job,calls,controller.signal);this.jobs.get(id)!.done=done;
    }catch(error){job.status='failed';job.error=this.safeError(error);await this.finalizeJob(job,scratch,began);}
    return structuredClone(job);
  }
  private safeError(error:unknown) {const message=error instanceof Error?error.message:'';return /^[\u3400-\u9fff]/.test(message)&&!/[\/\\\n]/.test(message)&&message.length<120?message:'处理失败，请检查素材、参数与运行依赖';}
  private async addResult(project:string,job:RongjingJob,file:string,result:Omit<RongjingJob['results'][number],'id'|'artifactId'|'imagePath'|'previewUrl'>) {
    await this.recordProductionFile(job, file, file);
    const id=randomUUID();
    if(job.outputDirectory&&job.kind==='ai-background'){
      const {dev,ino,size,mtimeMs}=await fs.lstat(file);
      this.directResults.set(id,{jobId:job.id,file,dev,ino,size,mtimeMs});
    }
    const previewUrl=!job.outputDirectory||job.kind==='ai-background'?`/api/projects/${encodeURIComponent(job.projectId)}/rongjing/jobs/${job.id}/results/${job.results.length}`:'';
    job.results.push({...result,id,artifactId:`rongjing::${Date.now()}`,imagePath:path.relative(job.outputDirectory??project,file).split(path.sep).join('/'),previewUrl});
    job.completed++;
  }
  private async publishArtifact(project:string,visuals:string,job:RongjingJob,dirs:Map<string,string>,input:{groupId:string;sourceKey:string;sourceName:string;publishRel:string;artifactPath:string;templateKey?:string;kind?:'image'|'video'}) {
    let dir=dirs.get(input.sourceKey);
    if(!dir){dir=await allocateUniqueDirectory(visuals,input.sourceName);dirs.set(input.sourceKey,dir);}
    const relative=input.publishRel.split('/').filter(Boolean);
    if(!relative.length||relative.some(part=>part==='..'||part.includes('\\')||part.includes('\0'))) throw new Error('成品相对路径无效');
    const file=path.join(dir,...relative);
    await fs.mkdir(path.dirname(file),{recursive:true});
    await fs.copyFile(input.artifactPath,file,constants.COPYFILE_EXCL);
    await this.addResult(project,job,file,{groupId:input.groupId,templateKey:input.templateKey??'',kind:input.kind??'image',sourceKey:input.sourceKey,sourceName:sanitizeSourceName(input.sourceName),publishRel:relative.join('/')});
  }
  private async executeOperation(project:string,scratch:OwnedDirectory,input:RongjingOperationInput,job:RongjingJob,calls:{payload:Record<string,unknown>;groupId:string;sourceName?:string;originalNames?:string[];templateKeys?:string[]}[],signal:AbortSignal) {
    const root=scratch.root;
    try {
      const visuals=job.outputDirectory??path.join(project,'visuals');if(!job.outputDirectory)await fs.mkdir(visuals,{recursive:true});if(await fs.realpath(visuals)!==visuals)throw new Error('成品目录包含符号链接');
      let secrets:unknown;
      if(input.kind==='ai-background'&&!this.imageGenerator){const image=await this.imageCredentials?.();if(!image?.apiKey)throw new Error('请先登录工作台的 Codex／ChatGPT');secrets={image};}
      const dirs=new Map<string,string>();
      const labels=uniqueTemplateLabels(await this.rawTemplates(),calls.flatMap(call=>call.templateKeys??[]));
      for(const call of calls){signal.throwIfAborted();let result:{artifacts:{path:string;kind?:'image'|'video'}[]};
        if(input.kind==='ai-background'&&this.imageGenerator){
          const artifacts:{path:string;kind:'image'}[]=[];
          for(let index=0;index<input.count;index++){
            signal.throwIfAborted();job.progress={done:index,total:input.count};
            const generated=await this.imageGenerator(job.projectId,input,signal);signal.throwIfAborted();
            let bytes: Buffer=Buffer.from(generated.binary);
            if(bytes.length>20*1024*1024)throw new Error('生成图片过大，请降低分辨率');
            if(bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP'){
              // WebP header sizes follow https://developers.google.com/speed/webp/docs/riff_container.
              if(bytes.length<30||bytes.readUInt32LE(4)+8!==bytes.length)throw new Error('生成图片格式无效');
              const type=bytes.subarray(12,16).toString();let width=0,height=0;
              if(type==='VP8X'&&bytes.readUInt32LE(16)===10&&!(bytes[20]!&2)){width=bytes.readUIntLE(24,3)+1;height=bytes.readUIntLE(27,3)+1;}
              else if(type==='VP8L'&&bytes[20]===0x2f){const bits=bytes.readUInt32LE(21);width=(bits&0x3fff)+1;height=((bits>>>14)&0x3fff)+1;}
              else if(type==='VP8 '&&!(bytes[20]!&1)&&bytes.subarray(23,26).equals(Buffer.from([0x9d,1,0x2a]))){width=bytes.readUInt16LE(26)&0x3fff;height=bytes.readUInt16LE(28)&0x3fff;}
              if(!width||!height||width*height>40_000_000)throw new Error('生成图片尺寸或格式无效');
              const source=path.join(root,`${randomUUID()}.webp`);await fs.writeFile(source,bytes,{flag:'wx'});
              const converted=await this.action('collage',{source_root:root,sources:[source],template:{name:'背景图',layout:'grid',rows:1,cols:1,gap:0,padding:0,backgroundColor:'#FFFFFF',cellAspectRatio:0,outputWidth:width,outputHeight:height,outputCount:1},format:'PNG',diversify:'none'},signal,{output:path.join(root,randomUUID())});
              if(converted.artifacts?.length!==1)throw new Error('生成图片转换失败');
              bytes=await fs.readFile(converted.artifacts[0].path);
            }
            const info=imageDimensions(bytes);
            if(bytes.length>20*1024*1024||info.width*info.height>40_000_000)throw new Error('生成图片过大，请降低分辨率');
            const file=path.join(root,`${randomUUID()}.${info.extension}`);await fs.writeFile(file,bytes,{flag:'wx'});artifacts.push({path:file,kind:'image'});
          }
          result={artifacts};
        }else result=await this.action(input.kind,call.payload,signal,{output:path.join(root,randomUUID()),secrets,onProgress:(done,total)=>{job.progress={done,total};}});
        for(const [index,artifact] of result.artifacts.entries()){
          signal.throwIfAborted();
          const extension=path.extname(artifact.path).toLowerCase()||((input.kind==='video'||input.kind==='page-video')?'.mp4':'.jpg');
          if(input.kind==='dewatermark'){
            const original=call.originalNames?.[index]||path.basename(artifact.path);
            const outputName=`${sanitizeSourceName(original)}${extension}`;
            const file=await allocateDewatermarkFile(visuals,outputName);
            await fs.copyFile(artifact.path,file);
            await this.addResult(project,job,file,{groupId:call.groupId,templateKey:'',kind:'image',outputName});
          }else if(input.kind==='office'){
            await this.publishArtifact(project,visuals,job,dirs,{groupId:call.groupId,sourceKey:call.groupId,sourceName:call.sourceName||'资料',publishRel:`${index+1}.png`,artifactPath:artifact.path});
          }else if(input.kind==='collage'){
            await this.publishArtifact(project,visuals,job,dirs,{groupId:call.groupId,sourceKey:call.groupId,sourceName:call.sourceName||'拼图',publishRel:`拼图_${index+1}${extension}`,artifactPath:artifact.path});
          }else if(input.kind==='video'||input.kind==='page-video'){
            const templateKey=call.templateKeys?.[index]??call.templateKeys?.[0]??'';
            const label=labels.get(templateKey)||cleanFilename(templateKey||'模板');
            const stem=sanitizeSourceName(call.originalNames?.[0]||call.sourceName||'视频');
            await this.publishArtifact(project,visuals,job,dirs,{groupId:call.groupId,sourceKey:call.groupId,sourceName:call.sourceName||stem,publishRel:`${label}/${stem}${extension}`,artifactPath:artifact.path,templateKey,kind:'video'});
          }else{
            await this.publishArtifact(project,visuals,job,dirs,{groupId:call.groupId,sourceKey:call.groupId,sourceName:call.sourceName||'AI背景',publishRel:`${index+1}${extension==='.png'?extension:'.png'}`,artifactPath:artifact.path});
          }
        }
      }
      job.total=job.completed;job.status='completed';
    }catch(error){job.status=signal.aborted?'cancelled':'failed';if(!signal.aborted)job.error=this.safeError(error);}
    await this.finalizeJob(job,scratch);
  }
  async start(projectId:string,input:RongjingBatchInput) {
    return this.exclusive(()=>{
      if(this.stopping)throw new Error('工作台正在关闭');
      return this.startLocked(projectId,input);
    });
  }
  private async startLocked(projectId:string,input:RongjingBatchInput) {
    this.engine();
    if(!input||!['PNG','JPEG'].includes(input.format)||!['stretch','contain','cover'].includes(input.fit)||typeof input.realismEnabled!=='boolean'||!Number.isInteger(input.realismStrength)||input.realismStrength<0||input.realismStrength>100||![0,1920,2560,3840].includes(input.maxWidth??0)||!['none','low','medium','high'].includes(input.diversify??'none')) throw new Error('图片导出参数无效');
    if(!Array.isArray(input.groups)||!input.groups.length||input.groups.length>100) throw new Error('请选择图片分组');
    input=structuredClone(input);
    const templates=await this.rawTemplates(), keys=new Set<string>();
    let total=0;
    for(const group of input.groups) {
      if(typeof group.id!=='string'||!Array.isArray(group.sources)||!group.sources.length||!Array.isArray(group.templateKeys)||!group.templateKeys.length) throw new Error('每组需要图片与模板');
      for(const key of group.templateKeys) { if(!templates.some(t=>t.key===key)) throw new Error('请选择有效模板'); keys.add(key); }
      total+=group.sources.length*group.templateKeys.length;
    }
    const project=await this.projectPath(projectId),id=randomUUID();
    const outputDirectory=input.outputDirectory===undefined?undefined:await this.outputFolder(input.outputDirectory);
    const scratch=await this.createJobScratch(project,id),root=scratch.root;
    const job:RongjingJob={id,projectId,status:'running',total,completed:0,results:[],outputDirectory},controller=new AbortController();
    this.jobs.set(id,{job,controller,keys});
    let began=false;
    try {
      await this.activity('activity-begin',id,{kind:'task'});began=true;
      const frozen=[] as {groupId:string;groupName:string;source:string;keys:string[]}[];
      for(const group of input.groups) for(const source of group.sources) {
        const original='sourceId' in source ? await this.sourceFile(projectId,source.sourceId) : await this.artifactSource(projectId,source);
        await this.recordProductionFile(job, original);
        const file=path.join(root,`${randomUUID()}${path.extname(original)}`);
        await fs.copyFile(original,file,constants.COPYFILE_EXCL);
        await this.engine().run('inspect-image',['--input',file]);
        frozen.push({groupId:group.id,groupName:group.name?.trim()||'图片批量',source:file,keys:group.templateKeys});
      }
      const done=this.execute(project,scratch,input,frozen,job,controller.signal);this.jobs.get(id)!.done=done;
    } catch {job.status='failed';job.error='图片输入不可用，请重新选择当前项目图片';await this.finalizeJob(job,scratch,began);}
    return structuredClone(job);
  }
  private async execute(project:string,scratch:OwnedDirectory,input:RongjingBatchInput,items:{groupId:string;groupName:string;source:string;keys:string[]}[],job:RongjingJob,signal:AbortSignal) {
    const root=scratch.root;
    try {
      const visuals=job.outputDirectory??path.join(project,'visuals'); if(!job.outputDirectory)await fs.mkdir(visuals,{recursive:true}); if(await fs.realpath(visuals)!==visuals) throw new Error('成品目录不可用');
      const dirs=new Map<string,string>(), seq=new Map<string,number>();
      const labels=uniqueTemplateLabels(await this.rawTemplates(),items.flatMap(item=>item.keys));
      for(const item of items) for(const key of item.keys) {
        signal.throwIfAborted();
        const args=['--input',item.source,'--template-key',key,'--output',path.join(root,randomUUID()),'--format',input.format,'--fit',input.fit,'--realism-strength',String(input.realismStrength),'--output-width',String(input.maxWidth??0),'--diversify',input.diversify??'none']; if(!input.realismEnabled) args.push('--no-realism');
        const result=await this.engine().run('process',args,signal);
        signal.throwIfAborted();
        const extension=input.format==='PNG'?'.png':'.jpg';
        const label=labels.get(key)||cleanFilename(key);
        const countKey=`${item.groupId}:${key}`, n=(seq.get(countKey)??0)+1; seq.set(countKey,n);
        await this.publishArtifact(project,visuals,job,dirs,{groupId:item.groupId,sourceKey:item.groupId,sourceName:item.groupName,publishRel:`${label}/${n}${extension}`,artifactPath:result.artifacts[0].path,templateKey:key});
      }
      job.status='completed';
    } catch {job.status=signal.aborted?'cancelled':'failed'; if(!signal.aborted)job.error='图片处理失败，请检查图片和模板后重试';}
    await this.finalizeJob(job,scratch);
  }
}
