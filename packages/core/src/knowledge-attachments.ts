import fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { windowsSafeIO } from './windows-safe-io.js';
import { KnowledgeLibrary, knowledgeConnectionScope, type KnowledgeConnection } from './knowledge-library.js';
import { KnowledgeReaderStore } from './knowledge-reader-store.js';
import { KnowledgePageEditor } from './knowledge-page-editor.js';
import { KnowledgeSaveError } from './knowledge-save-service.js';

const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
const same = (a: {dev:number;ino:number}, b: {dev:number;ino:number}) => a.dev === b.dev && a.ino === b.ino;
const allowed = /\.(?:png|jpe?g|gif|webp|pdf|docx|pptx|xlsx|txt|md)$/i;
const image = /\.(?:png|jpe?g|gif|webp)$/i;
const documentTypes: Record<string,string> = { '.pdf':'application/pdf', '.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.pptx':'application/vnd.openxmlformats-officedocument.presentationml.presentation', '.xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.txt':'text/plain; charset=utf-8' };
const sensitive = (s: string) => s.startsWith('.') || /credentials|secrets|password|token|config/i.test(s) || /^(?:node_modules|AGENTS\.md|CLAUDE\.md|SKILL\.md)$/i.test(s);
const fail = (message: string, code = 'ATTACHMENT_INVALID', status: 400|403|409|413|500 = 400): never => { throw new KnowledgeSaveError(message, code, status); };
function relative(v: unknown, directory = false): string {
  if (directory && v === '.') return '.';
  if (typeof v !== 'string' || !v || v.includes('\\') || path.isAbsolute(v) || v.split('/').some(s => !s || s === '.' || s === '..' || sensitive(s) || /[\x00-\x1f\x7f<>:"|?*]/.test(s) || /[.\s]$/.test(s))) return fail('请选择项目内普通资料或已授权的附件目录');
  return v;
}
function fields(value: unknown, keys: string[]): Record<string,unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== keys.sort().join(',')) return fail('附件请求字段无效');
  return value as Record<string,unknown>;
}
export interface KnowledgeAttachmentInput { projectId: string; sourcePath: string; directory: string; pagePath: string; expectedPageSha256: string; expectedDocumentId: string; expectedLibraryId: string }
export interface KnowledgeAttachmentPreview { previewId: string; previewHash: string; libraryRoot: string; projectName: string; projectId: string; sourcePath: string; sourceSha256: string; bytes: number; targetPath: string; pagePath: string; pageSha256: string; reference: string; content: string; expiresAt: number }
export interface KnowledgeAttachmentReceipt { previewId: string; status: 'saved'|'partial'|'not_written'; targetPath: string; pagePath: string; sourceSha256: string; error?: string; attachment?: 'verified'|'missing'|'changed'; page?: 'linked'|'unchanged'|'changed' }
type Stat = Stats;
type Source = {root:string; rootStat:Stat; parentStat:Stat; stat:Stat; bytes:Buffer};
type Plan = {input:KnowledgeAttachmentInput; preview:KnowledgeAttachmentPreview; connection:KnowledgeConnection; source:Source; targetParent: string; targetStat:Stat; stateRevision:number; receipt?:KnowledgeAttachmentReceipt; busy?:boolean};
// Handles pin both selected input and destination. Exclusive creation never overwrites a collision.
const COPY = String.raw`
import os,sys,json,hashlib,stat
p=json.load(sys.stdin); s=os.fstat(3); d=os.fstat(4)
if [s.st_dev,s.st_ino]!=p['source'] or s.st_nlink!=1 or not stat.S_ISREG(s.st_mode): raise ValueError('source_identity')
if [d.st_dev,d.st_ino]!=p['parent']: raise ValueError('parent_identity')
data=b''
while len(data)<=33554432:
 chunk=os.read(3,65536)
 if not chunk: break
 data+=chunk
if hashlib.sha256(data).hexdigest()!=p['sha256'] or len(data)>33554432: raise ValueError('source_changed')
fd=os.open(p['name'],os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=4)
with os.fdopen(fd,'wb') as f:
 f.write(data);f.flush();os.fsync(f.fileno())
os.fsync(4)
print('copied')
`;
/** Explicit file review only; never exposed as an AI runtime tool. */
export class KnowledgeAttachmentService {
  private plans = new Map<string,Plan>();
  constructor(private library:KnowledgeLibrary, private reader:KnowledgeReaderStore, private editor:KnowledgePageEditor, private project:(id:string)=>Promise<{path:string;status?:string}>, private python:string, private appDataDir:string) {}
  private async source(projectId:string, rel:string, directory=false):Promise<Source> {
    const p=await this.project(projectId); if(p.status==='missing'||!path.isAbsolute(p.path)||p.path.split(path.sep).filter(Boolean).some(sensitive)||await fs.realpath(p.path)!==p.path) return fail('来源项目不可用','ATTACHMENT_SOURCE',403);
    const rootStat=await fs.lstat(p.path); const target=path.join(p.path,rel);
    if(await fs.realpath(target)!==target) return fail('资料包含符号链接','ATTACHMENT_SOURCE',403);
    const parentStat=await fs.lstat(path.dirname(target));
    if(process.platform==='win32'&&directory){
      const stat=await fs.lstat(target);if(!stat.isDirectory()||stat.isSymbolicLink())return fail('来源目录不可用','ATTACHMENT_SOURCE',403);
      await windowsSafeIO(this.python,{operation:'inspect',root:p.path,rootIdentity:[rootStat.dev,rootStat.ino],parent:target,parentIdentity:[stat.dev,stat.ino],name:'unused'});
      return {root:p.path,rootStat,parentStat,stat,bytes:Buffer.alloc(0)};
    }
    const handle=await fs.open(target,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try { const stat=await handle.stat(); if(directory ? !stat.isDirectory() : !stat.isFile()||stat.nlink!==1||!!(stat.mode&0o111)||!allowed.test(rel)) return fail('仅支持独立的普通文档与图片','ATTACHMENT_SOURCE',403);
      if(!directory&&stat.size>(/\.md$/i.test(rel)?1:image.test(rel)?10:32)*1024*1024) return fail('Markdown 最多 1 MiB，图片最多 10 MiB，其他文档最多 32 MiB','ATTACHMENT_SIZE',413);
      const buffer=Buffer.alloc(directory?0:Math.min(stat.size+1,32*1024*1024+1));let total=0;while(total<buffer.length){const result=await handle.read(buffer,total,buffer.length-total,null);if(!result.bytesRead)break;total+=result.bytesRead;}const bytes=buffer.subarray(0,total); const after=await handle.stat();
      if(!directory&&bytes.length!==stat.size||!same(stat,after)||stat.size!==after.size||stat.mtimeMs!==after.mtimeMs||stat.ctimeMs!==after.ctimeMs||!same(after,await fs.lstat(target))) return fail('来源文件已变化','ATTACHMENT_CHANGED',409);
      // Extension alone must not disguise executable payloads or private key material.
      if(!directory && (/^(?:#!|MZ|\x7fELF)/.test(bytes.subarray(0,8).toString('latin1'))||/-----BEGIN (?:.*PRIVATE KEY|OPENSSH)/.test(bytes.toString('utf8'))||['cffaedfe','feedfacf','cafebabe'].includes(bytes.subarray(0,4).toString('hex')))) return fail('来源不是可复制的普通资料','ATTACHMENT_SOURCE',403);
      if(!directory&&(documentTypes[path.posix.extname(rel).toLowerCase()]||/\.md$/i.test(rel)))this.validateDocument(bytes,rel);
      if(!directory&&image.test(rel)){const ext=path.posix.extname(rel).toLowerCase();const valid=ext==='.png'?bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):ext==='.jpg'||ext==='.jpeg'?bytes[0]===255&&bytes[1]===216&&bytes[2]===255:ext==='.gif'?/^(GIF87a|GIF89a)$/.test(bytes.subarray(0,6).toString('ascii')):bytes.subarray(0,4).toString('ascii')==='RIFF'&&bytes.subarray(8,12).toString('ascii')==='WEBP';if(!valid)return fail('图片内容与类型不匹配','ATTACHMENT_TYPE',403);}
      if(process.platform==='win32'&&!directory){const result=await windowsSafeIO(this.python,{operation:'read',root:p.path,rootIdentity:[rootStat.dev,rootStat.ino],parent:path.dirname(target),parentIdentity:[parentStat.dev,parentStat.ino],name:path.basename(target),identity:[stat.dev,stat.ino],limit:33554432},{maxOutput:50_000_000});if(typeof result.content!=='string'||!Buffer.from(result.content,'base64').equals(bytes))return fail('来源文件已变化','ATTACHMENT_CHANGED',409);}
      return {root:p.path,rootStat,parentStat,stat,bytes};
    } finally {await handle.close();}
  }
  async browse(input:unknown) {
    const p=fields(input,['projectId','sourceDirectory','directory']); if(typeof p.projectId!=='string'||!p.projectId) return fail('请先选择当前项目');
    const sourceDirectory=relative(p.sourceDirectory,true); const source=await this.source(p.projectId,sourceDirectory,true);
    const status=await this.library.status(); if(!status.connection?.enabled||!status.health.ok) return fail('请先授权知识库','ATTACHMENT_CONNECTION',403);
    const directory=relative(p.directory,true); const target=await this.library.list(directory,status.connection);
    const all=await fs.readdir(path.join(source.root,sourceDirectory),{withFileTypes:true});
    if(all.length>2000) return fail('当前目录文件过多，请从更小的项目目录选择','ATTACHMENT_LIMIT',413);
    const entries=all.filter(e=>!sensitive(e.name)&&!e.isSymbolicLink()&&(e.isDirectory()||e.isFile()&&allowed.test(e.name))).map(e=>({name:e.name,path:sourceDirectory==='.'?e.name:`${sourceDirectory}/${e.name}`,type:e.isDirectory()?'directory' as const:'file' as const}));
    return {entries,directories:target.entries.filter(e=>e.type==='directory'),allowedDirectories:status.connection.allowedDirectories,directory,sourceDirectory};
  }
  async download(input:unknown):Promise<{data:Uint8Array;contentType:string;name:string;sha256:string}> {
    const p=fields(input,['path','scope']);const rel=relative(p.path);const contentType=documentTypes[path.posix.extname(rel).toLowerCase()];
    if(!contentType)return fail('仅可下载 PDF、Office 文档和 TXT 资料','ATTACHMENT_TYPE',403);
    const status=await this.library.status();const connection=status.connection;
    if(!connection?.enabled||!status.health.ok||typeof p.scope!=='string'||p.scope!==knowledgeConnectionScope(connection))return fail('附件所属知识库授权已变化，请返回原页刷新','ATTACHMENT_SCOPE',403);
    const parentRel=path.posix.dirname(rel);await this.library.list(parentRel,connection);
    const parent=path.join(connection.root,parentRel),target=path.join(connection.root,rel);const parentStat=await fs.lstat(parent);
    if(await fs.realpath(target)!==target)return fail('附件不能包含符号链接','ATTACHMENT_SOURCE',403);
    const handle=await fs.open(target,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try {
      const before=await handle.stat();
      if(!before.isFile()||before.nlink!==1||before.mode&0o111)return fail('附件需要是独立普通文档','ATTACHMENT_SOURCE',403);
      if(before.size>32*1024*1024)return fail('附件超过 32 MiB 读取上限','ATTACHMENT_SIZE',413);
      const buffer=Buffer.alloc(before.size+1);let total=0;while(total<buffer.length){const n=await handle.read(buffer,total,buffer.length-total,null);if(!n.bytesRead)break;total+=n.bytesRead;}
      const after=await handle.stat();const current=await fs.lstat(target);
      await this.library.assertConnection(connection);await this.library.list(parentRel,connection);
      if(!same(before,after)||!same(after,current)||current.isSymbolicLink()||after.nlink!==1||total!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs||!same(parentStat,await fs.lstat(parent))||await fs.realpath(target)!==target)return fail('读取期间附件或目录已变化，请刷新原页','ATTACHMENT_CHANGED',409);
      const data=buffer.subarray(0,total);this.validateDocument(data,rel);
      if(process.platform==='win32'){const result=await windowsSafeIO(this.python,{operation:'read',root:connection.root,rootIdentity:connection.rootIdentity?[connection.rootIdentity.dev,connection.rootIdentity.ino]:undefined,parent,parentIdentity:[parentStat.dev,parentStat.ino],name:path.basename(target),identity:[before.dev,before.ino],limit:33554432},{maxOutput:50_000_000});if(typeof result.content!=='string'||!Buffer.from(result.content,'base64').equals(data))return fail('读取期间附件已变化','ATTACHMENT_CHANGED',409);}
      return {data,contentType,name:path.basename(rel),sha256:hash(data)};
    } finally {await handle.close();}
  }
  private validateDocument(data:Buffer,rel:string):void {
    const ext=path.posix.extname(rel).toLowerCase();
      if(ext==='.pdf'&&!data.subarray(0,5).equals(Buffer.from('%PDF-'))||['.docx','.pptx','.xlsx'].includes(ext)&&!data.subarray(0,4).equals(Buffer.from([80,75,3,4])))return fail('附件内容与文档类型不匹配','ATTACHMENT_TYPE',403);
      if(ext==='.txt'||ext==='.md'){try{new TextDecoder('utf-8',{fatal:true}).decode(data);}catch{return fail('文字附件需要有效的 UTF-8 编码','ATTACHMENT_TYPE',403);}if(data.includes(0)||/^(?:#!|MZ|\x7fELF)/.test(data.toString('latin1')))return fail('附件不是普通文字资料','ATTACHMENT_TYPE',403);}
  }
  async preview(input:unknown):Promise<KnowledgeAttachmentPreview> {
    const p=fields(input,['projectId','sourcePath','directory','pagePath','expectedPageSha256','expectedDocumentId','expectedLibraryId']) as unknown as KnowledgeAttachmentInput;
    if(typeof p.projectId!=='string'||!p.projectId) return fail('请先选择当前项目');
    relative(p.sourcePath);relative(p.directory,true); relative(p.pagePath);
    const source=await this.source(p.projectId,p.sourcePath); const status=await this.library.status();
    if(!status.connection?.enabled||!status.health.ok) return fail('知识库未授权','ATTACHMENT_CONNECTION',403);
    const connection=status.connection; await this.library.list(p.directory,connection);
    const document=await this.reader.snapshot(p.pagePath);
    if(document.state.documentId!==p.expectedDocumentId||document.state.libraryId!==p.expectedLibraryId||document.document.sha256!==p.expectedPageSha256||document.state.draft) return fail('知识页已变化或有编辑草稿，请先保存并重新打开','ATTACHMENT_CHANGED',409);
    const name=path.basename(p.sourcePath); const targetPath=p.directory==='.'?name:`${p.directory}/${name}`;
    const targetParent=path.join(connection.root,p.directory);const targetStat=await fs.lstat(targetParent);
    try {await fs.lstat(path.join(connection.root,targetPath)); return fail('附件已存在，请在项目中另存新名称后选择','ATTACHMENT_EXISTS',409);} catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
    const link=path.posix.relative(path.posix.dirname(p.pagePath),targetPath).split('/').map(encodeURIComponent).join('/');
    const label=name.replace(/[\\\[\]]/g,'\\$&');const reference=`${image.test(name)?'!':''}[${label}](${link})`;const newline=document.document.content.includes('\r\n')&&!document.document.content.replace(/\r\n/g,'').includes('\n')?'\r\n':'\n';const content=document.document.content+newline+newline+reference+newline;
    for(const [id,old] of this.plans)if(!old.busy&&(old.receipt||old.preview.expiresAt<=Date.now()))this.plans.delete(id);
    if(this.plans.size>=32) return fail('待确认附件过多，请重新打开工作台','ATTACHMENT_LIMIT',409);
    const details={previewId:randomUUID(),libraryRoot:connection.root,projectName:path.basename(source.root),projectId:p.projectId,sourcePath:p.sourcePath,sourceSha256:hash(source.bytes),bytes:source.bytes.length,targetPath,pagePath:p.pagePath,pageSha256:p.expectedPageSha256,reference,content,expiresAt:Date.now()+600000};
    const preview={...details,previewHash:hash(JSON.stringify({details,connection,source:[source.rootStat.dev,source.rootStat.ino,source.parentStat.dev,source.parentStat.ino,source.stat.dev,source.stat.ino],target:[targetStat.dev,targetStat.ino],state:document.state}))};
    this.plans.set(preview.previewId,{input:{...p},preview,connection,source:{...source,bytes:Buffer.alloc(0)},targetParent,targetStat,stateRevision:document.state.revision});return preview;
  }
  private async persist(plan:Plan) {
    const dir=path.join(this.appDataDir,'knowledge-attachments'); await fs.mkdir(dir,{recursive:true,mode:0o700});
    if(await fs.realpath(dir)!==dir) return fail('附件回执目录不可用','ATTACHMENT_STORAGE',500);
    // Append-only receipts preserve ambiguous outcomes across restarts.
    await fs.writeFile(path.join(dir,`${plan.preview.previewId}.${randomUUID()}.json`),JSON.stringify({recordedAt:Date.now(),projectId:plan.input.projectId,projectRoot:plan.source.root,sourcePath:plan.input.sourcePath,sourceIdentity:{dev:plan.source.stat.dev,ino:plan.source.stat.ino},projectIdentity:{dev:plan.source.rootStat.dev,ino:plan.source.rootStat.ino},sourceParentIdentity:{dev:plan.source.parentStat.dev,ino:plan.source.parentStat.ino},documentId:plan.input.expectedDocumentId,libraryId:plan.input.expectedLibraryId,receipt:plan.receipt,connection:plan.connection,directory:plan.input.directory,targetIdentity:{dev:plan.targetStat.dev,ino:plan.targetStat.ino},pageBefore:plan.preview.pageSha256,pageAfter:hash(plan.preview.content)})+'\n',{flag:'wx',mode:0o600});
  }
  async confirm(input:unknown):Promise<KnowledgeAttachmentReceipt> {
    const p=fields(input,['previewId','expectedPreviewHash','confirmed']);const plan=typeof p.previewId==='string'?this.plans.get(p.previewId):undefined;
    if(!plan||p.confirmed!==true||p.expectedPreviewHash!==plan.preview.previewHash||plan.preview.expiresAt<=Date.now()) return fail('请重新预览并确认附件','ATTACHMENT_PREVIEW',409);
    if(plan.receipt||plan.busy) return fail('本次附件已执行，请核对结果，勿重复复制','ATTACHMENT_CONSUMED',409);
    plan.busy=true;let attempted=false;let editId:string|undefined;
    try {
      await this.library.assertConnection(plan.connection);await this.library.list(plan.input.directory,plan.connection);
      const source=await this.source(plan.input.projectId,plan.input.sourcePath); const doc=await this.reader.snapshot(plan.input.pagePath);
      if(!same(source.rootStat,plan.source.rootStat)||source.root!==plan.source.root||!same(source.parentStat,plan.source.parentStat)||!same(source.stat,plan.source.stat)||hash(source.bytes)!==plan.preview.sourceSha256||doc.state.documentId!==plan.input.expectedDocumentId||doc.state.libraryId!==plan.input.expectedLibraryId||doc.state.revision!==plan.stateRevision||doc.document.sha256!==plan.preview.pageSha256||doc.state.draft||!same(await fs.lstat(plan.targetParent),plan.targetStat)) return fail('来源、目录或知识页已变化，请重新预览','ATTACHMENT_CHANGED',409);
      if(process.platform==='win32') {
        await this.library.assertConnection(plan.connection);attempted=true;
        plan.receipt={previewId:plan.preview.previewId,status:'partial',targetPath:plan.preview.targetPath,pagePath:plan.input.pagePath,sourceSha256:plan.preview.sourceSha256,error:'复制结果待核对，尚未确认知识页关联'};await this.persist(plan);
        await windowsSafeIO(this.python,{operation:'copy',root:plan.connection.root,rootIdentity:plan.connection.rootIdentity ? [plan.connection.rootIdentity.dev,plan.connection.rootIdentity.ino] : undefined,parent:plan.targetParent,parentIdentity:[plan.targetStat.dev,plan.targetStat.ino],name:path.basename(plan.preview.targetPath),sourceRoot:source.root,sourceRootIdentity:[source.rootStat.dev,source.rootStat.ino],sourceParent:path.dirname(path.join(source.root,plan.input.sourcePath)),sourceParentIdentity:[source.parentStat.dev,source.parentStat.ino],sourceName:path.basename(plan.input.sourcePath),identity:[source.stat.dev,source.stat.ino],before:plan.preview.sourceSha256,limit:33554432});
      } else {
      const sourceHandle=await fs.open(path.join(source.root,plan.input.sourcePath),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
      const parent=await fs.open(plan.targetParent,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
      try {
        await this.library.assertConnection(plan.connection);attempted=true;
        plan.receipt={previewId:plan.preview.previewId,status:'partial',targetPath:plan.preview.targetPath,pagePath:plan.input.pagePath,sourceSha256:plan.preview.sourceSha256,error:'复制结果待核对，尚未确认知识页关联'};await this.persist(plan);
        await new Promise<void>((resolve,reject)=>{const child=spawn(this.python,['-I','-B','-c',COPY],{stdio:['pipe','pipe','pipe',sourceHandle.fd,parent.fd],timeout:10000,env:{PYTHONDONTWRITEBYTECODE:'1'}});child.stdout!.resume();child.stderr!.resume();child.stdin!.on('error',()=>undefined);child.on('error',reject);child.on('close',code=>code===0?resolve():reject(new Error('附件复制结果需要核对')));child.stdin!.end(JSON.stringify({source:[source.stat.dev,source.stat.ino],parent:[plan.targetStat.dev,plan.targetStat.ino],sha256:plan.preview.sourceSha256,name:path.basename(plan.preview.targetPath)}));});
      } finally {await sourceHandle.close();await parent.close();}
      }
      await this.library.assertConnection(plan.connection);
      const target=path.join(plan.connection.root,plan.preview.targetPath);
      if(await this.verifyAttachment(target,plan.preview.sourceSha256)!=='verified') throw new Error('附件复制后核验失败');
      const state=await this.reader.mutate({path:doc.document.path,expectedDocumentId:doc.state.documentId,expectedLibraryId:doc.state.libraryId,expectedRevision:doc.state.revision,action:'draft',value:{content:plan.preview.content,baseSha256:plan.preview.pageSha256}});
      const edit=await this.editor.preview({path:doc.document.path,expectedDocumentId:state.documentId,expectedLibraryId:state.libraryId,expectedSourceSha256:plan.preview.pageSha256});editId=edit.previewId;
      if(edit.content!==plan.preview.content)throw new Error('知识页保存预览发生变化，请保留附件并重新核对');
      await this.editor.confirm({previewId:edit.previewId,expectedPreviewHash:edit.previewHash,confirmed:true});
      plan.receipt={...plan.receipt!,status:'saved',error:undefined};await this.persist(plan);return plan.receipt;
    } catch(error) {
      if(editId)this.editor.forgetCompositePreview(editId);
      plan.receipt={previewId:plan.preview.previewId,status:attempted?'partial':'not_written',targetPath:plan.preview.targetPath,pagePath:plan.input.pagePath,sourceSha256:plan.preview.sourceSha256,error:error instanceof Error?error.message:'附件操作失败'};
      await this.persist(plan);return plan.receipt;
    } finally {plan.busy=false;}
  }
  async reconcile(input:unknown):Promise<KnowledgeAttachmentReceipt> {
    const p=fields(input,['previewId']);if(typeof p.previewId!=='string'||!/^[a-f0-9-]{36}$/.test(p.previewId))return fail('回执标识无效');
    const dir=path.join(this.appDataDir,'knowledge-attachments');
    if(await fs.realpath(dir)!==dir)return fail('附件回执目录不可用','ATTACHMENT_STORAGE',500);
    const names=(await fs.readdir(dir)).filter(n=>n.startsWith(p.previewId as string+'.')&&/^[a-f0-9-]{36}\.[a-f0-9-]{36}\.json$/.test(n));
    const records=[];
    for(const name of names){const h=await fs.open(path.join(dir,name),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);try{const st=await h.stat();if(!st.isFile()||st.nlink!==1||st.size>16384)return fail('附件回执无效','ATTACHMENT_STORAGE',500);records.push(JSON.parse(await h.readFile('utf8')) as {recordedAt:number;receipt:KnowledgeAttachmentReceipt;connection:KnowledgeConnection;directory:string;targetIdentity:{dev:number;ino:number};pageBefore:string;pageAfter:string});}finally{await h.close();}}
    records.sort((a,b)=>b.recordedAt-a.recordedAt);const record=records[0];
    if(!record||record.receipt.previewId!==p.previewId)return fail('附件回执不存在','ATTACHMENT_RECEIPT',409);
    relative(record.receipt.targetPath);relative(record.receipt.pagePath);relative(record.directory,true);
    await this.library.assertConnection(record.connection); await this.library.list(record.directory,record.connection);
    if(!same(await fs.lstat(path.join(record.connection.root,record.directory)),record.targetIdentity))return fail('附件目录已变化','ATTACHMENT_CHANGED',409);
    const attachment=await this.verifyAttachment(path.join(record.connection.root,record.receipt.targetPath),record.receipt.sourceSha256);
    const doc=await this.reader.snapshot(record.receipt.pagePath);const page=doc.document.sha256===record.pageAfter?'linked':doc.document.sha256===record.pageBefore?'unchanged':'changed';
    return {...record.receipt,attachment,page};
  }
  private async verifyAttachment(target:string,sha256:string):Promise<'verified'|'missing'|'changed'> {
    try {if(await fs.realpath(target)!==target)return 'changed';const h=await fs.open(target,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);try{const st=await h.stat();if(!st.isFile()||st.nlink!==1||st.size>32*1024*1024)return 'changed';const buffer=Buffer.alloc(st.size+1);let total=0;while(total<buffer.length){const n=await h.read(buffer,total,buffer.length-total,null);if(!n.bytesRead)break;total+=n.bytesRead;}const after=await h.stat();return same(st,after)&&same(after,await fs.lstat(target))&&total===st.size&&after.mtimeMs===st.mtimeMs&&after.ctimeMs===st.ctimeMs&&hash(buffer.subarray(0,total))===sha256?'verified':'changed';}finally{await h.close();}}
    catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return 'missing';throw e;}
  }
}
