import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { RongjingWorker, confinedFile, imageDimensions } from './rongjing-worker.js';

export interface RongjingTemplateInput { backgroundId?: string; name: string; category?: string; points: number[][]; templateType: 'screen'|'document_paper'; outputWidth?: number; outputHeight?: number }
export interface RongjingTemplateDTO { key: string; name: string; category: string; templateType: 'screen'|'document_paper'; points: number[][]; outputWidth: number; outputHeight: number; width: number; height: number; backgroundUrl: string }
export type RongjingSource = {sourceId: string} | {artifactId: string; imageIndex: number};
export interface RongjingBatchInput { groups: {id: string; name: string; sources: RongjingSource[]; templateKeys: string[]}[]; format: 'PNG'|'JPEG'; fit: 'stretch'|'contain'|'cover'; maxWidth?: number; realismEnabled: boolean; realismStrength: number }
export interface RongjingJob { id: string; projectId: string; status: 'running'|'completed'|'cancelled'|'failed'; total: number; completed: number; results: {id: string; groupId: string; templateKey: string; artifactId: string; imagePath: string; previewUrl: string}[]; error?: string }
export const rongjingCapabilities = { templates: true, editTemplate: true, deleteTemplate: false, imageBatch: true, imageImport: true, resolution: true, templateOutputSize: true, realism: true, folder: false, video: false, bgm: false, office: false, collage: false, aiBackground: false, dewatermark: false };

export class RongjingWorkspace {
  private jobs = new Map<string, {job: RongjingJob; controller: AbortController; keys: Set<string>}>();
  private gate: Promise<void> = Promise.resolve();
  private async exclusive<T>(action:()=>Promise<T>):Promise<T> {
    const before=this.gate; let release!:()=>void;
    this.gate=new Promise(resolve=>{release=resolve;});
    await before;
    try {return await action();} finally {release();}
  }
  stop() { for(const entry of this.jobs.values()) if(entry.job.status==='running') entry.controller.abort(); }
  constructor(private worker: RongjingWorker | undefined, private projectPath: (id:string)=>Promise<string>, private artifactSource: (projectId:string,source:RongjingSource)=>Promise<string>) {}
  private engine() { if (!this.worker) throw new Error('当前版本尚未准备图片合成资源'); return this.worker; }
  private dto(t:any):RongjingTemplateDTO { return {key:t.key,name:t.name,category:t.category,templateType:t.template_type,points:t.screen_points,outputWidth:t.output_width ?? 0,outputHeight:t.output_height ?? 0,width:t.background.width,height:t.background.height,backgroundUrl:`/api/rongjing/templates/${encodeURIComponent(t.key)}/background`}; }
  private async rawTemplates() { const result=await this.engine().run('list-templates',[]); if (!Array.isArray(result.templates)) throw new Error('模板列表格式不正确'); return result.templates as any[]; }
  async listTemplates() {
    const unavailable=Object.fromEntries(Object.keys(rongjingCapabilities).map(k=>[k,false])) as typeof rongjingCapabilities;
    if(!this.worker) return {available:false,capabilities:unavailable,templates:[] as RongjingTemplateDTO[],message:'当前版本尚未准备图片合成资源'};
    const result=await this.worker.run('list-templates',[]);
    if(!Array.isArray(result.templates)) throw new Error('模板列表格式不正确');
    const current=result.workspace_version===2;
    return {available:true,capabilities:current?rongjingCapabilities:{...unavailable,templates:true},templates:result.templates.map((t:any)=>this.dto(t)),...(!current?{message:'当前图片处理资源仅支持模板浏览，请更新运行资源后使用编辑和批量导出'}:{})};
  }
  private async upload(directory:string,data:string) {
    if (typeof data!=='string'||data.length>28_000_000||!/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(data)) throw new Error('请选择 20 MB 以内的 PNG 或 JPEG 图片');
    const bytes=Buffer.from(data.slice(data.indexOf(',')+1),'base64'), info=imageDimensions(bytes);
    if(bytes.length>20*1024*1024||info.width*info.height>40_000_000) throw new Error('图片过大，请缩小后重试');
    await fs.mkdir(directory,{recursive:true}); if(await fs.realpath(directory)!==directory) throw new Error('图片目录包含符号链接');
    const id=`${randomUUID()}.${info.extension}`, file=path.join(directory,id);
    await fs.writeFile(file,bytes,{flag:'wx'});
    await this.engine().run('inspect-image',['--input',file]);
    return {id,width:info.width,height:info.height};
  }
  async uploadBackground(data:string) { const value=await this.upload(path.join(this.engine().dataRoot,'uploads'),data); return {backgroundId:value.id,width:value.width,height:value.height,previewUrl:`/api/rongjing/backgrounds/${value.id}`}; }
  private async storedFile(directory:string,id:string) { if(typeof id!=='string'||! /^[a-f0-9-]+\.(png|jpg)$/.test(id)) throw new Error('图片标识无效'); return confinedFile(directory,path.join(directory,id)); }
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
  async uploadSource(projectId:string,data:string) { const value=await this.upload(path.join(await this.projectPath(projectId),'.rongjing','sources'),data); return {sourceId:value.id,width:value.width,height:value.height,previewUrl:`/api/projects/${encodeURIComponent(projectId)}/rongjing/sources/${value.id}`}; }
  async sourceFile(projectId:string,id:string) { return this.storedFile(path.join(await this.projectPath(projectId),'.rongjing','sources'),id); }
  async resultFile(projectId:string,jobId:string,index:number) { const job=this.job(projectId,jobId), result=job.results[index]; if(!result) throw new Error('成品不存在'); return confinedFile(await this.projectPath(projectId),path.join(await this.projectPath(projectId),result.imagePath)); }
  job(projectId:string,id:string) { const entry=this.jobs.get(id); if(!entry||entry.job.projectId!==projectId) throw new Error('批量任务不存在'); return structuredClone(entry.job); }
  cancel(projectId:string,id:string) { this.job(projectId,id); const entry=this.jobs.get(id)!; if(entry.job.status==='running') entry.controller.abort(); return this.job(projectId,id); }
  async start(projectId:string,input:RongjingBatchInput) {
    return this.exclusive(()=>this.startLocked(projectId,input));
  }
  private async startLocked(projectId:string,input:RongjingBatchInput) {
    this.engine();
    if(!input||!['PNG','JPEG'].includes(input.format)||!['stretch','contain','cover'].includes(input.fit)||typeof input.realismEnabled!=='boolean'||!Number.isInteger(input.realismStrength)||input.realismStrength<0||input.realismStrength>100||![0,1920,2560,3840].includes(input.maxWidth??0)) throw new Error('图片导出参数无效');
    if(!Array.isArray(input.groups)||!input.groups.length||input.groups.length>100) throw new Error('请选择图片分组');
    input=structuredClone(input);
    const templates=await this.rawTemplates(), keys=new Set<string>();
    let total=0;
    for(const group of input.groups) {
      if(typeof group.id!=='string'||!Array.isArray(group.sources)||!group.sources.length||!Array.isArray(group.templateKeys)||!group.templateKeys.length) throw new Error('每组需要图片与模板');
      for(const key of group.templateKeys) { if(!templates.some(t=>t.key===key)) throw new Error('请选择有效模板'); keys.add(key); }
      total+=group.sources.length*group.templateKeys.length;
    }
    if(total>500) throw new Error('单批最多导出 500 张图片');
    const project=await this.projectPath(projectId),id=randomUUID(),root=path.join(project,'.rongjing','jobs',id);
    await fs.mkdir(root,{recursive:true}); if(await fs.realpath(root)!==root) throw new Error('任务目录包含符号链接');
    const job:RongjingJob={id,projectId,status:'running',total,completed:0,results:[]},controller=new AbortController();
    this.jobs.set(id,{job,controller,keys});
    try {
      const frozen=[] as {groupId:string;source:string;keys:string[]}[];
      for(const group of input.groups) for(const source of group.sources) {
        const original='sourceId' in source ? await this.sourceFile(projectId,source.sourceId) : await this.artifactSource(projectId,source);
        const file=path.join(root,`${randomUUID()}${path.extname(original)}`);
        await fs.copyFile(original,file,constants.COPYFILE_EXCL);
        await this.engine().run('inspect-image',['--input',file]);
        frozen.push({groupId:group.id,source:file,keys:group.templateKeys});
      }
      void this.execute(project,root,input,frozen,job,controller.signal);
    } catch {job.status='failed';job.error='图片输入不可用，请重新选择当前项目图片';}
    return structuredClone(job);
  }
  private async execute(project:string,root:string,input:RongjingBatchInput,items:{groupId:string;source:string;keys:string[]}[],job:RongjingJob,signal:AbortSignal) {
    try {
      const visuals=path.join(project,'visuals'); await fs.mkdir(visuals,{recursive:true}); if(await fs.realpath(visuals)!==visuals) throw new Error('成品目录不可用');
      for(const item of items) for(const key of item.keys) {
        signal.throwIfAborted();
        const args=['--input',item.source,'--template-key',key,'--output',path.join(root,randomUUID()),'--format',input.format,'--fit',input.fit,'--realism-strength',String(input.realismStrength),'--output-width',String(input.maxWidth??0)]; if(!input.realismEnabled) args.push('--no-realism');
        const result=await this.engine().run('process',args,signal);
        signal.throwIfAborted();
        const timestamp=Date.now(),suffix=BigInt(`0x${randomUUID().replaceAll('-','').slice(0,12)}`).toString(),file=path.join(visuals,`rongjing-${timestamp}-${suffix}.${input.format==='PNG'?'png':'jpg'}`);
        await fs.copyFile(result.artifacts[0].path,file,constants.COPYFILE_EXCL);
        job.results.push({id:randomUUID(),groupId:item.groupId,templateKey:key,artifactId:`rongjing::${timestamp}`,imagePath:path.relative(project,file).split(path.sep).join('/'),previewUrl:`/api/projects/${encodeURIComponent(job.projectId)}/rongjing/jobs/${job.id}/results/${job.results.length}`}); job.completed++;
      }
      job.status='completed';
    } catch {job.status=signal.aborted?'cancelled':'failed'; if(!signal.aborted)job.error='图片处理失败，请检查图片和模板后重试';}
  }
}
