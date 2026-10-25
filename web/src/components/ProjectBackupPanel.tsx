import { useEffect, useState } from "react";
import { GitHubApiError, projectBackupApi, type GitHubMappings, type ProjectBackupPreview, type ProjectBackupReceipt, type ProjectBackupSnapshot } from "../lib/github-api.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";

export function ProjectBackupPanel({ data }: { data: GitHubMappings }) {
  const [projectId,setProjectId] = useState("");
  const [preview,setPreview] = useState<ProjectBackupPreview|null>(null);
  const [approved,setApproved] = useState(false);
  const [snapshots,setSnapshots] = useState<ProjectBackupSnapshot[]>([]);
  const [selection,setSelection] = useState("");
  const [receipts,setReceipts] = useState<ProjectBackupReceipt[]>([]);
  const [busy,setBusy] = useState(false), [error,setError] = useState("");
  useEffect(() => { let live=true; void projectBackupApi.receipts().then(r=>{if(live)setReceipts(r);},()=>{if(live)setError("作业记录读取失败，请刷新重试。");}); return ()=>{live=false;}; },[]);
  useEffect(() => {
    if (!receipts.some(r=>r.state==="uploading"||r.state==="restoring")) return;
    const timer=setInterval(()=>{void projectBackupApi.receipts().then(setReceipts,()=>setError("进度读取中断，请刷新回执，暂勿重新上传。"));},2000);
    return ()=>clearInterval(timer);
  },[receipts]);
  async function run(operation:()=>Promise<void>) { if(busy)return;setBusy(true);setError("");try{await operation();}catch(e){setError(e instanceof GitHubApiError?e.message:"操作失败，请核对作业回执。");}finally{setBusy(false);} }
  const active=busy||receipts.some(r=>r.state==="uploading"||r.state==="restoring");
  const selected=snapshots.find(s=>s.id===selection);
  return <section aria-label="项目备份与恢复" className="github-repository-panel__list">
    <h4>项目备份与恢复</h4>
    <p className="muted">每次建立独立文件快照，保留仓库历史。工作台安全预算为每次 5000 个文件、512 MB，每文件 50 MB；这是本应用预算。知识库不自动备份。</p>
    <WorkbenchSelect label="备份项目" value={projectId} disabled={active} onChange={value=>{setProjectId(value);setPreview(null);setApproved(false);setSnapshots([]);setSelection("");}} options={[{value:"",label:"选择已关联项目"},...data.mappings.map(m=>({value:m.localProjectId,label:`${data.localProjects.find(p=>p.id===m.localProjectId)?.name??"已登记项目"} → ${m.fullName}`}))]} />
    <div className="github-repository-panel__actions">
      <button className="ghost-button" disabled={active||!projectId} onClick={()=>void run(async()=>{setPreview(null);setApproved(false);setPreview(await projectBackupApi.preview(projectId));})}>预览备份文件</button>
      <button className="ghost-button" disabled={active||!projectId} onClick={()=>void run(async()=>{setSelection("");setSnapshots((await projectBackupApi.snapshots(projectId)).snapshots);})}>查看可恢复快照</button>
      <button className="ghost-button" disabled={busy} onClick={()=>void run(async()=>setReceipts(await projectBackupApi.receipts()))}>刷新作业回执</button>
    </div>
    {error&&<p role="alert">{error}</p>}
    {busy&&<p role="status">正在核对本次操作…</p>}
    {preview&&<article className="github-repository-panel__card">
      <strong>{preview.projectName} → {preview.repository}</strong>
      <p>{preview.visibility === "public" ? "公开仓库：本次备份文件将公开可见。" : preview.visibility === "internal" ? "组织内部仓库：本次备份文件在组织内可见。" : "私有仓库：本次备份文件仅对获授权的仓库成员可见。"}</p>
      <p>{preview.files.length} 个文件，共 {preview.totalBytes.toLocaleString()} 字节。复用 {preview.requestEstimate.reusedBlobs} 个已有文件对象，确认后预计 {preview.requestEstimate.writes} 次远端写入及 {preview.requestEstimate.readbacks} 次读取请求（含仓库身份、分支、提交和清单核对）；网络中断时先核对回执。</p>
      <details><summary>审阅本次完整文件集与校验值</summary><ul>{preview.files.map(f=><li key={f.path}>{f.path} · {f.bytes} 字节 · SHA-256：{f.sha256}</li>)}</ul></details>
      <details><summary>已排除 {preview.excluded.length} 项</summary><ul>{preview.excluded.map(name=><li key={name}>{name}</li>)}</ul></details>
      {preview.blocked.length>0&&<div role="alert"><p>以下项目含疑似敏感内容、不支持的二进制、链接或超限文件，本次备份已阻断。请在项目中自行处理后重新预览。</p><ul>{preview.blocked.map(name=><li key={name}>{name}</li>)}</ul></div>}
      <label><input type="checkbox" checked={approved} disabled={active||preview.blocked.length>0} onChange={event=>setApproved(event.target.checked)} />本人已审阅上述完整文件集，同意上传至 {preview.repository}（{preview.visibility === "public" ? "公开" : preview.visibility === "internal" ? "组织内部" : "私有"}仓库）</label>
      <button className="primary-button" disabled={active||!approved||preview.blocked.length>0||!preview.files.length} onClick={()=>void run(async()=>{await projectBackupApi.confirm(preview);setPreview(null);setApproved(false);setReceipts(await projectBackupApi.receipts());})}>确认上传至{preview.visibility === "public" ? "公开" : preview.visibility === "internal" ? "组织内部" : "私有"}仓库 {preview.repository}</button>
    </article>}
    {snapshots.length>0&&<article className="github-repository-panel__card"><WorkbenchSelect label="恢复快照" value={selection} disabled={active} onChange={setSelection} options={[{value:"",label:"选择快照"},...snapshots.map(s=>({value:s.id,label:`快照 ${s.id.slice(0,8)}`}))]} /><p className="muted">恢复到当前项目保存位置内的新文件夹，核验后登记为新项目。不会运行代码或安装依赖。</p><button className="primary-button" disabled={active||!selected} onClick={()=>void run(async()=>{if(selected)await projectBackupApi.restore(projectId,selected);setReceipts(await projectBackupApi.receipts());})}>确认恢复为新项目</button></article>}
    {receipts.map(r=><article key={r.id} className="github-repository-panel__card"><strong>{r.repository}</strong><p role="status">{r.message}</p>{r.restoredPath&&<p>{r.restoredPath}</p>}{r.state==="unknown"&&<button disabled={busy} className="ghost-button" onClick={()=>void run(async()=>{await projectBackupApi.reconcile(r.id);setReceipts(await projectBackupApi.receipts());})}>只读核对远端结果</button>}{(r.state==="uploading"||r.state==="restoring")&&<p className="muted">作业正在后台执行；离开设置不会重新上传。</p>}</article>)}
  </section>;
}
