import { useEffect, useRef, useState } from 'react';
import { knowledgeApi } from '../lib/knowledge-api.js';
import { WorkbenchSelect } from './WorkbenchSelect.js';
import type { KnowledgeAttachmentPreview, KnowledgeAttachmentReceipt } from '@core/knowledge-attachments.js';
export type KnowledgeAttachmentApi = Pick<typeof knowledgeApi,'status'|'attachmentBrowse'|'attachmentPreview'|'attachmentConfirm'|'attachmentReconcile'>;
export function KnowledgeAttachmentPanel({projectId,page,onSaved,api=knowledgeApi}:{projectId:string;page:{path:string;sha256:string;documentId:string;libraryId:string};onSaved:()=>void;api?:KnowledgeAttachmentApi}) {
  const [sourceDirectory,setSourceDirectory]=useState('.'),[directory,setDirectory]=useState('');
  const [listing,setListing]=useState<Awaited<ReturnType<KnowledgeAttachmentApi['attachmentBrowse']>>|null>(null),[source,setSource]=useState('');
  const [preview,setPreview]=useState<KnowledgeAttachmentPreview|null>(null),[receipt,setReceipt]=useState<KnowledgeAttachmentReceipt|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const generation=useRef(0);
  useEffect(()=>{let active=true;setPreview(null);setReceipt(null);setSource('');setError('');
    setBusy(false);if(!projectId)return;
    try{const id=window.localStorage.getItem(`knowledge-attachment:${projectId}:${page.libraryId}:${page.path}`);if(id){setBusy(true);void api.attachmentReconcile({previewId:id}).then(value=>{if(active)setReceipt(value);}).catch(c=>{if(active)setError(c instanceof Error?c.message:'上次附件结果需要核对');}).finally(()=>{if(active)setBusy(false);});}}catch{setError('无法读取附件恢复记录，请保留本次操作结果。');}
    void (async()=>{const status=await api.status();const allowed=status.connection?.allowedDirectories??[];const parent=page.path.includes('/')?page.path.slice(0,page.path.lastIndexOf('/')):'.';const initial=directory||(allowed.some(d=>d==='.'||parent===d||parent.startsWith(d+'/'))?parent:allowed[0]);if(!initial)throw new Error('请先授权知识库目录');const value=await api.attachmentBrowse({projectId,sourceDirectory,directory:initial});if(active){setListing(value);if(!directory)setDirectory(value.directories.find(e=>['assets','attachments','附件'].includes(e.name.toLowerCase()))?.path??initial);}})().catch(c=>{if(active)setError(c instanceof Error?c.message:'文件读取失败');});
    return()=>{active=false;generation.current++;};
  },[projectId,sourceDirectory,directory,page.path]);
  async function run(action:()=>Promise<void>) {const current=generation.current;setBusy(true);setError('');try{await action();}catch(c){if(current===generation.current)setError(c instanceof Error?c.message:'操作未完成');}finally{if(current===generation.current)setBusy(false);}}
  return <section aria-label="项目附件审阅"><p>选择当前项目中的资料，将副本保存到知识库，并在本页末尾关联。原文件保留。</p>
    {!projectId&&<p>请先选择当前工作项目。</p>}
    <p>项目资料：{sourceDirectory==='.'?'项目文件夹':sourceDirectory}</p>
    {sourceDirectory!=='.'&&<button disabled={busy||!!receipt} onClick={()=>setSourceDirectory(sourceDirectory.includes('/')?sourceDirectory.slice(0,sourceDirectory.lastIndexOf('/')):'.')}>上一级项目文件夹</button>}
    {listing?.entries.map(e=><button key={e.path} disabled={busy||!!receipt} aria-pressed={source===e.path} onClick={()=>{setPreview(null);if(e.type==='directory')setSourceDirectory(e.path);else setSource(e.path);}}>{e.type==='directory'?'打开文件夹：':'选择资料：'}{e.name}</button>)}
    {listing&&<><label>保存位置<WorkbenchSelect label="附件保存位置" value={directory} options={[...new Set([...listing.allowedDirectories,directory,...listing.directories.map(e=>e.path)])].map(value=>({value,label:value==='.'?'知识库文件夹':value}))} onChange={setDirectory} disabled={busy||!!receipt}/></label><p>关联知识页：{page.path}</p></>}
    {source&&!receipt&&<button className="primary-button" disabled={busy} onClick={()=>void run(async()=>{const generationAtStart=generation.current;const value=await api.attachmentPreview({projectId,sourcePath:source,directory,pagePath:page.path,expectedPageSha256:page.sha256,expectedDocumentId:page.documentId,expectedLibraryId:page.libraryId});if(generationAtStart===generation.current)setPreview(value);})}>预览复制与关联</button>}
    {preview&&<div><p>来源项目：{preview.projectName}</p><p>知识库：{preview.libraryRoot}</p><p>资料：{preview.sourcePath}（{preview.bytes} 字节）</p><p>副本：{preview.targetPath}</p><p>本页末尾将增加：</p><pre>{preview.reference}</pre>{!receipt&&<button className="primary-button" disabled={busy} onClick={()=>void run(async()=>{window.localStorage.setItem(`knowledge-attachment:${projectId}:${page.libraryId}:${page.path}`,preview.previewId);setReceipt({previewId:preview.previewId,status:'partial',targetPath:preview.targetPath,pagePath:preview.pagePath,sourceSha256:preview.sourceSha256,error:'已提交本次确认，请核对结果，勿重复复制。'});const result=await api.attachmentConfirm({previewId:preview.previewId,expectedPreviewHash:preview.previewHash,confirmed:true});setReceipt(result);if(result.status==='saved')onSaved();})}>确认复制并关联本页</button>}</div>}
    {receipt&&<div role="status"><p>{receipt.status==='saved'?'附件已复制，本页已关联。':receipt.status==='partial'?'部分步骤需要核对，请保留现有文件，勿重复复制。':'附件未写入，请重新选择并预览。'}</p>{receipt.error&&<p>{receipt.error}</p>}<button disabled={busy} onClick={()=>void run(async()=>setReceipt(await api.attachmentReconcile({previewId:receipt.previewId})))}>核对实际结果</button>{receipt.attachment&&<p>附件：{receipt.attachment==='verified'?'已核验':receipt.attachment==='missing'?'未发现':'已变化'}；知识页：{receipt.page==='linked'?'已关联':receipt.page==='unchanged'?'尚未关联':'已变化'}</p>}</div>}
    {receipt&&(receipt.status!=='partial'||receipt.attachment==='verified'&&receipt.page==='linked')&&<button disabled={busy} onClick={()=>{window.localStorage.removeItem(`knowledge-attachment:${projectId}:${page.libraryId}:${page.path}`);setReceipt(null);setPreview(null);setSource('');}}>选择另一份资料</button>}
    {error&&<p role="alert">{error}</p>}
  </section>;
}
