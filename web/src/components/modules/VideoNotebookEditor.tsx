import {useState} from 'react';
import type {VideoDocument, VideoDrawingAction} from '@core/video-types.js';
import {validateNotebookLayers, type VideoNotebookLayer} from '@core/video-notebook.js';
import {WorkbenchSelect} from '../WorkbenchSelect.js';
import {WorkbenchModal} from '../WorkbenchModal.js';

const names={handwriting:'手写批注',image:'图片',stroke:'箭头',waveform:'声音波形'};
export function VideoNotebookEditor({video,disabled,unsaved,onChange,onSave}:{video:VideoDocument;disabled:boolean;unsaved:boolean;onChange:(patch:Partial<VideoDocument>)=>void;onSave:()=>void}){
  const [draft,setDraft]=useState<VideoNotebookLayer|null>(null),[motion,setMotion]=useState<VideoDrawingAction|null>(null),[error,setError]=useState('');
  const layers=video.drawingOverlays??[],duration=video.shots.reduce((n,s)=>n+(s.seconds??0),0);
  function add(kind:VideoNotebookLayer['kind']){
    const start=Math.max(0,duration-4);
    const asset=video.assets.find(a=>a.kind===(kind==='waveform'?'audio':'image')&&!video.referenceAssetIds.includes(a.id)&&a.id!==video.drawingStyle?.hand?.assetId);
    setError('');setDraft({id:crypto.randomUUID(),kind,start,drawEnd:Math.min(duration,start+2),end:duration,frame:{x:.55,y:.22,w:.4,h:.2},...(kind==='handwriting'?{text:'',size:42,color:'#b75b48'}:kind==='stroke'?{points:[[0,.5],[1,.5],[.85,.2],[1,.5],[.85,.8]],lineWidth:3,color:'#b75b48'}:{assetId:asset?.id})});
  }
  function apply(){
    if(!draft)return;
    try{const [clean]=validateNotebookLayers([draft],video.assets,duration);onChange({drawingOverlays:layers.some(l=>l.id===draft.id)?layers.map(l=>l.id===draft.id?clean!:l):[...layers,clean!]});setDraft(null);setError('');}
    catch(e){setError((e as Error).message);}
  }
  function close(){setDraft(null);setMotion(null);setError('');}
  return <section className="video-card video-notebook"><h2>手绘编排</h2><p className="video-muted">随口播写重点、插入素材。选中一项调整时间与位置。</p>
    <div className="video-actions">{(Object.keys(names) as VideoNotebookLayer['kind'][]).map(kind=><button key={kind} disabled={disabled||duration<.1} onClick={()=>add(kind)}>＋ {names[kind]}</button>)}</div>
    {!duration&&<p className="video-muted">先设置分镜时长，再安排批注。</p>}
    <ul className="video-notebook-list">{layers.map(layer=><li key={layer.id}><button disabled={disabled} onClick={()=>{setError('');setDraft(structuredClone(layer));}}><strong>{layer.text||names[layer.kind]}</strong><small>{names[layer.kind]} · {layer.start.toFixed(1)}–{layer.end.toFixed(1)} 秒</small></button></li>)}</ul>
    {video.drawingActions?.map(a=><button className="video-notebook-motion" key={a.id} disabled={disabled||a.sceneEnd<=a.end} onClick={()=>{setError('');setMotion(structuredClone(a));}}>主体移位 · {a.title||a.id}<span>{a.settleFrame?'已设置':'设置'}</span></button>)}
    <div className="video-actions"><button className="video-primary" disabled={disabled||!unsaved} onClick={onSave}>保存手绘编排</button>{unsaved&&<small>有修改待保存</small>}</div>
    {draft&&<WorkbenchModal label={'编辑'+names[draft.kind]} onClose={close} compact><form className="video-notebook-form" onSubmit={e=>{e.preventDefault();apply();}}>
      <fieldset disabled={disabled}>
        {draft.kind==='handwriting'&&<label>批注内容<input autoComplete="off" maxLength={40} placeholder="写这一段真正要强调的话" value={draft.text??''} onChange={e=>setDraft({...draft,text:e.target.value})}/></label>}
        {(draft.kind==='image'||draft.kind==='waveform')&&<label>素材<WorkbenchSelect label="笔记素材" value={draft.assetId??''} options={[{value:'',label:'选择已导入素材'},...video.assets.filter(a=>a.kind===(draft.kind==='image'?'image':'audio')).map((a,i)=>({value:a.id,label:(a.kind==='image'?'图片 ':'音频 ')+(i+1)+' · '+a.path.split('/').at(-1)}))]} onChange={assetId=>setDraft({...draft,assetId})}/></label>}
        <div className="video-notebook-fields">{draft.kind==='handwriting'&&<label>字号<input type="number" min={18} max={80} value={draft.size??42} onChange={e=>setDraft({...draft,size:Number(e.target.value)})}/></label>}{draft.kind!=='image'&&<label>笔迹颜色<input type="color" value={draft.color??'#b75b48'} onChange={e=>setDraft({...draft,color:e.target.value})}/></label>}</div>
        <div className="video-notebook-fields">{(['start','drawEnd','end'] as const).map((key,i)=><label key={key}>{['开始（秒）','展开完成（秒）','离场（秒）'][i]}<input type="number" min={0} max={duration} step={.001} value={draft[key]} onChange={e=>setDraft({...draft,[key]:Number(e.target.value)})}/></label>)}</div>
        <details><summary>位置与大小</summary><div className="video-notebook-fields">{(['x','y','w','h'] as const).map((key,i)=><label key={key}>{['左侧位置（%）','顶部位置（%）','区域宽度（%）','区域高度（%）'][i]}<input type="number" min={0} max={100} step={.1} value={Math.round(draft.frame[key]*1000)/10} onChange={e=>setDraft({...draft,frame:{...draft.frame,[key]:Number(e.target.value)/100}})}/></label>)}</div></details>
      </fieldset>
      {error&&<p role="alert" className="video-error">{error}</p>}
      <footer>{layers.some(l=>l.id===draft.id)&&<button type="button" disabled={disabled} onClick={()=>{onChange({drawingOverlays:layers.filter(l=>l.id!==draft.id)});close();}}>移除</button>}<span/><button type="button" onClick={close}>取消</button><button className="video-primary" disabled={disabled} type="submit">应用修改</button></footer>
    </form></WorkbenchModal>}
    {motion&&<WorkbenchModal label="主体移位" onClose={close} compact><form className="video-notebook-form" onSubmit={e=>{e.preventDefault();if(motion.settleFrame&&(!motion.settleEnd||motion.settleEnd<=motion.end||motion.settleEnd>motion.sceneEnd)){setError('移位应在绘制完成后、当前场景结束前完成。');return;}onChange({drawingActions:video.drawingActions!.map(a=>a.id===motion.id?motion:a)});close();}}>
      <label>画完以后<WorkbenchSelect label="主体移位方式" value={motion.settleFrame?'left':'stay'} options={[{value:'stay',label:'留在原位'},{value:'left',label:'缩到左侧，右侧展开说明'}]} onChange={v=>setMotion({...motion,settleFrame:v==='left'?{x:.03,y:.24,w:.43,h:.5}:undefined,settleEnd:v==='left'?Math.min(motion.sceneEnd,motion.end+.8):undefined})}/></label>
      {motion.settleFrame&&<label>移位完成（秒）<input type="number" step={.1} min={motion.end} max={motion.sceneEnd} value={motion.settleEnd} onChange={e=>setMotion({...motion,settleEnd:Number(e.target.value)})}/></label>}
      {error&&<p role="alert" className="video-error">{error}</p>}<footer><span/><button type="button" onClick={close}>取消</button><button className="video-primary" disabled={disabled}>应用修改</button></footer>
    </form></WorkbenchModal>}
  </section>;
}
