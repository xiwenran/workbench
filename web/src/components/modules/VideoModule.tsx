import { useEffect, useRef, useState } from 'react';
import type { VideoDocument, VideoShot, VideoStatus } from '@core/video-types.js';
import { videoShotHasPicture } from '@core/video-types.js';
import { videoApi, type VideoWorkspace,type VideoUsage,type VideoTopics,type VideoImageQuote } from '../../lib/video-api.js';
import { knowledgeApi, type KnowledgeSearch } from '../../lib/knowledge-api.js';
import { WorkbenchSelect } from '../WorkbenchSelect.js';
import { WorkbenchModal } from '../WorkbenchModal.js';
import type { VideoVoiceEmotion, VideoVoiceQuote } from '@core/video-types.js';
import {ConversationModule} from './ConversationModule.js';
import type {BootstrapState,WorkspaceDirectory} from '../../shared/contracts.js';
import {videoConversationEntries} from '../../lib/video-conversation-display.js';
import {VideoNotebookEditor} from './VideoNotebookEditor.js';
import {VideoConversationResults} from './VideoConversationResults.js';
import {videoReferenceImage} from '../../lib/video-reference-files.js';
export interface VideoConversationContext {bootstrap:BootstrapState|null;workspaceDirectories:WorkspaceDirectory[];skillConfigurationRevision:number;onSelectProject:(id:string)=>void;onResearch?:()=>void}

const videoSteps = ['文稿', '分镜', '画面', '配音', '合成'] as const;
/** 按视频状态推算已完成到第几步，只用于显示进度，不参与流程判断 */
const videoStepDone: Partial<Record<VideoStatus, number>> = { draft: 0, planned: 2, making_images: 2, making_audio: 3, ready: 4, rendering: 4, preview_ready: 5, approved: 5, complete: 5 };
const statusLabels: Record<VideoStatus, string> = { draft: '草稿', planned: '分镜已准备', making_images: '正在制作画面',making_audio:'正在制作配音', ready: '素材已准备', rendering: '正在合成', preview_ready: '短样可预览', approved: '短样已确认', complete: '已导出，待核查', failed: '本次未完成', unknown: '状态待核实' };
const running = (video?: VideoDocument | null) => video?.jobs.some(job => job.state === 'running') ?? false;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const templateSamples = [
  { id: 'handdraw', name: '手绘讲解', description: '描线、上色、手写批注' },
  { id: 'material', name: '动效讲解', description: '真实画面、动效口播' },
] as const;

/** Keep each visited project's drafts mounted; leaving a project never cancels its jobs. */
export function VideoModule({ projectId, active = true,conversationContext }: { projectId: string; active?: boolean;conversationContext?:VideoConversationContext }) {
  const [visited, setVisited] = useState<string[]>([]);
  useEffect(() => { if (projectId) setVisited(previous => previous.includes(projectId) ? previous : [...previous, projectId]); }, [projectId]);
  const projects = projectId && !visited.includes(projectId) ? [...visited, projectId] : visited;
  return <div className="video-module" hidden={!active}>
    {!projectId && <p className="video-empty">视频保存位置尚未准备，请刷新工作台。</p>}
    {projects.map(id => <div key={id} className="video-module__project" hidden={id !== projectId}><VideoWorkspaceView projectId={id} active={active && id === projectId} conversationContext={conversationContext} /></div>)}
  </div>;
}

function VideoWorkspaceView({ projectId, active,conversationContext }: { projectId: string; active: boolean;conversationContext?:VideoConversationContext }) {
  const [workspace, setWorkspace] = useState<VideoWorkspace | null>(null);
  const [selected, setSelected] = useState('');
  const [drafts, setDrafts] = useState<Record<string, VideoDocument>>({});
  const [dirty, setDirty] = useState<Record<string, boolean>>({});
  const [newTitle, setNewTitle] = useState('');
  const [composerSession, setComposerSession] = useState(0);
  const [newTemplate, setNewTemplate] = useState<VideoDocument['template']>('handdraw');
  const [sample, setSample] = useState<(typeof templateSamples)[number] | null>(null);
  const voicePicker = useRef<HTMLInputElement>(null);
  const subtitlePicker = useRef<HTMLInputElement>(null);
  const [referenceDrafts, setReferenceDrafts] = useState<Record<string, File[]>>({});
  const newVideoIntent = useRef(false);
  const [sidePanel, setSidePanel] = useState<'settings' | 'preview' | null>(null);
  const [previewShot, setPreviewShot] = useState('');
  const [sourceTitle, setSourceTitle] = useState(''), [sourceText, setSourceText] = useState(''), [sourceUrl, setSourceUrl] = useState('');
  const [query, setQuery] = useState(''), [knowledge, setKnowledge] = useState<KnowledgeSearch | null>(null);
  const [knowledgeSection,setKnowledgeSection]=useState(''),[knowledgeExcerpt,setKnowledgeExcerpt]=useState('');
  const [usage,setUsage]=useState<VideoUsage|null>(null),[usageError,setUsageError]=useState('');
  const [topics,setTopics]=useState<VideoTopics|null>(null),[topicsLoading,setTopicsLoading]=useState(false);
  const [searching, setSearching] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [voiceEmotion,setVoiceEmotion]=useState<VideoVoiceEmotion>('auto');
  const [voiceQuote,setVoiceQuote]=useState<{videoId:string;revision:number;quote:VideoVoiceQuote}|null>(null);
  const [imageQuote, setImageQuote] = useState<{ videoId: string; shotId?: string; quote: VideoImageQuote } | null>(null);
  const lock = useRef(false), mutationEpoch = useRef(0), alive = useRef(true), loadSequence = useRef(0), searchSequence = useRef(0);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const video = selected ? drafts[selected] ?? (workspace?.videos ?? []).find(item => item.id === selected) : undefined;
  const referenceKey = video?.id ?? '';
  const pendingReferences = referenceDrafts[referenceKey] ?? [];
  const templates = (workspace?.templates ?? []).filter(template => template.id !== 'characters' || video?.template === 'characters');
  const unsaved = !!dirty[selected], working = running(video), disabled = busy || working || !!(video?.jobs ?? []).some(job=>job.state==='unknown');
  const currentVoiceContext=useRef({id:selected,revision:video?.revision,active,emotion:voiceEmotion});
  currentVoiceContext.current={id:selected,revision:video?.revision,active,emotion:voiceEmotion};
  useEffect(()=>{setVoiceQuote(null);},[selected,video?.revision,active,voiceEmotion]);
  useEffect(() => { setImageQuote(null); }, [selected, video?.revision, active]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  function accept(document: VideoDocument) {
    if (!alive.current) return;
    setWorkspace(previous => previous ? { ...previous, videos: [document, ...previous.videos.filter(item => item.id !== document.id)] } : previous);
    setDrafts(previous => ({ ...previous, [document.id]: document }));
    dirtyRef.current = { ...dirtyRef.current, [document.id]: false };
    setDirty(previous => ({ ...previous, [document.id]: false }));
  }
  async function load() {
    const sequence = ++loadSequence.current;
    try {
      const result = await videoApi.workspace(projectId);
      if (!alive.current || sequence !== loadSequence.current) return;
      setWorkspace(result);
      setDrafts(previous => {
        const next = { ...previous };
        for (const document of result.videos) {
          if (!dirtyRef.current[document.id] && (!next[document.id] || next[document.id].revision <= document.revision)) next[document.id] = document;
        }
        return next;
      });
      setSelected(previous => previous || (newVideoIntent.current ? '' : result?.videos?.[0]?.id) || ''); setError('');
    } catch (failure) { if (alive.current && sequence === loadSequence.current) setError(message(failure)); }
  }
  useEffect(() => { if (active) void load(); }, [active, projectId]);
  useEffect(()=>{if(!active||!video)return;let stopped=false;setUsage(null);setUsageError('');void videoApi.usage(projectId,video.id).then(value=>{if(!stopped)setUsage(value);}).catch(error=>{if(!stopped)setUsageError(message(error));});return()=>{stopped=true;};},[active,projectId,video?.id,video?.revision,working]);
  useEffect(() => {
    if (!active || !video || !working) return;
    let stopped = false, timer: ReturnType<typeof setTimeout>;
    const id = video.id;
    async function poll() {
      const epoch = mutationEpoch.current;
      try {
        const result = await videoApi.get(projectId, id);
        if (stopped || !alive.current) return;
        if (!lock.current && epoch === mutationEpoch.current) accept(result);
        if (running(result)) timer = setTimeout(poll, 1600);
      } catch (failure) { if (!stopped && alive.current) setError(message(failure)); }
    }
    timer = setTimeout(poll, 1600);
    return () => { stopped = true; clearTimeout(timer); };
  }, [active, projectId, video?.id, working]);

  async function mutate(operation: () => Promise<VideoDocument>, after?: (document: VideoDocument) => void, propagateError = false) {
    if (lock.current) return;
    lock.current = true; mutationEpoch.current += 1; loadSequence.current += 1; setBusy(true); setError('');
    try { const result = await operation(); accept(result); if (alive.current) after?.(result); }
    catch (failure) { if (alive.current) setError(message(failure)); if (propagateError) throw failure; }
    finally { lock.current = false; if (alive.current) setBusy(false); }
  }
  function edit(patch: Partial<VideoDocument>) {
    if (!video) return;
    setDrafts(previous => ({ ...previous, [video.id]: { ...video, ...patch } }));
    dirtyRef.current = { ...dirtyRef.current, [video.id]: true };
    setDirty(previous => ({ ...previous, [video.id]: true }));
  }
  function editShot(id: string, patch: Partial<VideoShot>) { if (video) edit({ shots: video.shots.map(shot => shot.id === id ? { ...shot, ...patch } : shot) }); }
  function selectTemplate(template: VideoDocument['template']) {
    if (disabled) return;
    if (!video) { setNewTemplate(template); return; }
    if (video.template !== template) edit({ template, ...(template === 'material' ? { ratio: '16:9' } : {}) });
  }
  function save() {
    if (!video) return;
    const { id, revision, title, brief, audience, template, ratio, targetSeconds, shots,drawingTool,drawingOverlays,drawingActions } = video;
    void mutate(() => videoApi.update(projectId, id, { revision, title, brief, audience, template, ratio, targetSeconds, shots,...(template==='handdraw'?{drawingTool,drawingOverlays,drawingActions}:{}) }));
  }
  function action(kind: 'plan' | 'images' | 'preview' | 'approve' | 'render' | 'cancel' | 'recover' | 'voice', shotId?: string) {
    if(kind==='voice'){void requestVoice();return;}
    if (kind === 'images') { void requestImages(shotId); return; }
    if (video) void mutate(() => videoApi.action(projectId, video.id, video.revision, kind, shotId));
  }
  async function requestImages(shotId?: string) {
    if (!video || !active || disabled || unsaved || lock.current) return;
    const { id, revision } = video;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const quote = await videoApi.imageQuote(projectId, id, revision, shotId);
      const current = currentVoiceContext.current;
      if (alive.current && current.active && current.id === id && current.revision === revision && !dirtyRef.current[id]) {
        if (!quote.shots.length) { setError('当前分镜画面已就绪'); return; }
        setImageQuote({ videoId: id, shotId, quote });
      }
    } catch (failure) {
      if (alive.current) setError(message(failure));
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  }
  function confirmImages() {
    if (!imageQuote || !video || disabled || unsaved || imageQuote.videoId !== video.id
      || imageQuote.quote.revision !== video.revision) return;
    const { videoId, shotId, quote } = imageQuote;
    setImageQuote(null);
    void mutate(() => videoApi.images(projectId, videoId, quote.revision, quote.id, shotId));
  }
  async function requestVoice(){
    if(!video||disabled||unsaved||lock.current)return;
    const id=video.id,revision=video.revision;
    lock.current=true;setBusy(true);setError('');
    try{
      const quote=await videoApi.voiceQuote(projectId,id,revision,voiceEmotion);
      const current=currentVoiceContext.current;
      if(alive.current&&current.active&&current.id===id&&current.revision===revision&&current.emotion===quote.emotion&&!dirtyRef.current[id])setVoiceQuote({videoId:id,revision,quote});
    }catch(failure){if(alive.current)setError(message(failure));}
    finally{lock.current=false;if(alive.current)setBusy(false);}
  }
  function confirmVoice(){
    const selectedQuote=voiceQuote;if(!selectedQuote||!active||disabled||selectedQuote.quote.unavailableReason||!video||video.id!==selectedQuote.videoId||video.revision!==selectedQuote.revision||voiceEmotion!==selectedQuote.quote.emotion||unsaved)return;
    setVoiceQuote(null);
    void mutate(()=>videoApi.voice(projectId,selectedQuote.videoId,selectedQuote.revision,{quoteId:selectedQuote.quote.id,approvedMaxRmb:selectedQuote.quote.maxRmb,emotion:selectedQuote.quote.emotion}));
  }
  function stageReferences(files: File[]) {
    if (disabled || unsaved || lock.current) { setError('请先保存视频修改并等待当前制作结束。'); return; }
    if (files.some(file => !/\.(png|jpe?g|webp|mp4|mov|webm|m4v)$/i.test(file.name))) {
      setError('参考素材支持 PNG、JPG、WebP、MP4、MOV、WebM 和 M4V。');
      return;
    }
    setError('');
    setReferenceDrafts(previous => ({ ...previous, [referenceKey]: [...(previous[referenceKey] ?? []), ...files] }));
  }
  function removeReference(key: string, file: File) {
    setReferenceDrafts(previous => ({ ...previous, [key]: (previous[key] ?? []).filter(item => item !== file) }));
  }
  async function importReferences(document: VideoDocument, files: File[], key: string) {
    for (const file of files) {
      const image = await videoReferenceImage(file);
      document = await videoApi.upload(projectId, document.id, document.revision, 'image', image, true);
      accept(document);
      removeReference(key, file);
    }
    return document;
  }
  async function startFromChat(text: string) {
    if (!text.trim() || disabled || unsaved || !workspace?.modelAvailable) throw new Error('请先保存视频修改并确认 AI 已连接，再继续制作。');
    await mutate(async () => {
      let document = video;
      if (!document) {
        document = await videoApi.create(projectId, { title: text.split('\n')[0].slice(0, 40), brief: text, template: newTemplate, ...(newTemplate==='handdraw'?{handdrawPreset:'xili-notes-v1' as const}:{}) });
        accept(document);
        newVideoIntent.current = false;
        setSelected(document.id);
        if (pendingReferences.length) setReferenceDrafts(previous => ({ ...previous, '': [], [document!.id]: pendingReferences }));
      } else if (document.brief !== text) {
        const brief = document.brief.trim() ? `${document.brief}\n\n本轮补充要求：\n${text}` : text;
        document = await videoApi.update(projectId, document.id, { revision: document.revision, brief });
        accept(document);
      }
      document = await importReferences(document, pendingReferences, document.id);
      return videoApi.action(projectId, document.id, document.revision, 'plan');
    }, () => { void load(); }, true);
  }
  async function sendToVideo(text: string) {
    if (!video || !creationThread) throw new Error('请先创建视频会话。');
    let document = video;
    if (pendingReferences.length) await mutate(async () => { document = await importReferences(document, pendingReferences, referenceKey); return document; }, undefined, true);
    const started = await videoApi.chat(projectId, document.id, document.revision, creationThread, text);
    void load();
    return started;
  }
  function upload(file: File | undefined, kind: 'image' | 'audio', reference = false, music = false) {
    if (file && video) void mutate(() => videoApi.upload(projectId, video.id, video.revision, kind, file, reference, music));
  }
  function importShotImage(file: File | undefined, shotId: string) {
    if (!file || !video || unsaved || disabled) return;
    const current = video;
    void mutate(async () => {
      const uploaded = await videoApi.upload(projectId, current.id, current.revision, 'image', file, false);
      accept(uploaded);
      const asset = uploaded.assets.find(item => item.kind === 'image' && !current.assets.some(previous => previous.id === item.id));
      if (!asset) throw new Error('上传结果中未找到新画面，请刷新核实已保存素材。');
      try {
        return await videoApi.update(projectId, uploaded.id, { revision: uploaded.revision, shots: uploaded.shots.map(shot => shot.id === shotId ? { ...shot, imageAssetId: asset.id } : shot) });
      } catch (failure) {
        throw new Error(`画面已保存，关联分镜失败：${message(failure)}。可从「选择已有画面」重新选择。`);
      }
    });
  }
  async function search() {
    if (searching || !query.trim()) return;
    const sequence = ++searchSequence.current;
    setSearching(true); setError('');
    try { const result = await knowledgeApi.search(query.trim()); if (alive.current && sequence === searchSequence.current) setKnowledge(result); }
    catch (failure) { if (alive.current) setError(message(failure)); }
    finally { if (alive.current) setSearching(false); }
  }
  const previewIndex = video?.outputs.reduce((latest, output, index) => output.kind === 'preview' && output.revision === video.revision ? index : latest, -1) ?? -1;
  const approved = video?.approval?.revision === video?.revision && !!video?.approval;
  const jobError = video && ['failed', 'unknown'].includes(video.status) ? [...video.jobs].reverse().find(job => job.state === 'failed' || job.state === 'unknown')?.error : undefined;
  const creationThread=usage?.threads.find(t=>t.purpose==='creation')?.threadId||video?.jobs.findLast(j=>j.kind==='plan'||j.kind==='chat')?.threadId;
  const conversationCwd=video?workspace?.directories?.[video.id]:undefined;
  const selectedShot = video?.shots.find(shot => shot.id === previewShot) ?? video?.shots.find(shot => shot.imageAssetId) ?? video?.shots[0];
  const openShot = (id: string) => { setPreviewShot(id); setSidePanel('preview'); };
  const hasPictures = !!video && (!!video.drawingActions?.length || video.shots.every(shot => videoShotHasPicture(video.template, shot)));
  const planned = !!video?.shots.length;
  const needsReview = !!video?.jobs.some(job => job.state === 'unknown');
  const canPlan = !!video && !!workspace?.modelAvailable && (!!video.brief.trim() || !!video.sources.length);
  const outputs = video?.outputs.map((output, index) => <article className="video-output" key={`${output.createdAt}-${index}`}><div className="video-section-heading"><h3>{output.kind === 'preview' ? '短样' : '整片'}{output.revision !== video.revision ? '（修改前版本）' : ''}</h3><time>{new Date(output.createdAt).toLocaleString('zh-CN')}</time></div><video controls preload="metadata" src={videoApi.outputUrl(projectId, video.id, index, 'video')} poster={videoApi.outputUrl(projectId, video.id, index, 'cover')} /><div className="video-actions"><a download href={videoApi.outputUrl(projectId, video.id, index, 'video')}>下载视频</a><a download href={videoApi.outputUrl(projectId, video.id, index, 'cover')}>下载封面</a><a download href={videoApi.outputUrl(projectId, video.id, index, 'subtitles')}>下载字幕</a></div></article>);

  const currentOutputIndex = video?.outputs.findLastIndex(output => output.revision === video.revision) ?? -1;
  const currentOutput = currentOutputIndex >= 0 ? outputs?.[currentOutputIndex] : outputs?.at(-1);
  const preparing = previewIndex < 0 && !approved;
  const resultActions = video && <div className="video-actions">
    {working ? <><span role="status">{statusLabels[video.status]}</span><button disabled={busy} onClick={() => action('cancel')}>停止</button></> :
      needsReview ? <button disabled={busy || unsaved} onClick={() => action('recover')}>核对并恢复原任务</button> :
      unsaved ? <button disabled={busy || !video.title.trim()} onClick={save}>保存修改</button> : <>
        {preparing && !planned && <button className="video-primary" disabled={busy || !canPlan} onClick={() => action('plan')}>生成文稿与分镜</button>}
        {preparing && planned && !video.audioAssetId && <button className="video-primary" disabled={busy || video.shots.some(shot => !shot.narration.trim())} onClick={() => action('voice')}>生成配音与字幕</button>}
        {preparing && planned && !video.audioAssetId && <button disabled={busy} onClick={() => voicePicker.current?.click()}>导入已有旁白</button>}
        {preparing && planned && video.audioAssetId && !video.captions.length && <button className="video-primary" disabled={busy} onClick={() => subtitlePicker.current?.click()}>导入字幕</button>}
        {preparing && planned && !hasPictures && <button className={video.audioAssetId && video.captions.length ? 'video-primary' : undefined} disabled={busy || !workspace?.modelAvailable} onClick={() => action('images')}>生成全部画面</button>}
        {preparing && planned && hasPictures && !!video.audioAssetId && !!video.captions.length && <button className="video-primary" disabled={busy} onClick={() => action('preview')}>制作短样</button>}
        {previewIndex >= 0 && !approved && <button className="video-primary" disabled={busy} onClick={() => action('approve')}>确认短样</button>}
        {approved && video.status !== 'complete' && <button className="video-primary" disabled={busy} onClick={() => action('render')}>制作整片</button>}
        {planned && canPlan && <button disabled={busy} onClick={() => action('plan')}>按会话更新分镜</button>}
      </>}
  </div>;
  const conversationResults = video && (planned || !!video.audioAssetId || !!video.outputs.length || working || needsReview || !!video.brief) ?
    <VideoConversationResults projectId={projectId} video={video} media={currentOutput} actions={resultActions} onShot={openShot} /> : null;
  const attachmentPreview = pendingReferences.length > 0 && <ul className="video-reference-drafts" aria-label="待添加的参考素材">
    {pendingReferences.map((file, index) => <li key={`${file.name}-${index}`}><span>{file.name}{/\.(mp4|mov|webm|m4v)$/i.test(file.name) ? ' · 截取参考帧' : ''}</span><button type="button" disabled={disabled} aria-label={`移除 ${file.name}`} onClick={() => removeReference(referenceKey, file)}>×</button></li>)}
  </ul>;

  return <section className="video-workspace" aria-label="视频工作区">
    {active && sample && <WorkbenchModal label={`${sample.name} · 样片`} onClose={() => setSample(null)}>
      <video className="video-template-player" controls autoPlay playsInline preload="metadata" poster={`/workflow-previews/video-${sample.id}.jpg`} src={`/workflow-previews/video-${sample.id}.mp4`} aria-label={`${sample.name}样片`} />
    </WorkbenchModal>}
    {active && imageQuote && <WorkbenchModal label="确认本次画面制作" compact onClose={() => setImageQuote(null)}>
      <div className="video-notebook-form">
        <p>{imageQuote.quote.ratio} · {imageQuote.quote.shots.length} 个分镜 · {imageQuote.quote.referenceHashes.length} 张参考图</p>
        <p>本次生成 {imageQuote.quote.shots.filter(shot => shot.generate).length} 张新图。使用工作台内置 Codex，额度以当前 ChatGPT 账户为准。</p>
        {imageQuote.quote.fallbackReference && <p>公开参考图「{imageQuote.quote.fallbackReference.title}」</p>}
        {imageQuote.quote.shots.map(shot => <details key={shot.id}>
          <summary tabIndex={0}>第 {shot.number} 段 · {shot.generate ? '生成画面' : '校准现有画面'}</summary>
          <p>{shot.prompt}</p>
        </details>)}
        <footer><span/><button onClick={() => setImageQuote(null)}>暂不制作</button>
          <button className="video-primary" disabled={disabled || unsaved} onClick={confirmImages}>确认并制作</button>
        </footer>
      </div>
    </WorkbenchModal>}
    {active&&voiceQuote&&<WorkbenchModal label="确认本次配音" compact onClose={()=>setVoiceQuote(null)}>
      <div className="video-notebook-form">
      <p>{voiceQuote.quote.label} · {voiceQuote.quote.emotion==='calm'?'中性语气（待试听）':'自然语气'}</p>
      <p>{voiceQuote.quote.uncachedPhrases?`本次需生成 ${voiceQuote.quote.uncachedPhrases} 条语句，文字费用预计 ${voiceQuote.quote.textFeeRmb.toFixed(4)} 元。`:'本次全部复用已校验的音频，不调用云端。'}</p>
      {voiceQuote.quote.firstUseFeeRmb>0&&<p>首次正式使用此音色可能产生 {voiceQuote.quote.firstUseFeeRmb.toFixed(2)} 元音色费。已在其他入口启用的音色，以平台实际计费为准。</p>}
      {voiceQuote.quote.uncachedPhrases>0&&<p>按 <a href="https://platform.minimax.cn/docs/pricing/overview" target="_blank" rel="noreferrer">MiniMax 中国站公开价</a>估算，本次约 {voiceQuote.quote.maxRmb.toFixed(2)} 元。费率核对于 {voiceQuote.quote.priceChecked}，请核对账户当前资费，实际扣费以平台账单为准。</p>}
      <p>确认后开始生成。结果待核对时保留原任务。</p>
      {voiceQuote.quote.unavailableReason&&<p role="status">{voiceQuote.quote.unavailableReason}</p>}
      <footer><span/><button onClick={()=>setVoiceQuote(null)}>暂不生成</button><button className="video-primary" disabled={disabled||unsaved||!!voiceQuote.quote.unavailableReason} onClick={confirmVoice}>{voiceQuote.quote.maxRmb?'确认费用并生成':'复用已有配音'}</button></footer>
      </div>
    </WorkbenchModal>}
    <aside className="video-sidebar">
      <header><strong>视频制作</strong><button type="button" disabled={busy} onClick={() => void load()}>刷新</button></header>
      {conversationContext ? <>
        <button className="video-new-chat" disabled={busy || working} onClick={() => { newVideoIntent.current = true; setSelected(''); setComposerSession(value => value + 1); setSidePanel(null); setError(''); }}>＋ 新建视频</button>
        <section className="video-template-list" aria-label="选择视频模板">
          <h2>视频模板</h2>
          <div className="video-template-cards">
            {templateSamples.map(template => {
              const selected = template.id === (video?.template ?? newTemplate);
              return <article key={template.id} className="video-template-card" aria-current={selected ? 'true' : undefined}>
                <button type="button" className="video-template-preview" aria-label={`看${template.name}样片`} title="查看样片" onClick={() => setSample(template)}>
                  <span className="video-template-cover">
                    <img src={`/workflow-previews/video-${template.id}.jpg`} alt="" />
                    <svg className="video-template-play" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4.5v7l5.5-3.5z" /></svg>
                  </span>
                </button>
                <button type="button" className="video-template-copy video-template-select" aria-label={`使用${template.name}`} aria-pressed={selected} disabled={disabled} onClick={() => selectTemplate(template.id)}>
                  <div className="video-template-heading">
                    <strong>{template.name}</strong>
                    {selected && <span className="video-template-status">已选择</span>}
                  </div>
                  <small>{template.description}</small>
                </button>
              </article>;
            })}
          </div>
        </section>
        <div className="video-format"><h2>画幅</h2><span>{(video?.ratio ?? '16:9') === '16:9' ? '横屏 16:9' : '竖屏 9:16'}</span></div>
        <h2 className="video-list-heading">我的视频</h2>
      </> : <form className="video-new" onSubmit={event => { event.preventDefault(); if (newTitle.trim()) void mutate(() => videoApi.create(projectId, { title: newTitle.trim(), template: newTemplate, ...(newTemplate==='handdraw'?{handdrawPreset:'xili-notes-v1' as const}:{}) }), document => { setSelected(document.id); setNewTitle(''); }); }}>
        <input aria-label="新视频名称" placeholder="新视频名称" value={newTitle} onChange={event => setNewTitle(event.target.value)} />
        <button className="video-primary" disabled={busy || !newTitle.trim()}>新建视频</button>
      </form>}
      <nav aria-label="已有视频">{workspace?.videos.map(item => <button type="button" key={item.id} aria-current={selected === item.id ? 'page' : undefined} onClick={() => { newVideoIntent.current = false; setSelected(item.id); setSidePanel(null); setPreviewShot(''); setComposerSession(value => value + 1); setError(''); }}><strong>{item.title}</strong><small>{statusLabels[item.status]}</small></button>)}</nav>
    </aside>
    <main className="video-main">
      <header className="video-toolbar"><div className="video-toolbar-title"><strong>{video?.title || '新视频'}</strong><span>{video ? statusLabels[video.status] : '从聊天开始创作'}</span></div>{conversationContext && <div className="video-view-actions"><button disabled={!video} aria-pressed={sidePanel === 'settings'} onClick={() => setSidePanel(sidePanel === 'settings' ? null : 'settings')}>制作设置</button><button aria-pressed={sidePanel === 'preview'} onClick={() => setSidePanel(sidePanel === 'preview' ? null : 'preview')}>预览</button></div>}</header>{!conversationContext && video && <ol className="video-steps" aria-label="制作进度">{videoSteps.map((step, index) => { const done = videoStepDone[video.status] ?? 0; return <li key={step} className={index < done ? 'is-done' : index === done && running(video) ? 'is-live' : ''}><i /><span>{step}{index < done ? ' ✓' : ''}</span></li>; })}</ol>}
      <div className={`video-studio${conversationContext?' video-studio--conversation':''}`}>
      {conversationContext && <div className="video-chat-stage">
        {error && <div className="video-error" role="alert">{error}</div>}
        {(video?.error || jobError) && <div className="video-error" role="alert">{video?.error || jobError}</div>}
        <div className="video-conversation">
          <ConversationModule key={video && creationThread && conversationCwd ? video.id : `video-start:${composerSession}`}
            embedded active={active} bootstrap={conversationContext.bootstrap} workspaceDirectories={conversationContext.workspaceDirectories}
            selectedProjectId={projectId} skillConfigurationRevision={conversationContext.skillConfigurationRevision} onSelectProject={conversationContext.onSelectProject}
            openThreadRequest={video && creationThread && conversationCwd ? {requestId:`video:${video.id}:${creationThread}`,threadId:creationThread,cwd:conversationCwd} : undefined}
            onTurnCompleted={() => void load()} emptyTitle={video ? video.title : '把文稿和素材做成视频'}
            emptyMessage="贴入定稿，或说说想讲什么。可以拖入截图或录屏，录屏会截取参考画面。"
            composerPlaceholder={video ? '继续补充文稿、素材，或说说要改哪个时间点…' : '粘贴定稿，或描述视频主题和制作要求…'}
            controlledWorkflow={{
              threadId: creationThread && conversationCwd ? creationThread : '',
              disabled: disabled || unsaved || !workspace?.modelAvailable,
              start: creationThread && conversationCwd ? undefined : startFromChat,
              send: sendToVideo, formatEntries: videoConversationEntries, results: conversationResults,
              attachFiles: stageReferences, attachmentPreview,
              stop: async () => { if (video) await videoApi.action(projectId, video.id, video.revision, 'cancel'); }
            }} />
        </div>
      </div>}
      <div className={`video-scroll${conversationContext ? ' video-settings-panel' : ''}`} hidden={!!conversationContext && sidePanel !== 'settings'}>
        {conversationContext && <header className="video-panel-heading"><strong>制作设置</strong><button aria-label="关闭制作设置" onClick={() => setSidePanel(null)}>×</button></header>}
        {error && <div className="video-error" role="alert">{error}</div>}
        {!!workspace?.unreadableIds?.length && <p className="video-error" role="status">{workspace.unreadableIds.length} 个视频项目暂时无法读取，原清单已保留。</p>}
        {!workspace && !error && <p role="status">正在读取视频…</p>}
        {!video && workspace && <div className="video-empty"><h2>从一个主题开始</h2></div>}
        {video && <>
          {working && <div className="video-progress" role="status"><span>正在处理，可切换模块，稍后回来查看结果。</span><button disabled={busy} onClick={() => action('cancel')}>停止本次任务</button></div>}
          {video.jobs.some(job => job.state === 'unknown' || job.state === 'running') && <div className="video-actions"><button disabled={busy || unsaved} onClick={() => action('recover')}>核对并恢复原任务</button><small>重开或断连后先取回原结果，再继续制作。</small></div>}
          {(video.error || jobError) && <p className="video-error" role="alert">{video.error || jobError}</p>}
          <section className="video-card"><h2>主题与风格</h2><fieldset disabled={disabled}>
            <label>视频名称<input value={video.title} onChange={event => edit({ title: event.target.value })} /></label>
            <div className="video-row"><label>模板<WorkbenchSelect label="视频模板" value={video.template} disabled={disabled} options={templates.map(item => ({ value: item.id, label: item.name, description: item.description }))} onChange={value => selectTemplate(value as VideoDocument['template'])} /></label>
              <label>画幅<WorkbenchSelect label="视频画幅" disabled={disabled} value={video.ratio} options={video.template==='material'?[{value:'16:9',label:'横屏 16:9'}]:[{ value: '9:16', label: '竖屏 9:16' }, { value: '16:9', label: '横屏 16:9' }]} onChange={value => edit({ ratio: value as VideoDocument['ratio'] })} /></label>
              <label>预计时长（秒）<input type="number" min="5" max="600" value={video.targetSeconds} onChange={event => { const seconds = Number(event.target.value); if (Number.isFinite(seconds)) edit({ targetSeconds: seconds }); }} /></label></div>
            <label>给谁看<input value={video.audience} placeholder="例如：刚接触这个主题的读者" onChange={event => edit({ audience: event.target.value })} /></label>
            {video.template==='handdraw'&&<label>绘制方式<WorkbenchSelect label="手绘画笔" value={video.drawingTool??'hand'} options={[{value:'hand',label:'显示持笔手部'},{value:'none',label:'仅显示绘制过程'}]} onChange={value=>edit({drawingTool:value as 'hand'|'none'})} /></label>}
            <label>主题与要求<textarea value={video.brief} placeholder="希望讲清什么，观众看完能得到什么" onChange={event => edit({ brief: event.target.value })} /></label>
            <div className="video-actions"><button disabled={!unsaved || !video.title.trim()} onClick={save}>保存修改</button>{unsaved && <small>有修改尚未保存，请先保存再继续制作。</small>}</div>
          </fieldset></section>
          <section className="video-card"><h2>来源资料</h2>
            <details><summary>从内容雷达选题</summary><div className="video-actions"><button disabled={topicsLoading} onClick={()=>{setTopicsLoading(true);void videoApi.topics(projectId).then(value=>{if(alive.current)setTopics(value);}).catch(error=>{if(alive.current)setError(message(error));}).finally(()=>{if(alive.current)setTopicsLoading(false);});}}>{topicsLoading?'正在读取…':'读取已采集选题'}</button>{conversationContext?.onResearch&&<button onClick={conversationContext.onResearch}>前往内容雷达采集</button>}</div>{topics?.reason&&<p>{topics.reason}</p>}{topics&&!topics.items.length&&!topics.reason&&<p>内容雷达还没有采集结果，可先采集或手动加入资料。</p>}{topics?.items.map(item=><article className="video-knowledge" key={`${item.jobId}:${item.index}`}><strong>{item.title}</strong><p>{item.author??'作者未取得'} · {new Date(item.observedAt).toLocaleString('zh-CN')}</p><button disabled={disabled||unsaved||!item.hasText} onClick={()=>void mutate(()=>videoApi.topic(projectId,video.id,video.revision,item.jobId,item.index))}>{item.hasText?'采用这条来源':'尚未取得正文'}</button></article>)}</details>
            {video.sources.length > 0 && <ul className="video-sources">{video.sources.map(source => <li key={source.id}><strong>{source.title}</strong><small>{source.kind === 'knowledge' ? '知识库' : source.kind === 'link' ? '链接资料' : '文字资料'}</small></li>)}</ul>}
            <fieldset disabled={disabled || unsaved}>
              <label>资料标题<input value={sourceTitle} onChange={event => setSourceTitle(event.target.value)} /></label>
              <label>来源链接（可选）<input type="url" placeholder="https://" value={sourceUrl} onChange={event => setSourceUrl(event.target.value)} /></label>
              <label>资料正文<textarea value={sourceText} placeholder="粘贴原文或节选。链接仅作为来源，请同时提供可用正文。" onChange={event => setSourceText(event.target.value)} /></label>
              <button disabled={!sourceText.trim() || !sourceTitle.trim()} onClick={() => void mutate(() => videoApi.source(projectId, video.id, { revision: video.revision, title: sourceTitle, text: sourceText, ...(sourceUrl.trim() ? { url: sourceUrl.trim() } : {}) }), () => { setSourceTitle(''); setSourceText(''); setSourceUrl(''); })}>加入资料</button>
              <details><summary>从知识库选择</summary><div className="video-search"><input aria-label="搜索知识库" value={query} onChange={event => setQuery(event.target.value)} placeholder="输入关键词" /><button disabled={searching || !query.trim()} onClick={() => void search()}>{searching ? '搜索中…' : '搜索'}</button></div>
                {knowledge && <><p>{knowledge.results.length ? `找到 ${knowledge.results.length} 条资料${knowledge.truncated ? '，仅显示部分结果' : ''}` : '本次未找到匹配资料。'}</p><label>指定章节（可选，默认当前区）<input value={knowledgeSection} onChange={e=>setKnowledgeSection(e.target.value)} /></label><label>必要摘录（可选，优先引用此段）<textarea value={knowledgeExcerpt} onChange={e=>setKnowledgeExcerpt(e.target.value)} placeholder="从原文选取本条视频需要的段落" /></label>{knowledge.results.map(item => <article className="video-knowledge" key={item.path}><strong>{item.name}</strong><p>{item.snippet}</p><button onClick={() => void mutate(() => videoApi.source(projectId, video.id, { revision: video.revision, title: item.name, knowledgePath: item.path,...(knowledgeSection.trim()?{knowledgeSection:knowledgeSection.trim()}:{}),...(knowledgeExcerpt.trim()?{knowledgeExcerpt:knowledgeExcerpt.trim()}:{}) }))}>加入「{item.name}」</button></article>)}</>}
              </details>
            </fieldset>
            {!workspace?.modelAvailable && <p className="video-muted">当前未连接可用的制作模型，仍可编辑资料和分镜。请先在设置中连接 AI。</p>}
            <button className="video-primary" disabled={disabled || unsaved || !workspace?.modelAvailable || (!video.brief.trim() && !video.sources.length)} onClick={() => action('plan')}>{video.shots.length ? '按会话更新分镜' : '生成文稿与分镜'}</button>
          </section>
          <section className="video-card"><div className="video-section-heading"><h2>文稿与分镜</h2><div className="video-actions"><button disabled={disabled} onClick={() => edit({ shots: [...video.shots, { id: crypto.randomUUID(), narration: '', imagePrompt: '' }] })}>添加分镜</button><button disabled={disabled || unsaved || !video.shots.length || !workspace?.modelAvailable} onClick={() => action('images')}>生成全部画面</button></div></div>
            <p className="video-muted">逐段编辑旁白与画面描述，保存后可单独重做画面。</p>
            <div className="video-shots">{video.shots.map((shot, index) => <article className="video-shot" key={shot.id}>
              <div className="video-shot__image">{shot.imageAssetId ? <img src={videoApi.mediaUrl(projectId, video.id, shot.imageAssetId)} alt={`第 ${index + 1} 段画面`} /> : <span>第 {index + 1} 段画面</span>}</div>
              <fieldset disabled={disabled}><label>第 {index + 1} 段旁白<textarea value={shot.narration} onChange={event => editShot(shot.id, { narration: event.target.value })} /></label><label>画面描述<textarea value={shot.imagePrompt} onChange={event => editShot(shot.id, { imagePrompt: event.target.value })} /></label><label>时长（秒，可选）<input type="number" min="0.5" step="0.5" value={shot.seconds ?? ''} onChange={event => editShot(shot.id, { seconds: event.target.value ? Number(event.target.value) : undefined })} /></label>
                <div className="video-actions"><button disabled={unsaved || !workspace?.modelAvailable} onClick={() => action('images', shot.id)}>{shot.imageAssetId ? '重做这张画面' : '生成这张画面'}</button>
                  <label className="video-upload">导入画面<input aria-label={`导入第 ${index + 1} 段画面`} type="file" accept="image/png,image/jpeg,image/webp" disabled={disabled || unsaved} onChange={event => { importShotImage(event.target.files?.[0], shot.id); event.target.value = ''; }} /></label></div>
                {video.assets.some(asset => asset.kind === 'image') && <WorkbenchSelect label={`第 ${index + 1} 段选择已有画面`} displayLabel="选择已有画面" value={shot.imageAssetId ?? ''} disabled={disabled || unsaved} options={video.assets.filter(asset => asset.kind === 'image').map((asset, imageIndex) => ({ value: asset.id, label: `图片 ${imageIndex + 1}${video.referenceAssetIds.includes(asset.id) ? '（参考图）' : ''}` }))} onChange={assetId => void mutate(() => videoApi.update(projectId, video.id, { revision: video.revision, shots: video.shots.map(item => item.id === shot.id ? { ...item, imageAssetId: assetId } : item) }))} />}
              </fieldset>
              {video.template==='handdraw'&&<div className="video-muted"><strong>画面结构</strong><p>{shot.drawingParts?.map(part=>part.id).join(' · ')}</p></div>}
            </article>)}</div><button disabled={disabled || !unsaved} onClick={save}>保存分镜修改</button>
          </section>
          {video.template==='handdraw'&&<VideoNotebookEditor key={video.id} video={video} disabled={disabled} unsaved={unsaved} onChange={edit} onSave={save}/>}
          <section className="video-card"><h2>参考图、配音与字幕</h2><fieldset disabled={disabled || unsaved}>
            {video.template==='handdraw'&&<div className="video-row"><label className="video-upload">导入笔记截图<input type="file" accept="image/png,image/jpeg,image/webp" onChange={e=>{upload(e.target.files?.[0],'image');e.target.value='';}}/></label><label className="video-upload">导入波形音频<input type="file" accept="audio/*" onChange={e=>{upload(e.target.files?.[0],'audio',true);e.target.value='';}}/></label></div>}
            <p>本人音色 · Turbo</p>
            <label>配音语气<WorkbenchSelect label="配音语气" value={voiceEmotion} options={[{value:'auto',label:'自然（当前试听）'},{value:'calm',label:'中性（待试听）'}]} onChange={value=>setVoiceEmotion(value as VideoVoiceEmotion)}/></label>
            <button disabled={!video.shots.length||video.shots.some(s=>!s.narration.trim())} onClick={()=>action('voice')}>{video.audioAssetId?'重新生成本人配音与字幕':'生成本人配音与字幕'}</button><p className="video-muted">生成前确认本次费用，字幕与镜头按实际音频安排。也可直接导入已有旁白。</p>
            <div className="video-row"><label className="video-upload">添加参考图<input aria-label="添加参考图" type="file" accept="image/png,image/jpeg,image/webp" onChange={event => { upload(event.target.files?.[0], 'image', true); event.target.value = ''; }} /></label><label className="video-upload">导入配音<input ref={voicePicker} aria-label="导入配音" type="file" accept="audio/*" onChange={event => { upload(event.target.files?.[0], 'audio'); event.target.value = ''; }} /></label><label className="video-upload">导入 SRT 字幕<input ref={subtitlePicker} aria-label="导入 SRT 字幕" type="file" accept=".srt" onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void mutate(async () => videoApi.captions(projectId, video.id, video.revision, await file.text())); }} /></label></div>
            {video.referenceAssetIds.length > 0 && <div className="video-references">{video.referenceAssetIds.map(id => <img key={id} src={videoApi.mediaUrl(projectId, video.id, id)} alt="视频参考图" />)}</div>}
            {video.template==='characters'&&!video.referenceAssetIds.length&&<p className="video-muted">开始生图时自动读取已核对的公开角色参考；也可先导入自己的参考图。</p>}
            {video.audioAssetId && <audio controls src={videoApi.mediaUrl(projectId, video.id, video.audioAssetId)} />}
            {video.template === 'handdraw' && <div className="video-row">
              <label className="video-upload">{video.music ? '更换配乐' : '导入配乐'}<input aria-label="导入配乐" type="file" accept="audio/*" onChange={event => { upload(event.target.files?.[0], 'audio', false, true); event.target.value = ''; }} /></label>
              {video.music && <><audio controls aria-label="配乐试听" src={videoApi.mediaUrl(projectId, video.id, video.music.assetId)} /><button type="button" onClick={() => void mutate(() => videoApi.update(projectId, video.id, {revision: video.revision, music: null}))}>移除配乐</button></>}
            </div>}
            <p className="video-muted">{video.audioAssetId ? '配音已导入。' : '请导入配音文件。'}{video.captions.length ? `已导入 ${video.captions.length} 条字幕。` : '可导入 SRT 字幕；合成前请检查旁白与音频是否一致。'}</p>
          </fieldset></section>
          <section className="video-card"><h2>先看短样，再制作整片</h2>
            <div className="video-actions"><button disabled={disabled || unsaved || !video.shots.length || video.shots.some(shot => !shot.imageAssetId && !(video.template==='characters'&&shot.characterLayers?.length)) || !video.audioAssetId} onClick={() => action('preview')}>制作短样</button><button disabled={disabled || unsaved || previewIndex < 0 || approved} onClick={() => action('approve')}>{approved ? '已确认当前短样' : '确认短样'}</button><button className="video-primary" disabled={disabled || unsaved || !approved} onClick={() => action('render')}>制作整片</button></div>
            <p className="video-muted">修改文稿、画面或配音后，需要重新制作并确认短样。</p>
            {!conversationContext && outputs}
          </section>
          <details className="video-card"><summary>本视频的模型与用量</summary>{usageError&&<p role="alert">{usageError}</p>}{usage?.reason&&<p>{usage.reason}</p>}{usage?.threads.map(thread=><p key={thread.threadId}>{thread.purpose==='creation'?'主创':'生图'} · {thread.model} · {thread.requests} 次请求<br/>{thread.usage?`累计输入 ${thread.usage.total.inputTokens.toLocaleString()}，缓存输入 ${thread.usage.total.cachedInputTokens.toLocaleString()}，输出 ${thread.usage.total.outputTokens.toLocaleString()}`:thread.reason||'暂未取得真实用量'}</p>)}</details>
        </>}
      </div>
      {conversationContext && sidePanel === 'preview' && <aside className="video-preview-panel" aria-label="视频预览"><header className="video-panel-heading"><strong>画面与视频</strong><button aria-label="关闭视频预览" onClick={() => setSidePanel(null)}>×</button></header><div className="video-preview-scroll">{selectedShot && video ? <>{selectedShot.imageAssetId && <img className="video-preview-image" src={videoApi.mediaUrl(projectId, video.id, selectedShot.imageAssetId)} alt={selectedShot.title || '当前分镜画面'} />}<p className="video-preview-narration">{selectedShot.narration}</p></> : <div className="video-empty"><h2>画面将在这里呈现</h2></div>}{outputs}{video && <div className="video-preview-actions"><button disabled={disabled || unsaved || !video.shots.length || video.shots.some(s=>!s.narration.trim())} onClick={() => action('voice')}>生成配音与字幕</button><button disabled={disabled || unsaved || !video.shots.length || !hasPictures || !video.audioAssetId} onClick={() => action('preview')}>制作短样</button><button disabled={disabled || unsaved || previewIndex < 0 || approved} onClick={() => action('approve')}>{approved ? '已确认当前短样' : '确认短样'}</button><button disabled={disabled || unsaved || !approved} onClick={() => action('render')}>制作整片</button></div>}</div></aside>}
      </div>
    </main>
  </section>;
}
