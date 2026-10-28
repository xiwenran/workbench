import { KnowledgeRadarPanel } from '../KnowledgeRadarPanel.js';
import { KnowledgeRelationsPanel } from '../KnowledgeRelationsPanel.js';
import { KnowledgeAttachmentPanel } from '../KnowledgeAttachmentPanel.js';
import { useEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { knowledgeApi, type KnowledgeAnnotation, type KnowledgeStatus } from '../../lib/knowledge-api.js';
import { renderKnowledgeMarkdown, knowledgeHeadingTarget } from '../../lib/knowledge-renderer.js';
import { paintAnnotations } from '../../lib/knowledge-annotations.js';
import type { KnowledgeMessageReference } from '../../lib/knowledge-reference.js';
import { ConversationModule } from './ConversationModule.js';
import { WorkbenchModal } from '../WorkbenchModal.js';
import { WorkbenchSelect } from '../WorkbenchSelect.js';
import { EchoMaintenanceSourcePanel } from '../EchoMaintenanceSourcePanel.js';
import { registerKnowledgeConnectionGuard } from '../../lib/knowledge-connection-guard.js';
import { sortKnowledgeEntries, type KnowledgeSort } from '@core/knowledge-sort.js';

type Snapshot = Awaited<ReturnType<typeof knowledgeApi.readerDocument>>;
type Entry = Awaited<ReturnType<typeof knowledgeApi.list>>['entries'][number];
type ChatProps = Partial<Pick<ComponentProps<typeof ConversationModule>, 'bootstrap' | 'workspaceDirectories' | 'selectedProjectId' | 'skillConfigurationRevision' | 'onSelectProject' | 'onAddWorkspaceDirectory' | 'onReviewPipelineTopic' | 'onContinueKnowledgeSave'>>;
const message = (cause: unknown) => cause instanceof Error ? cause.message : '操作失败，请重试。';

function Directory({ entry, selected, onOpen, report, order, activationNonce }: { order: KnowledgeSort; activationNonce?: string; entry: Entry; selected: string; onOpen: (path: string) => void; report: (error: string) => void }) {
  const [open, setOpen] = useState(false), [items, setItems] = useState<Entry[] | null>(null), [busy, setBusy] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null), [loadedOrder, setLoadedOrder] = useState<KnowledgeSort | null>(null);
  const request = useRef(0), loading = useRef(false);
  async function load(cursor?: string) {
    const current = ++request.current; loading.current = true; setBusy(true);
    try {
      const result = await knowledgeApi.listPage(entry.path, order, cursor, activationNonce);
      if (current !== request.current) return;
      setItems(previous => cursor ? [...(previous ?? []), ...result.entries] : result.entries);
      setNextCursor(result.nextCursor); setLoadedOrder(order);
    } catch (cause) { if (current === request.current) report(message(cause)); }
    finally { if (current === request.current) { loading.current = false; setBusy(false); } }
  }
  useEffect(() => {
    setItems(null); setNextCursor(null); setLoadedOrder(null);
    if (open && entry.type === 'directory') void load();
    return () => { request.current++; loading.current = false; };
  }, [open, entry.path, order, activationNonce]);
  if (entry.type === 'file') return <button className={`knowledge-tree__file${selected === entry.path ? ' is-active' : ''}`} title={entry.path} onClick={() => onOpen(entry.path)}>{entry.name.replace(/\.md$/i, '')}</button>;
  return <div className="knowledge-tree__directory"><button aria-expanded={open} onClick={() => setOpen(!open)}><span aria-hidden="true">{busy ? '…' : open ? '⌄' : '›'}</span>{entry.name}</button>{open && <div className="knowledge-tree__children">{loadedOrder === order && items?.map(item => <Directory key={item.path} entry={item} selected={selected} onOpen={onOpen} report={report} order={order} activationNonce={activationNonce} />)}{loadedOrder === order && items?.length === 0 && <small>此目录没有可读文稿</small>}{nextCursor && loadedOrder === order && <button disabled={busy} onClick={() => { if (!loading.current) void load(nextCursor); }}>{busy ? '正在加载…' : '加载更多'}</button>}{!busy && items === null && <button onClick={() => void load()}>重新加载目录</button>}</div>}</div>;
}

function KnowledgePage({ projectId, path, fragment, onNavigate, onQuote, report, beforeNavigate, reviewRelations, onRelationsReview }: { projectId: string; path: string; fragment: { id: string; value: string } | null; onNavigate: (path: string, fragment?: string) => void; onQuote: (value: KnowledgeMessageReference) => void; report: (message: string) => void; beforeNavigate: { current: (() => Promise<void>) | null } ; reviewRelations?: boolean; onRelationsReview: (path: string) => void }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null), [loading, setLoading] = useState(true);
  const [attachmentsOpen, setAttachmentsOpen] = useState(false), [relationsOpen, setRelationsOpen] = useState(false);
  const [previousDraft, setPreviousDraft] = useState<string | null>(null);
  const [editing, setEditing] = useState(false), [draft, setDraft] = useState(''), [draftStatus, setDraftStatus] = useState('');
  const [selection, setSelection] = useState<Omit<KnowledgeAnnotation, 'id' | 'createdAt' | 'updatedAt'> | null>(null);
  const [selectionPoint, setSelectionPoint] = useState({ x: 0, y: 0 });
  const selectionToolbar = useRef<HTMLDivElement>(null);
  const [note, setNote] = useState<string | null>(null), [notesOpen, setNotesOpen] = useState(false), [missing, setMissing] = useState<string[]>([]);
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof knowledgeApi.compositePrepare>> | Awaited<ReturnType<typeof knowledgeApi.editPreview>> | null>(null), [busy, setBusy] = useState(false);
  const body = useRef<HTMLDivElement>(null), scroll = useRef<HTMLDivElement>(null), current = useRef<Snapshot | null>(null), alive = useRef(true);
  const queue = useRef<Promise<unknown>>(Promise.resolve()), pendingDraft = useRef<string | null>(null), draftTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const locationTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined), restored = useRef(false);
  const appliedFragment = useRef('');
  const rendered = useMemo(() => snapshot ? renderKnowledgeMarkdown(snapshot.document.content, snapshot.document.path, snapshot.scopeKey) : null, [snapshot?.document.content, snapshot?.scopeKey]);
  function update(value: Snapshot) { current.current = value; if (alive.current) setSnapshot(value); }
  function mutate(action: Parameters<typeof knowledgeApi.readerState>[0]['action'], value?: unknown) {
    const run = queue.current.then(async () => {
      const capture = current.current; if (!capture) throw new Error('页面尚未加载。');
      const state = await knowledgeApi.readerState({ path: capture.document.path, expectedRevision: capture.state.revision, expectedDocumentId: capture.state.documentId, expectedLibraryId: capture.state.libraryId, action, value });
      update({ ...capture, state }); return state;
    });
    queue.current = run.catch(() => undefined); return run;
  }
  async function saveDraft() {
    clearTimeout(draftTimer.current);
    const content = pendingDraft.current; if (content === null || !current.current) return;
    const captured = current.current;
    if (alive.current) setDraftStatus('正在保存草稿…');
    try {
      await mutate('draft', { content, baseSha256: captured.state.draft?.baseSha256 ?? captured.document.sha256 });
      if (pendingDraft.current === content) pendingDraft.current = null;
      if (alive.current) setDraftStatus('草稿已保存到工作台');
    } catch (cause) { if (alive.current) setDraftStatus('草稿保存失败，请保留当前编辑内容。'); throw cause; }
  }
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (pendingDraft.current !== null) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);
  useEffect(() => {
    alive.current = true; let cancelled = false;
    beforeNavigate.current = async () => { await saveDraft(); await queue.current; };
    void knowledgeApi.readerDocument(path).then(async value => { if (!cancelled) { update(value); setDraft(value.state.draft?.content ?? value.document.content); setEditing(!!value.state.draft); setLoading(false); if (reviewRelations && value.state.draft) setPreview(await (value.compositeAvailable ? knowledgeApi.compositePrepare : knowledgeApi.editPreview)({ path, expectedSourceSha256: value.document.sha256, expectedDocumentId: value.state.documentId, expectedLibraryId: value.state.libraryId })); if (value.compositeAvailable) { const pending = await knowledgeApi.compositePending({ path, expectedDocumentId: value.state.documentId, expectedLibraryId: value.state.libraryId }); if (!cancelled && pending && pending.status !== 'saved') setPreview(pending); } } }).catch(cause => { if (!cancelled) report(message(cause)); }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; alive.current = false; beforeNavigate.current = null; clearTimeout(draftTimer.current); clearTimeout(locationTimer.current); void saveDraft().catch(cause => report(message(cause))); };
  }, [path]);
  useEffect(() => {
    if (loading || !rendered || !body.current || editing) return;
    body.current.innerHTML = rendered.html || '<p class="knowledge-reader__empty-body">此知识页暂无正文。</p>';
    setMissing(paintAnnotations(body.current, snapshot?.state.annotations ?? [], snapshot!.document.sha256));
    if (!restored.current && scroll.current) { scroll.current.scrollTop = snapshot?.state.readingOffset ?? 0; restored.current = true; }
    if (fragment && fragment.id !== appliedFragment.current) {
      appliedFragment.current = fragment.id;
      const target = knowledgeHeadingTarget(fragment.value, rendered.headings);
      if (target) body.current.querySelector(`#${target}`)?.scrollIntoView({ block: 'start' });
      else report('链接中的标题缺失或不唯一，已打开知识页，请从本文目录选择。');
    }
  }, [loading, rendered, editing, snapshot?.state.annotations, fragment?.id]);
  async function navigate(target: string, anchor?: string) { try { await saveDraft(); await queue.current; onNavigate(target, anchor); } catch (cause) { report(message(cause)); } }
  async function linkClick(event: React.MouseEvent) {
    const target = (event.target as Element).closest<HTMLAnchorElement>('a'); if (!target) return;
    const file = target.dataset.knowledgePath, wiki = target.dataset.knowledgeWiki;
    if (file) { event.preventDefault(); await navigate(file, target.dataset.knowledgeFragment); }
    else if (wiki) {
      event.preventDefault();
      try {
        const [name, ...parts] = wiki.split('#'); const anchor = parts.join('#');
        if (!name) { await navigate(path, anchor); return; }
        const result = await knowledgeApi.search(name.split('/').at(-1)!.replace(/\.md$/i, ''));
        const local = path.split('/').slice(0,-1).concat(name).join('/');
        const exact = result.results.filter(value => [name,name+'.md',local,local+'.md'].includes(value.path));
        const matches = exact.length ? exact : result.results.filter(value => value.name.replace(/\.md$/i, '') === name);
        if (result.truncated || matches.length !== 1) throw new Error('链接未能唯一定位，请在左侧搜索并选择知识页。');
        await navigate(matches[0]!.path, anchor);
      } catch (cause) { report(message(cause)); }
    } else if (target.hash && target.getAttribute('href')?.startsWith('#')) { event.preventDefault(); await navigate(path, target.hash); }
  }
  useEffect(() => {
    if (!selection) return;
    const close = (event: MouseEvent) => { if (note === null && !selectionToolbar.current?.contains(event.target as Node)) setSelection(null); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setSelection(null); };
    const dismiss = () => setSelection(null);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', escape);
    scroll.current?.addEventListener('scroll', dismiss);
    window.addEventListener('resize', dismiss);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', escape); scroll.current?.removeEventListener('scroll', dismiss); window.removeEventListener('resize', dismiss); };
  }, [selection, note]);
  useEffect(() => {
    const toolbar = selectionToolbar.current;
    if (!selection || !toolbar) return;
    const rect = toolbar.getBoundingClientRect();
    toolbar.style.left = `${Math.max(8, Math.min(selectionPoint.x, window.innerWidth - rect.width - 8))}px`;
    toolbar.style.top = `${Math.max(8, selectionPoint.y + rect.height + 12 > window.innerHeight ? selectionPoint.y - rect.height - 12 : selectionPoint.y + 12)}px`;
  }, [selection, selectionPoint]);
  function selectText(event: React.MouseEvent | React.KeyboardEvent) {
    const native = window.getSelection(), element = body.current, document = current.current?.document;
    if (!native?.rangeCount || !element || !document || native.isCollapsed) { setSelection(null); return; }
    const range = native.getRangeAt(0);
    if (!element.contains(range.startContainer) || !element.contains(range.endContainer)) { setSelection(null); return; }
    const before = range.cloneRange(); before.selectNodeContents(element); before.setEnd(range.startContainer, range.startOffset);
    const start = before.toString().length, text = range.toString(), all = element.textContent ?? '';
    if (!text.trim() || text.length > 20000) { setSelection(null); return; }
    const rect = range.getBoundingClientRect();
    setSelectionPoint('clientX' in event && event.detail !== 0 ? { x: event.clientX, y: event.clientY } : { x: rect.right, y: rect.bottom });
    setSelection({ text, start, end: start + text.length, prefix: all.slice(Math.max(0, start - 48), start), suffix: all.slice(start + text.length, start + text.length + 48), color: 'yellow', note: '', sourceSha256: document.sha256 });
  }
  async function annotate(value = '') {
    if (!selection) return;
    try { await mutate('annotation', { ...selection, note: value }); setSelection(null); setNote(null); window.getSelection()?.removeAllRanges(); }
    catch (cause) { report(message(cause)); }
  }
  async function prepareSave() {
    setBusy(true);
    try { await saveDraft(); await queue.current; const value = await knowledgeApi.readerDocument(path); update(value); setPreview(await (value.compositeAvailable ? knowledgeApi.compositePrepare : knowledgeApi.editPreview)({ path, expectedSourceSha256: value.document.sha256, expectedDocumentId: value.state.documentId, expectedLibraryId: value.state.libraryId })); }
    catch (cause) { report(message(cause)); } finally { setBusy(false); }
  }
  async function restartAfterConflict() {
    if (!preview || !('steps' in preview)) return;
    setBusy(true);
    try {
      const abandoned = await knowledgeApi.compositeAbandon({ previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true });
      const originalDraft = abandoned.current.state.draft?.content ?? '';
      update({ ...abandoned.current, editingAvailable: current.current?.editingAvailable ?? false, compositeAvailable: current.current?.compositeAvailable });
      if (abandoned.draftNeedsRebase) {
        setPreviousDraft(originalDraft);
        const content = abandoned.current.document.content;
        await mutate('draft', { content, baseSha256: abandoned.current.document.sha256 });
        setDraft(content); pendingDraft.current = null;
        setDraftStatus('已保留旧草稿和保存记录，当前原文已成为新草稿基准。可对照旧草稿重新编辑。');
      } else { setDraft(abandoned.current.state.draft ? originalDraft : abandoned.current.document.content); setDraftStatus('旧恢复计划已终止，当前草稿保留，可重新预览。'); }
      setPreview(null); setEditing(true);
    } catch (cause) { report(message(cause)); } finally { setBusy(false); }
  }
  async function confirmSave() {
    if (!preview) return; setBusy(true);
    try {
      const result = await ('steps' in preview ? knowledgeApi.compositeConfirm : knowledgeApi.editConfirm)({ previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true });
      if (result.status !== 'saved') { setPreview(result); report(result.status === 'source_changed' ? '原文或草稿已变化，请保留草稿并重新预览剩余修改。' : '部分区域尚未保存，已保存步骤会保留。请核对每步结果后继续。'); return; }
      const value = await knowledgeApi.readerDocument(path); update(value); setDraft(value.document.content); setPreview(null); setEditing(false); setDraftStatus('');
      if (result.warning) report(result.warning);
    } catch (cause) { report(message(cause)); } finally { setBusy(false); }
  }
  if (loading) return <div className="knowledge-reader__empty">正在读取知识页…</div>;
  if (!snapshot) return <div className="knowledge-reader__empty">知识页未能读取，请重新选择或检查连接范围。</div>;
  return <section className="knowledge-page">
    <header className="knowledge-page__toolbar"><div title={path}><strong>{snapshot.document.name.replace(/\.md$/i, '')}</strong><small>{path}</small></div><button className="ghost-button" disabled={!snapshot.editingAvailable || busy || editing || !!snapshot.state.draft} onClick={() => setRelationsOpen(true)}>关系与索引</button><button className="ghost-button" disabled={!snapshot.editingAvailable || busy || editing || !!snapshot.state.draft} onClick={() => setAttachmentsOpen(true)}>关联项目附件</button><button className="ghost-button" onClick={() => setNotesOpen(!notesOpen)}>批注 {snapshot.state.annotations.length}</button><button className="ghost-button" onClick={() => void mutate('archive', !snapshot.state.archived).catch(cause => report(message(cause)))}>{snapshot.state.archived ? '取消归档' : '归档'}</button><button className="ghost-button" disabled={!snapshot.editingAvailable || busy} title={!snapshot.editingAvailable ? '编辑所需运行资源未就绪' : undefined} onClick={() => setEditing(!editing)}>{editing ? '阅读' : '编辑'}</button></header>
    {relationsOpen && <WorkbenchModal label="关系与索引" onClose={() => setRelationsOpen(false)}><KnowledgeRelationsPanel path={path} sha256={snapshot.document.sha256} onReview={target => { setRelationsOpen(false); onRelationsReview(target); }} /></WorkbenchModal>}
    {attachmentsOpen && <WorkbenchModal label="关联项目附件" onClose={() => setAttachmentsOpen(false)}><KnowledgeAttachmentPanel projectId={projectId} page={{path,sha256:snapshot.document.sha256,documentId:snapshot.state.documentId,libraryId:snapshot.state.libraryId}} onSaved={() => { void knowledgeApi.readerDocument(path).then(value => { update(value); setDraft(value.document.content); }).catch(cause => report(message(cause))); }} /></WorkbenchModal>}
    {selection && !editing && <div ref={selectionToolbar} className="knowledge-selection" style={{ left: selectionPoint.x, top: selectionPoint.y + 12 }} role="toolbar" aria-label="选中文字操作" onMouseDown={event => event.preventDefault()}><span>已选 {selection.text.length} 字</span><button onClick={() => void annotate()}>荧光笔</button><button onClick={() => setNote('')}>批注</button><button onClick={() => { onQuote({ id: crypto.randomUUID(), title: snapshot.document.name.replace(/\.md$/i, ''), path, text: selection.text, libraryRoot: snapshot.libraryRoot, libraryId: snapshot.connectionId, authorizationRevision: snapshot.authorizationRevision, sourceSha256: snapshot.document.sha256 }); setSelection(null); }}>问 AI</button><button aria-label="关闭选文操作" onClick={() => setSelection(null)}>×</button></div>}
    <div className="knowledge-page__columns"><div className="knowledge-page__scroll" ref={scroll} onScroll={() => { const offset = Math.round(scroll.current?.scrollTop ?? 0); clearTimeout(locationTimer.current); locationTimer.current = setTimeout(() => void mutate('location', offset).catch(cause => report(message(cause))), 800); }}>
      {editing ? <div className="knowledge-editor">{previousDraft !== null && <details><summary>查看已保留的旧草稿</summary><textarea aria-label="保留的旧草稿" readOnly value={previousDraft} /></details>}<p>草稿自动保存在工作台。确认保存后才会修改原知识页；当前信息区与普通正文按预览分步保存，同步生成区需按来源更新。</p><textarea aria-label="知识页正文" value={draft} onChange={event => { const text = event.target.value; setDraft(text); pendingDraft.current = text; setDraftStatus('草稿尚未保存'); clearTimeout(draftTimer.current); draftTimer.current = setTimeout(() => void saveDraft().catch(cause => report(message(cause))), 600); }} /><footer><span role="status">{draftStatus || (snapshot.state.draft ? '已恢复工作台草稿' : '正在编辑工作台草稿')}</span><button className="primary-button" disabled={busy || draft === snapshot.document.content} onClick={() => void prepareSave()}>预览并保存原文</button></footer></div> : <article className="knowledge-reader__article" ref={body} onClick={event => void linkClick(event)} onMouseUp={selectText} onKeyUp={selectText} />}
    </div>{notesOpen && <aside className="knowledge-notes" aria-label="页面批注"><h3>荧光笔与批注</h3>{snapshot.state.annotations.length === 0 && <p>选中文字，即可标注或添加批注。</p>}{snapshot.state.annotations.map(item => <div className="knowledge-notes__item" key={item.id}><button onClick={() => { setEditing(false); requestAnimationFrame(() => body.current?.querySelector(`[data-annotation="${CSS.escape(item.id)}"]`)?.scrollIntoView({ block: 'center' })); }}><blockquote>{item.text}</blockquote></button>{item.note && <p>{item.note}</p>}{missing.includes(item.id) && <small>原文已变，需重新选文标注。</small>}<button onClick={() => void mutate('remove-annotation', item.id).catch(cause => report(message(cause)))}>移除标注</button></div>)}</aside>}</div>
    {rendered && !editing && rendered.headings.length > 0 && <details className="knowledge-page__outline" open><summary>本文目录</summary>{rendered.headings.map(heading => <button key={heading.id} style={{ paddingLeft: 12 + (heading.level - 1) * 10 }} onClick={() => body.current?.querySelector(`#${heading.id}`)?.scrollIntoView({ block: 'start' })}>{heading.text}</button>)}</details>}
    {note !== null && <WorkbenchModal label="添加批注" onClose={() => setNote(null)} compact><blockquote>{selection?.text}</blockquote><textarea aria-label="批注内容" value={note} onChange={event => setNote(event.target.value)} /><button className="primary-button" onClick={() => void annotate(note)}>保存批注</button></WorkbenchModal>}
    {preview && <WorkbenchModal label="确认修改知识页" onClose={() => { if (!busy) setPreview(null); }}><p>保存到：{preview.path}。原文备份会保留在工作台；此操作不会推送知识库。</p>{'steps' in preview && 'status' in preview && ['partial', 'source_changed'].includes(preview.status) && <div><p>如需手动处理冲突，可保留旧草稿与全部保存记录，终止未完成的恢复计划，再以当前原文重新编辑。此操作不会修改知识页。</p><button className="ghost-button" disabled={busy} onClick={() => void restartAfterConflict()}>保留记录，以当前原文重新编辑</button></div>}{'steps' in preview && <ol aria-label="分步保存结果">{preview.steps.map((step, index) => <li key={index}>{step.type === 'current' ? '当前信息区' : '普通正文'}：{'status' in step ? step.status === 'saved' ? '已保存' : step.status === 'failed' ? '待核对' : '尚未执行' : '待确认'}{'error' in step && step.error ? `，${step.error}` : ''}</li>)}</ol>}<div className="knowledge-save-preview"><section><h3>原文</h3><pre>{preview.originalContent}</pre></section><section><h3>修改后</h3><pre>{preview.content}</pre></section></div><button className="primary-button" disabled={busy || 'status' in preview && preview.status === 'source_changed'} onClick={() => void confirmSave()}>{busy ? '正在保存…' : 'status' in preview && preview.status === 'partial' ? '核对并继续未保存部分' : '确认修改原知识页'}</button></WorkbenchModal>}
  </section>;
}

export function KnowledgeContentModule({ onRadarPreparation, onSettings, onCapture, onMaintenance, onSourceHandoff, pipelineDraft, onPipelineDraftConsumed, active = true, bootstrap = null, selectedProjectId = '', ...chat }: ChatProps & { pipelineDraft?: Extract<import('@core/echo-pipeline-review.js').PipelineReviewHandoff, { kind: 'topic' }> | null; onPipelineDraftConsumed?: (requestId: string) => void; onRadarPreparation?: (value: import('../../lib/conversation-api.js').KnowledgePreparationHandoff) => void; onSettings: () => void; onCapture?: () => void; onMaintenance?: (workflow: 'publication' | 'profile') => void; onSourceHandoff?: (input: {root: string; prompt: string; planId: string}) => Promise<void>; active?: boolean }) {
  const [radarOpen, setRadarOpen] = useState(false);
  const [relationsReviewPath, setRelationsReviewPath] = useState('');
  const [registry, setRegistry] = useState<Awaited<ReturnType<typeof knowledgeApi.libraries>> | null>(null), [sourceOpen, setSourceOpen] = useState(false);
  const [status, setStatus] = useState<KnowledgeStatus | null>(null), [path, setPath] = useState(''), [error, setError] = useState('');
  const [query, setQuery] = useState(''), [results, setResults] = useState<Awaited<ReturnType<typeof knowledgeApi.search>> | null>(null), [searching, setSearching] = useState(false);
  const [reference, setReference] = useState<KnowledgeMessageReference | null>(null), [chatOpen, setChatOpen] = useState(true), [treeVersion, setTreeVersion] = useState(0);
  const scope = useRef('');
  const [fragment, setFragment] = useState<{ id: string; value: string } | null>(null);
  const beforeNavigate = useRef<(() => Promise<void>) | null>(null);
  const navigation = useRef(0);
  const [order, setOrder] = useState<KnowledgeSort>('name');
  const sortRevision = useRef(0), sortSaves = useRef<Promise<unknown>>(Promise.resolve());
  const [sortError, setSortError] = useState('');
  useEffect(() => {
    let cancelled = false;
    const revision = sortRevision.current;
    void knowledgeApi.sortPreference().then(saved => {
      if (!cancelled && revision === sortRevision.current) setOrder(saved.order);
    }).catch(() => { if (!cancelled && revision === sortRevision.current) setSortError('无法读取知识库排序设置，本次按名称显示。'); });
    return () => { cancelled = true; };
  }, []);
  function changeOrder(value: string) {
    if (value !== 'name' && value !== 'modified') return;
    const revision = ++sortRevision.current;
    setOrder(value); setSortError('');
    const save = sortSaves.current.then(() => knowledgeApi.saveSortPreference(value));
    sortSaves.current = save.catch(() => undefined);
    void save.catch(() => { if (revision === sortRevision.current) setSortError('排序已用于本次显示，但未能记住设置。'); });
  }
  useEffect(() => registerKnowledgeConnectionGuard(async () => { await beforeNavigate.current?.(); }), []);
  async function openPage(next: string, anchor?: string) { const request = ++navigation.current; try { await beforeNavigate.current?.(); if (request !== navigation.current) return; setPath(next); setFragment(anchor ? { id: crypto.randomUUID(), value: anchor } : null); } catch (cause) { if (request === navigation.current) setError(message(cause)); } }
  function acceptRegistry(value: Awaited<ReturnType<typeof knowledgeApi.libraries>>) {
    setRegistry(value);
    setReference(current => current && !value.libraries.some(library => library.id === current.libraryId && library.authorizationRevision === current.authorizationRevision && library.enabled && library.health.ok) ? null : current);
  }
  async function switchLibrary(id: string) { try { await knowledgeApi.activateLibrary(id); beforeNavigate.current = null; await refresh(); } catch (cause) { setError(message(cause)); } }
  async function refresh() {
    try { await beforeNavigate.current?.(); const value = await knowledgeApi.status(); const next = JSON.stringify(value.connection); if (scope.current !== next) { navigation.current++; scope.current = next; setPath(''); setFragment(null); }  setStatus(value); acceptRegistry(await knowledgeApi.libraries()); setTreeVersion(n => n + 1); setError(''); }
    catch (cause) { setError(message(cause)); }
  }
  useEffect(() => {
    if (!active) return; let cancelled = false;
    void knowledgeApi.libraries().then(value => { if (!cancelled) acceptRegistry(value); }).catch(cause => { if (!cancelled) setError(message(cause)); });
    void knowledgeApi.status().then(value => { if (cancelled) return; const next = JSON.stringify(value.connection); if (scope.current !== next) { navigation.current++; scope.current = next; setPath(''); setFragment(null); setResults(null); setTreeVersion(n => n + 1); }  setStatus(value); }).catch(cause => { if (!cancelled) setError(message(cause)); });
    return () => { cancelled = true; };
  }, [active]);
  useEffect(() => {
    if (!query.trim()) { setResults(null); setSearching(false); return; }
    let cancelled = false; setSearching(true);
    const timer = setTimeout(() => void knowledgeApi.search(query.trim()).then(value => { if (!cancelled) setResults(value); }).catch(cause => { if (!cancelled) setError(message(cause)); }).finally(() => { if (!cancelled) setSearching(false); }), 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [query, treeVersion]);
  useEffect(() => {
    if (!active || !pipelineDraft || !status?.connection?.enabled || !status.health.ok) return;
    let cancelled = false;
    const connection = status.connection;
    if (pipelineDraft.libraryId !== connection.id || pipelineDraft.authorizationRevision !== connection.authorizationRevision || pipelineDraft.activationNonce !== connection.activationNonce) { setError('选题草稿的知识库授权已变化，请回到会话重新预览。'); return; }
    void openPage(pipelineDraft.path).then(() => { if (!cancelled) onPipelineDraftConsumed?.(pipelineDraft.requestId); }).catch(cause => { if (!cancelled) setError(message(cause)); });
    return () => { cancelled = true; };
  }, [active, pipelineDraft?.requestId, status?.connection?.activationNonce]);
  async function validateReference(value: KnowledgeMessageReference) {
    if (!value.libraryId || !value.authorizationRevision) throw new Error('引用缺少原库授权身份，请重新选择文字。');
    const doc = await knowledgeApi.referenceDocument({ libraryId: value.libraryId, authorizationRevision: value.authorizationRevision, path: value.path });
    if (doc.sha256 !== value.sourceSha256) throw new Error('引用来源正文已变化，请重新选择文字。');
  }

  return <div className="knowledge-reader">{radarOpen && <WorkbenchModal label="发现知识资料" onClose={() => setRadarOpen(false)}><KnowledgeRadarPanel key={status?.connection?.activationNonce ?? 'disconnected'} projectId={selectedProjectId} cwd={bootstrap?.projects.find(project => project.id === selectedProjectId)?.path ?? ''} selectedPath={path} onPreparation={onRadarPreparation ? value => { setRadarOpen(false); onRadarPreparation(value); } : undefined} /></WorkbenchModal>}{sourceOpen && onSourceHandoff && <WorkbenchModal label="维护同步来源" onClose={() => setSourceOpen(false)}><EchoMaintenanceSourcePanel api={knowledgeApi.maintenanceSource} onProjectHandoff={async input => { await onSourceHandoff(input); setSourceOpen(false); }} /></WorkbenchModal>}<nav className="knowledge-reader__nav knowledge-content-nav" aria-label="知识管理">
    <div className="knowledge-reader__nav-heading"><h2 className="workbench-section-heading">知识库</h2><WorkbenchSelect label="知识库排序" value={order} options={[{ value: 'name', label: '名称顺序' }, { value: 'modified', label: '最近修改' }]} onChange={changeOrder} /><button className="ghost-button" onClick={() => void refresh()}>刷新</button></div>
    {registry && registry.libraries.length > 0 && <WorkbenchSelect label="当前知识库" value={registry.activeId ?? ''} options={registry.libraries.map(value => ({ value: value.id!, label: value.root.split('/').pop() || value.root }))} onChange={id => void switchLibrary(id)} />}
    {onSourceHandoff && <button className="ghost-button" onClick={() => setSourceOpen(true)}>同步来源</button>}
    <input type="search" placeholder="搜索知识库" aria-label="搜索知识库" value={query} onChange={event => setQuery(event.target.value)} />
    <div className="knowledge-tree" key={treeVersion}>{query.trim() ? <>{searching && <p>正在搜索…</p>}{results?.results.map(item => <button className={`knowledge-tree__file${path === item.path ? ' is-active' : ''}`} key={item.path} title={item.path} onClick={() => void openPage(item.path)}>{item.name.replace(/\.md$/i, '')}<small>{item.path}</small></button>)}{results?.results.length === 0 && <p>没有找到匹配的知识页。</p>}{results?.truncated && <small>结果较多，请缩小关键词。</small>}</> : status?.connection?.enabled && status.health.ok ? sortKnowledgeEntries(status.connection.allowedDirectories.map(directory => ({ path: directory, name: directory === '.' ? status.connection!.root.split(/[\\/]/).at(-1)! : directory, type: 'directory' as const })), order).map(entry => <Directory key={`${JSON.stringify(status.connection)}:${entry.path}`} activationNonce={status.connection!.activationNonce} order={order} entry={entry} selected={path} onOpen={next => void openPage(next)} report={setError} />) : <p>{status ? '连接知识库后可查看目录。' : '正在检查连接…'}</p>}</div>
    <footer><button className="studio-settings-nav__item" onClick={onSettings}>知识库设置</button>{onCapture && <button className="studio-settings-nav__item" onClick={onCapture}>记录信息</button>}{onMaintenance && <details><summary>知识维护</summary><button className="studio-settings-nav__item" onClick={() => setRadarOpen(true)}>发现知识资料</button><button className="studio-settings-nav__item" onClick={() => onMaintenance('publication')}>归档已发布文章</button><button className="studio-settings-nav__item" onClick={() => onMaintenance('profile')}>维护项目总览</button></details>}</footer>
    </nav>
    <main className="knowledge-reader__main">
      {sortError && <div className="knowledge-reader__error" role="alert"><span>{sortError}</span><button onClick={() => setSortError('')} aria-label="关闭排序提示">×</button></div>}
      {error && <div className="knowledge-reader__error" role="alert"><span>{error}</span><button onClick={() => setError('')} aria-label="关闭提示">×</button></div>}
      <div className="knowledge-reader__reading">{path && status?.connection?.enabled && status.health.ok ? <KnowledgePage reviewRelations={relationsReviewPath === path} onRelationsReview={target => { setRelationsReviewPath(target); void openPage(target).then(() => setTreeVersion(n => n + 1)); }} projectId={selectedProjectId} key={`${treeVersion}:${path}`} path={path} fragment={fragment} onNavigate={(next, anchor) => void openPage(next, anchor)} beforeNavigate={beforeNavigate} onQuote={value => { setReference(value); setChatOpen(true); }} report={setError} /> : <div className="knowledge-reader__empty"><h3>知识库阅读</h3><p>{status?.health.error || '在左侧展开真实目录，选择一篇知识页开始阅读。'}</p></div>}</div>
      <div className="knowledge-reader__chat-float">
      <button className="knowledge-reader__chat-toggle" aria-expanded={chatOpen} onClick={() => setChatOpen(!chatOpen)}>AI 对话 {reference ? '· 已引用选文' : ''}<span>{chatOpen ? '收起' : '展开'}</span></button>
      <div className="knowledge-reader__chat" style={{ display: chatOpen ? undefined : 'none' }}>{bootstrap && <ConversationModule {...chat} bootstrap={bootstrap} selectedProjectId={selectedProjectId} embedded draftScope="knowledge" active={active && chatOpen} composerPlaceholder="针对选文提问，或让 AI 帮助总结…" messageReference={reference} onValidateReference={validateReference} onClearMessageReference={() => setReference(null)} onReferenceSent={id => setReference(value => value?.id === id ? null : value)} />}</div>
      </div>
    </main>
  </div>;
}
