import { useEffect, useRef, useState } from 'react';
import type { BootstrapState, WorkspaceDirectory } from '../../shared/contracts.js';
import { mobileDouyinApi, type PhoneNote, type PhoneWorkspace } from '../../lib/mobile-douyin-api.js';
import { getWorkbenchApi } from '../../lib/workbench-api.js';
import { WorkbenchModal } from '../WorkbenchModal.js';
import { ConversationModule } from './ConversationModule.js';

export interface PhoneIncoming { requestId:string; projectId:string;name:string;imagePaths:string[] }
export function phoneNoteDraft(note:Pick<PhoneNote,'id'|'name'>) {
  return `请将本次笔记「${note.name}」（noteId: ${note.id}）存入当前手机的抖音草稿。使用中栏当前默认音乐，标题与五个话题按本次要求补齐。保存后只验收一次，实际查看同次封面和音乐截图，验收完成后将本次登记原图统一移入废纸篓，其他版本保留，不公开发布。`;
}
const statusLabels:Record<string,string>={queued:'待处理',running:'处理中',interrupted:'执行结果待核对',failed:'需处理',content_verified:'待核对截图',verified:'草稿已验收',saved_unverified:'已保存，待验收',save_requested:'保存结果待核对',completed:'已完成，原图已移入废纸篓'};
export function MobileDouyinModule({bootstrap,workspaceDirectories,selectedProjectId,skillConfigurationRevision,active=true,incoming,onIncomingConsumed,onSelectProject,onAddWorkspaceDirectory}:{
  bootstrap:BootstrapState|null;workspaceDirectories:WorkspaceDirectory[];selectedProjectId:string;
  skillConfigurationRevision?:number;active?:boolean;incoming?:PhoneIncoming|null;
  onIncomingConsumed?:()=>void;onSelectProject:(id:string)=>void;onAddWorkspaceDirectory?:()=>Promise<string|null>;
}) {
  const [workspace,setWorkspace]=useState<{projectId:string;value:PhoneWorkspace}|null>(null);
  const [error,setError]=useState('');const [busy,setBusy]=useState(false);const [revision,setRevision]=useState(0);
  const [insert,setInsert]=useState<{requestId:string;text:string}|null>(null);
  const [musicDialog,setMusicDialog]=useState(false);const [song,setSong]=useState('');const [artist,setArtist]=useState('');const [version,setVersion]=useState('');
  const consumed=useRef(new Set<string>());
  const project=bootstrap?.projects.find(value=>value.id===selectedProjectId&&value.status!=='missing');
  const data=workspace?.projectId===project?.id?workspace?.value:null;
  useEffect(()=>{
    if(!active||!project)return;
    const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
    const refresh=async()=>{
      try{const value=await mobileDouyinApi.workspace(project.id,controller.signal);if(controller.signal.aborted)return;setWorkspace({projectId:project.id,value});setError('');
        timer=setTimeout(()=>void refresh(),value.notes.some(note=>note.status==='running')?2500:6000);
      }catch(reason){if(!controller.signal.aborted)setError(reason instanceof Error?reason.message:String(reason));}
    };
    void refresh();return()=>{controller.abort();clearTimeout(timer);};
  },[project?.id,active,revision,skillConfigurationRevision]);
  useEffect(()=>{setInsert(null);},[project?.id]);
  useEffect(()=>{
    if(!active||!incoming||incoming.projectId!==project?.id||consumed.current.has(incoming.requestId))return;
    consumed.current.add(incoming.requestId);setBusy(true);
    void mobileDouyinApi.add(project.id,{imagePaths:incoming.imagePaths,name:incoming.name}).then(note=>{
      setInsert({requestId:crypto.randomUUID(),text:phoneNoteDraft(note)});setRevision(value=>value+1);onIncomingConsumed?.();
    }).catch(reason=>{consumed.current.delete(incoming.requestId);setError(reason instanceof Error?reason.message:String(reason));}).finally(()=>setBusy(false));
  },[incoming?.requestId,project?.id,active,revision]);
  async function addDirectory(){
    if(!project)return;setBusy(true);setError('');
    try{const picked=await getWorkbenchApi().pickProjectDirectory();if(!picked)return;
      const note=await mobileDouyinApi.add(project.id,{sourceDirectory:picked.path});
      setInsert({requestId:crypto.randomUUID(),text:phoneNoteDraft(note)});setRevision(value=>value+1);
    }catch(reason){setError(reason instanceof Error?reason.message:String(reason));}finally{setBusy(false);}
  }
  async function selectMusic(selectedMusicId:string){
    setBusy(true);try{const value=await mobileDouyinApi.music({selectedMusicId});setWorkspace(current=>current?{...current,value:{...current.value,...value}}:current);setError('');}
    catch(reason){setError(reason instanceof Error?reason.message:String(reason));}finally{setBusy(false);}
  }
  async function addMusic(){
    setBusy(true);try{const value=await mobileDouyinApi.music({add:{name:song,artist,version}});setWorkspace(current=>current?{...current,value:{...current.value,...value}}:current);setMusicDialog(false);setSong('');setArtist('');setVersion('');setError('');}
    catch(reason){setError(reason instanceof Error?reason.message:String(reason));}finally{setBusy(false);}
  }
  return <div className="mobile-douyin" aria-label="手机抖音" hidden={!active}>
    <link rel="stylesheet" href={new URL('./mobile-douyin.css',import.meta.url).href}/>
    <aside className="mobile-douyin__sidebar">
      <section aria-labelledby="phone-music-heading"><div className="mobile-douyin__section-heading"><h2 id="phone-music-heading">常用音乐</h2><button type="button" disabled={busy} onClick={()=>setMusicDialog(true)} aria-label="添加常用音乐">＋</button></div>
        <div className="mobile-douyin__music">{data?.music.map(music=><button type="button" key={music.id} className="mobile-douyin__song" aria-pressed={data.selectedMusicId===music.id} disabled={busy} onClick={()=>void selectMusic(music.id)}>
          <span className="mobile-douyin__music-icon" aria-hidden="true">♪</span><span><strong>{music.name}</strong><small>{[music.artist,music.version,music.seconds?`${music.seconds}秒`:null].filter(Boolean).join(' · ')||'未指定作者与版本'}</small></span><span className="mobile-douyin__selected" aria-hidden="true">{data.selectedMusicId===music.id?'✓':''}</span>
        </button>)}</div>
      </section>
      <section className="mobile-douyin__notes" aria-labelledby="phone-notes-heading"><div className="mobile-douyin__section-heading"><h2 id="phone-notes-heading">本次笔记</h2><button type="button" disabled={!project||busy} onClick={()=>void addDirectory()}>添加</button></div>
        {!data?.notes.length&&<p className="mobile-douyin__muted">添加一套图片，或从历史记录选择成品。</p>}
        {data?.notes.map(note=><button className="mobile-douyin__note" key={note.id} type="button" onClick={()=>setInsert({requestId:crypto.randomUUID(),text:note.runId?`请读取本次笔记 ${note.id} 的状态，沿用原任务处理，不重复传图、找歌或保存。`:phoneNoteDraft(note)})}>
          <img src={note.previewUrl} alt=""/><span><strong>{note.name}</strong><small>{note.images.length}张 · {statusLabels[note.status]??'处理中'}</small>{note.actualMusic&&<small>{note.actualMusic.name}{note.actualMusic.seconds?` · ${note.actualMusic.seconds}秒`:''}</small>}{note.error&&<small className="mobile-douyin__error">{note.error}</small>}</span>
        </button>)}
      </section>
      <p className="mobile-douyin__footnote">存入草稿并验收后，本次图片统一移入废纸篓。</p>
    </aside>
    <main className="mobile-douyin__main">
      {error&&<p className="mobile-douyin__notice" role="alert">{error}<button type="button" onClick={()=>setRevision(value=>value+1)}>重试</button></p>}
      {!project&&<p className="mobile-douyin__notice">请先选择工作台项目。</p>}
      {project&&data&&<ConversationModule key={project.id} bootstrap={bootstrap} workspaceDirectories={workspaceDirectories} selectedProjectId={project.id} skillConfigurationRevision={skillConfigurationRevision} active={active} embedded pinnedSkill={data.binding} insertTextRequest={insert} composerPlaceholder="添加笔记，告诉我标题和话题要求；我会存入当前手机的抖音草稿…" onSelectProject={onSelectProject} onAddWorkspaceDirectory={onAddWorkspaceDirectory}/>}
      {project&&!data&&!error&&<p className="mobile-douyin__notice">正在读取本次笔记…</p>}
    </main>
    {musicDialog&&<WorkbenchModal label="添加常用音乐" compact onClose={()=>{if(!busy)setMusicDialog(false);}}><form className="mobile-douyin__music-form" onSubmit={event=>{event.preventDefault();void addMusic();}}>
      <label>歌名<input autoFocus required maxLength={100} value={song} onChange={event=>setSong(event.target.value)}/></label><label>作者<input maxLength={100} value={artist} onChange={event=>setArtist(event.target.value)} placeholder="选填"/></label><label>版本<input maxLength={100} value={version} onChange={event=>setVersion(event.target.value)} placeholder="选填，如剪辑版"/></label>
      <div><button type="button" disabled={busy} onClick={()=>setMusicDialog(false)}>取消</button><button type="submit" disabled={busy||!song.trim()}>保存并设为默认</button></div>
    </form></WorkbenchModal>}
  </div>;
}
