import { useEffect, useRef, useState, type FormEvent } from 'react';
import { publishingWorkspaceApi as api, type PublishingWorkspaceView } from '../lib/publishing-workspace-api.js';
import { WorkbenchSelect } from './WorkbenchSelect.js';
import { WorkbenchModal } from './WorkbenchModal.js';
import { getWorkbenchApi } from '../lib/workbench-api.js';
import type { LocalDraft } from '@core/zhifa-preparation.js';
import type { PublishingSnapshotCleanupPlan } from '@core/publishing-snapshot-cleanup.js';
import { PublishingConversation, type PublishingConversationProps } from './PublishingConversation.js';
import { assistanceApi } from '../lib/publishing-assistance-api.js';

const statusLabels = { draft: '待准备', preparing: '正在上传', prepared: '待确认', queued: '等待排期', submitting: '正在提交', unknown: '结果未明', published: '已发布', failed: '失败', cancelled: '已取消' };
const reviewLabels = { rightsConfirmed: '已确认图片与文字使用授权', factsConfirmed: '已核对内容事实', platformRulesConfirmed: '已核对平台规则', aiGenerated: '包含 AI 生成内容', commercial: '包含商业推广' };
const emptyReview = () => ({ rightsConfirmed: false, factsConfirmed: false, platformRulesConfirmed: false, aiGenerated: '' as '' | 'yes' | 'no', commercial: '' as '' | 'yes' | 'no' });
const imageKey = (id: string, digest: string, image: string, index: number) => JSON.stringify([id, digest, image, index]);
const timeLabel = (value: string) => new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
type Publication = PublishingWorkspaceView['tasks'][number];
const publicDetailVerified = (item: Publication) => Boolean(item.record?.creatorVerification?.postId && item.record.publicVerification?.status === 'verified' && item.record.publicVerification.postId === item.record.creatorVerification.postId);
const creatorPublicationConfirmed = (item: Publication) => item.record?.creatorVerification?.status === 'published' && Boolean(item.record.creatorVerification.postId) && (publicDetailVerified(item) || (item.record.submissionReceipt?.source === 'observed-create-response' && item.record.submissionReceipt.postId === item.record.creatorVerification.postId));
const publicationLabel = (item: Publication) => item.record?.manualPublication ? item.record.evidence?.status === 'published' && item.record.evidence.source === 'manual-user-confirmation' ? '人工发布已确认' : item.record.evidence?.status === 'pending' ? '人工提交，待公开核验' : '人工登记结果待核对' : item.record?.creatorVerification?.status === 'published' && item.record.evidence?.status !== 'published' ? creatorPublicationConfirmed(item) ? publicDetailVerified(item) ? '后台已发布，公开详情已核验' : '后台已发布，公开详情待核验' : '找到后台候选，待核对本次内容' : statusLabels[item.status];
type Confirmation = { title: string; text: string; path: string; body: object; cleanup?: PublishingSnapshotCleanupPlan };

type WorkspaceProps = { projectId: string | null; onOpenSettings: () => void; conversation?: PublishingConversationProps };
type Proposal = { id: string; kind: 'task' | 'account' | 'settings'; value: Record<string, unknown>; digest: string; createdAt: string; applied?: boolean; dismissed?: boolean };

export function PublishingWorkspacePanel({ projectId, onOpenSettings, conversation }: WorkspaceProps) {
  // 每个项目独立挂载；旧项目的表单、弹窗与异步回包不会进入新项目。
  if (!projectId) return <div className="publishing-workspace"><p>请先到项目管理新建或登记项目文件夹。</p></div>;
  return <ProjectWorkspace key={projectId} projectId={projectId} onOpenSettings={onOpenSettings} conversation={conversation} />;
}

export function PublishingAccountSettings({ projectId, onOpenSettings, conversation }: WorkspaceProps) {
  if (!projectId) return <p>请先到项目管理新建或登记项目文件夹。</p>;
  return <ProjectWorkspace key={projectId} projectId={projectId} onOpenSettings={onOpenSettings} conversation={conversation} accountSettings />;
}

function ProjectWorkspace({ projectId, onOpenSettings, conversation, accountSettings = false }: WorkspaceProps & { projectId: string; accountSettings?: boolean }) {
  const [view, setView] = useState<PublishingWorkspaceView | null>(null);
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [section, setSection] = useState(accountSettings ? 'accounts' : 'create');
  const [advanced, setAdvanced] = useState(false), [proposals, setProposals] = useState<Proposal[]>([]), [proposalError, setProposalError] = useState('');
  const proposalRequest = useRef(0);
  const [selected, setSelected] = useState(''), [filterStatus, setFilterStatus] = useState(''), [filterAccount, setFilterAccount] = useState('');
  const [binding, setBinding] = useState({ name: '', channel: 'bitbrowser', accountId: '', connectionId: '' });
  const [registering, setRegistering] = useState(false);
  const [connection, setConnection] = useState({ address: 'http://127.0.0.1:54345', apiKey: '' });
  const connectionEdited = useRef(false);
  const [draft, setDraft] = useState({ bindingId: '', title: '', content: '', images: '', scheduledAt: '' });
  const [review, setReview] = useState(emptyReview);
  const [localDrafts, setLocalDrafts] = useState<LocalDraft[]>([]), [localDraftId, setLocalDraftId] = useState('');
  const [draftLoading, setDraftLoading] = useState(false);
  const draftRequest = useRef(0);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [cleanupPlan, setCleanupPlan] = useState<{ identity: string; plan: PublishingSnapshotCleanupPlan } | null>(null);
  const cleanupIdentityRef = useRef('');
  const [imageStates, setImageStates] = useState<Record<string, 'loaded' | 'error'>>({});
  const active = useRef(true), pending = useRef(false), generation = useRef(0);
  async function refreshProposals() {
    const current = ++proposalRequest.current;
    try { const next = await assistanceApi.read(projectId); if (active.current && current === proposalRequest.current) { setProposals(next.proposals.filter(value => !value.applied && !value.dismissed) as Proposal[]); setProposalError(''); } }
    catch (e) { if (active.current && current === proposalRequest.current) setProposalError(e instanceof Error ? e.message : '建议读取未完成'); }
  }
  function turnCompleted() { conversation?.onTurnCompleted?.(); void refreshProposals(); void refresh(); }
  async function dismissProposal(proposal: Proposal) {
    if (pending.current) return;
    pending.current = true; const current = ++proposalRequest.current; setBusy(true);
    try { const next = await assistanceApi.dismiss(projectId, proposal.id, proposal.digest); if (active.current && current === proposalRequest.current) { setProposals(next.proposals.filter(value => !value.applied && !value.dismissed)); setProposalError(''); } }
    catch (error) { if (active.current) setProposalError(error instanceof Error ? error.message : '建议尚未忽略'); }
    finally { pending.current = false; if (active.current) setBusy(false); }
  }
  function loadProposal(proposal: Proposal) {
    const value = proposal.value;
    if (accountSettings && proposal.kind === 'account') {
      setBinding({ name: typeof value.name === 'string' ? value.name : '', channel: value.channel === 'yixiaoer' ? 'yixiaoer' : 'bitbrowser', accountId: typeof value.accountId === 'string' ? value.accountId : '', connectionId: typeof value.connectionId === 'string' ? value.connectionId : '' });
    } else if (!accountSettings && proposal.kind === 'task') {
      ++draftRequest.current; setDraftLoading(false); setLocalDraftId('');
      const scheduled = typeof value.scheduledAt === 'string' && Number.isFinite(Date.parse(value.scheduledAt)) ? new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(value.scheduledAt)).replace(' ', 'T') : '';
      setDraft({ bindingId: typeof value.bindingId === 'string' ? value.bindingId : '', title: typeof value.title === 'string' ? value.title : '', content: typeof value.content === 'string' ? value.content : '', images: Array.isArray(value.images) ? value.images.filter((image): image is string => typeof image === 'string').join('\n') : '', scheduledAt: scheduled });
      setReview(emptyReview()); setAdvanced(true); setSection('create');
    }
  }
  useEffect(() => {
    if (view?.connection && !connectionEdited.current) setConnection(previous => ({ ...previous, address: view.connection!.address }));
  }, [view?.connection?.address]);
  async function refresh() {
    if (pending.current) return;
    const current = ++generation.current;
    try {
      const next = await api.read(projectId);
      if (active.current && current === generation.current) { setView(previous => !previous || next.revision >= previous.revision ? next : previous); setError(''); }
    } catch (e) { if (active.current && current === generation.current) setError(e instanceof Error ? e.message : '读取未完成'); }
  }
  useEffect(() => {
    active.current = true; void refresh(); void refreshProposals();
    const timer = setInterval(() => { void refresh(); void refreshProposals(); }, 15000);
    return () => { active.current = false; ++generation.current; ++proposalRequest.current; clearInterval(timer); };
  }, [projectId]);
  async function mutate(path: string, body: object) {
    if (!view || pending.current) return;
    pending.current = true; ++generation.current; setBusy(true); setError('');
    try { const next = await api.mutate(projectId, path, body); if (active.current) setView(next); return true; }
    catch (e) { if (active.current) setError(e instanceof Error ? e.message : '操作未完成'); }
    finally { pending.current = false; if (active.current) setBusy(false); }
  }
  const task = view?.tasks.find(item => item.id === selected);
  const manual = Boolean(task?.record?.manualPublication);
  const imagesLoaded = Boolean(task?.task.images.length && task.task.images.every((image, index) => imageStates[imageKey(task.id, task.digest, image, index)] === 'loaded'));
  const approvalCurrent = !confirmation?.path.endsWith('/approve') || Boolean(task && view && imagesLoaded && task.status === 'prepared' && confirmation.path === `/tasks/${task.id}/approve` && (confirmation.body as { revision?: number }).revision === view.revision && (confirmation.body as { digest?: string }).digest === task.digest);
  const manualCurrent = !confirmation?.path.endsWith('/manual-publication') || Boolean(task && view && task.task.channel === 'bitbrowser' && ['prepared', 'unknown', 'submitting'].includes(task.status) && task.record?.preview && confirmation.path === `/tasks/${task.id}/manual-publication` && (confirmation.body as { revision?: number }).revision === view.revision && (confirmation.body as { digest?: string }).digest === task.digest);
  const cleanupIdentity = task && view ? JSON.stringify([task.id, task.digest, view.revision]) : '';
  cleanupIdentityRef.current = cleanupIdentity;
  const canCleanup = Boolean(task?.status === 'published' && task.record?.status === 'published' && task.record.preview?.uploadSnapshot && !task.record.snapshotCleanup);
  const visibleCleanup = canCleanup && cleanupPlan?.identity === cleanupIdentity ? cleanupPlan.plan : null;
  const cleanupCurrent = !confirmation?.path.endsWith('/snapshot-cleanup') || Boolean(task && view && visibleCleanup && confirmation.path === `/tasks/${task.id}/snapshot-cleanup` && (confirmation.body as { revision?: number }).revision === view.revision && (confirmation.body as { planDigest?: string }).planDigest === visibleCleanup.digest);
  useEffect(() => { setCleanupPlan(null); }, [cleanupIdentity]);
  async function previewCleanup() {
    if (!task || !view || !canCleanup || pending.current) return;
    const identity = cleanupIdentity;
    pending.current = true; ++generation.current; setBusy(true); setError(''); setCleanupPlan(null);
    try {
      const response = await fetch(`/api/publishing/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(task.id)}/snapshot-cleanup-plan`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision: view.revision }) });
      const plan = await response.json() as PublishingSnapshotCleanupPlan & { error?: string };
      if (!response.ok) throw new Error(typeof plan.error === 'string' ? plan.error : '清理计划读取失败');
      if (plan.taskId !== task.id || plan.taskDigest !== task.digest || plan.destination !== 'trash' || !/^[a-f0-9]{64}$/.test(plan.digest) || !Array.isArray(plan.files)) throw new Error('清理计划与当前任务不符，请重新核对');
      if (active.current && cleanupIdentityRef.current === identity) setCleanupPlan({ identity, plan });
    } catch (e) { if (active.current) setError(e instanceof Error ? e.message : '清理计划读取失败'); }
    finally { pending.current = false; if (active.current) setBusy(false); }
  }
  async function loadDrafts() {
    const requestId = ++draftRequest.current;
    setDraftLoading(true);
    try { const list = await getWorkbenchApi().listLocalDrafts(projectId); if (active.current && requestId === draftRequest.current) setLocalDrafts(list); }
    catch (e) { if (active.current && requestId === draftRequest.current) setError(e instanceof Error ? e.message : '读取未完成'); }
    finally { if (active.current && requestId === draftRequest.current) setDraftLoading(false); }
  }
  async function selectDraft(id: string) {
    setLocalDraftId(id); if (!id) return;
    const requestId = ++draftRequest.current;
    setDraftLoading(true);
    try {
      const saved = await getWorkbenchApi().readLocalDraft(projectId, id);
      if (active.current && requestId === draftRequest.current) {
        const ordered = [...saved.images];
        const cover = ordered.splice(saved.coverIndex, 1)[0];
        if (cover) ordered.unshift(cover);
        setDraft(previous => ({ ...previous, title: saved.title, content: saved.body, images: ordered.map(image => image.path).join('\n') }));
        setReview(emptyReview());
      }
    } catch (e) { if (active.current && requestId === draftRequest.current) setError(e instanceof Error ? e.message : '读取未完成'); }
    finally { if (active.current && requestId === draftRequest.current) setDraftLoading(false); }
  }
  const accountOptions = [{ value: '', label: '选择账号' }, ...(view?.bindings ?? []).map(item => ({ value: item.id, label: item.name, disabled: !item.enabled }))];
  function createTask(event: FormEvent) {
    event.preventDefault(); if (!view || !draft.bindingId || !review.rightsConfirmed || !review.factsConfirmed || !review.platformRulesConfirmed || !review.aiGenerated || !review.commercial) return;
    void mutate('/tasks', { revision: view.revision, ...draft, images: draft.images.split(/\r?\n/).map(value => value.trim()).filter(Boolean), scheduledAt: `${draft.scheduledAt}:00+08:00`, review: { ...review, aiGenerated: review.aiGenerated === 'yes', commercial: review.commercial === 'yes' } });
  }
  const button = (label: string, action: () => void, disabled = false) => <button type="button" disabled={busy || (!view && label !== '刷新') || disabled} onClick={action}>{label}</button>;
  return <div className="publishing-workspace">
    {!accountSettings && <nav className="publishing-workspace__nav" aria-label="发布管理">
      <strong>发布管理</strong>
      {[['create', 'AI安排'], ['tasks', '发布任务']].map(([id, label]) => <button type="button" key={id} aria-current={section === id ? 'page' : undefined} onClick={() => setSection(id!)}>{label}</button>)}
      <small>当前项目独立保存</small>
    </nav>}
    <main className="publishing-workspace__main">
      {accountSettings ? null : <header className="publishing-workspace__toolbar"><strong>小红书发布</strong><span>{view ? view.schedulerRunning ? '排期执行中' : '排期已停止' : '正在读取'}</span><button type="button" onClick={onOpenSettings}>发布账号设置</button>{button('刷新', () => { void refresh(); void refreshProposals(); })}{button(view?.schedulerRunning ? '停止排期' : '启动排期', () => view?.schedulerRunning ? void mutate('/scheduler/stop', {}) : setConfirmation({ title: '启动已确认排期', text: '执行器将按北京时间自动发布已经明确授权的任务。请确认账号与排期无误。', path: '/scheduler/start', body: {} }))}</header>}
      {error && <p role="alert" className="publishing-workspace__error">{error}</p>}
      {view?.schedulerError && <p role="alert" className="publishing-workspace__error">排期已停止：{view.schedulerError}</p>}
      {!view ? <p>正在读取当前项目发布记录。</p> : <>
        {accountSettings && <div className="settings-page-stack publishing-workspace__settings zhifa-settings">
          <section className="settings-card zf-settings-card"><div className="publishing-workspace__card-head"><h3>发布账号</h3><div className="publishing-workspace__actions">{button('刷新', () => { void refresh(); void refreshProposals(); })}<button type="button" className="publishing-workspace__primary" disabled={busy} onClick={() => setRegistering(true)}>登记账号</button></div></div>
          
          {proposalError && <p role="alert">{proposalError}</p>}
          {proposals.filter(item => item.kind === 'account' && !item.applied && !item.dismissed).map(item => <article key={item.id}><p>AI 账号草稿：{typeof item.value.name === 'string' ? item.value.name : '待核对账号'}</p><button type="button" onClick={() => { loadProposal(item); setRegistering(true); }}>载入账号草稿</button><button type="button" disabled={busy} onClick={() => { void dismissProposal(item); }}>忽略建议</button></article>)}
          {!view.bindings.length && <p>尚未登记发布账号。</p>}
          {view.bindings.map(item => { const state = view.accountStates.find(entry => entry.bindingId === item.id); return <article className="publishing-workspace__account" key={item.id}>
            <div className="zf-row"><span className="zf-row__label" title={`小红书账号 ${item.accountId}`}>{item.name}</span><div className="zf-row__control"><span className="zf-tag">{item.channel === 'bitbrowser' ? `比特 · ID ${item.connectionId}` : `蚁小二 · ${item.connectionId}`}</span><span className={`zf-tag ${item.enabled ? item.verifiedAt ? 'is-ok' : 'is-warn' : ''}`} title={item.verifiedAt ? `核对于 ${timeLabel(item.verifiedAt)}` : undefined}>{!item.enabled ? '已停用' : item.verifiedAt ? '已核对' : '未核对'}</span>{button('登录核对', () => setConfirmation({ title: '核对登录账号', text: item.channel === 'bitbrowser' ? `将打开比特窗口 ${item.connectionId}，核对实际登录的小红书账号是否为 ${item.accountId}。此步骤不上传或发布内容。` : `将查询蚁小二账号 ${item.connectionId}，核对绑定的小红书账号是否为 ${item.accountId}。此步骤不上传或发布内容。`, path: `/bindings/${item.id}/verify`, body: { revision: view.revision } }), !item.enabled)}{button(item.enabled ? '停用' : '启用', () => { void mutate(`/bindings/${item.id}/enabled`, { revision: view.revision, enabled: !item.enabled }); })}</div></div>
            {state?.locked && <p role="status">账号正在占用。确认原执行进程已结束后可恢复占用。</p>}
            {state?.stop && <p role="status">账号已暂停：{state.stop.reason}（{timeLabel(state.stop.at)}）</p>}
            {(state?.locked || state?.stop) && <><label>恢复原因<input aria-label={`恢复原因 ${item.name}`} value={reasons[item.id] ?? ''} onChange={e => setReasons({ ...reasons, [item.id]: e.target.value })} /></label><div className="publishing-workspace__actions">
              {state.locked && button('恢复账号占用', () => setConfirmation({ title: '恢复账号占用', text: `账号：${item.name}。${reasons[item.id]}。请确认原执行进程已结束。`, path: `/accounts/${item.id}/recover`, body: {} }), !reasons[item.id]?.trim())}
              {state.stop && button('确认核对并解除暂停', () => setConfirmation({ title: '解除账号暂停', text: `账号：${item.name}。暂停原因：${state.stop?.reason}。核对说明：${reasons[item.id]}。此操作不会重发结果未明的任务。`, path: `/accounts/${item.id}/acknowledge`, body: { digest: state.digest, reason: reasons[item.id]?.trim() } }), !reasons[item.id]?.trim())}
            </div></>}
          </article>; })}
          <div className="publishing-workspace__actions">{button('恢复项目占用', () => setConfirmation({ title: '恢复项目占用', text: '仅在确认原执行进程已结束后操作。恢复不会重新发布任务。', path: '/recover', body: {} }))}</div>
          </section>
          <section className="settings-card zf-settings-card"><h3>比特浏览器</h3>
          <form className="publishing-workspace__form" onSubmit={event => { event.preventDefault(); void (async () => {
            if (await mutate('/connection', { revision: view.revision, address: connection.address, apiKey: connection.apiKey || null })) {
              if (active.current) setConnection(previous => ({ ...previous, apiKey: '' }));
            }
          })(); }}>
            <label className="zf-row"><span className="zf-row__label">接口地址</span><span className="zf-row__control"><input required type="url" aria-label="本机比特接口地址" className="zf-wide" value={connection.address} onChange={e => { connectionEdited.current = true; setConnection({ ...connection, address: e.target.value }); }} /></span></label>
            <label className="zf-row"><span className="zf-row__label">接口密钥</span><span className="zf-row__control"><input type="password" aria-label="接口密钥（可选）" className="zf-wide" autoComplete="off" placeholder={view.connection?.apiKeyConfigured ? '已配置，填写可替换' : '可选'} value={connection.apiKey} onChange={e => setConnection({ ...connection, apiKey: e.target.value })} /></span></label>
            <div className="zf-foot"><button className="zf-primary" disabled={busy}>保存</button></div>
          </form></section>
          {registering && <WorkbenchModal label="登记发布账号" onClose={() => setRegistering(false)}>
          <form className="publishing-workspace__form" onSubmit={event => { event.preventDefault(); void (async () => { if (await mutate('/bindings', { revision: view.revision, ...binding }) && active.current) { setRegistering(false); setBinding({ name: '', channel: binding.channel, accountId: '', connectionId: '' }); } })(); }}>
            <label>账号名称<input required value={binding.name} placeholder="例如：小红书 · 语文 A" onChange={e => setBinding({ ...binding, name: e.target.value })} /></label>
            <div className="publishing-workspace__field"><span>发布渠道</span><div className="publishing-workspace__seg" role="group" aria-label="发布渠道">{[['bitbrowser', '比特浏览器'], ['yixiaoer', '蚁小二']].map(([value, label]) => <button type="button" key={value} aria-pressed={binding.channel === value} onClick={() => setBinding({ ...binding, channel: value! })}>{label}</button>)}</div></div>
            <label>小红书真实账号 ID<input required value={binding.accountId} onChange={e => setBinding({ ...binding, accountId: e.target.value })} /></label>
            <label>{binding.channel === 'bitbrowser' ? '比特窗口 ID' : '蚁小二账号 ID'}<input required value={binding.connectionId} onChange={e => setBinding({ ...binding, connectionId: e.target.value })} /></label>
            <div className="publishing-workspace__actions publishing-workspace__modal-actions"><button type="button" onClick={() => setRegistering(false)}>取消</button><button className="publishing-workspace__primary" disabled={busy}>登记</button></div>
          </form></WorkbenchModal>}
        </div>}
        {!accountSettings && section === 'create' && <section className="publishing-workspace__body publishing-workspace__arrange"><h3>AI安排</h3>
          {view.bindings.length === 0 && <p>尚未登记发布账号，请先到「设置 → 发布账号」完成登记与登录核对。</p>}
          {conversation ? <PublishingConversation {...conversation} purpose="task" onTurnCompleted={turnCompleted} /> : null}
          {proposalError && <p role="alert">{proposalError}</p>}
          {proposals.filter(item => item.kind === 'task' && !item.applied && !item.dismissed).map(item => <article className="publishing-workspace__proposal" key={item.id}><strong>{typeof item.value.title === 'string' ? item.value.title : '待核对发布草稿'}</strong><button type="button" onClick={() => loadProposal(item)}>载入AI草稿</button><button type="button" disabled={busy} onClick={() => { void dismissProposal(item); }}>忽略建议</button></article>)}
          <details open={advanced} onToggle={event => setAdvanced(event.currentTarget.open)}><summary>手工核对与高级编辑</summary>
          <div className="publishing-workspace__actions"><button type="button" disabled={draftLoading} onClick={() => { void loadDrafts(); }}>{draftLoading ? '正在读取草稿' : '读取已保存知发草稿'}</button><WorkbenchSelect label="已保存知发草稿" value={localDraftId} disabled={draftLoading} options={[{ value: '', label: '选择草稿填入表单' }, ...localDrafts.map(item => ({ value: item.id, label: item.title || '未命名草稿' }))]} onChange={id => { void selectDraft(id); }} /></div>
          <form className="publishing-workspace__form" onSubmit={createTask}>
            <label>发布账号<WorkbenchSelect label="发布账号" value={draft.bindingId} options={accountOptions} onChange={bindingId => setDraft({ ...draft, bindingId })} /></label>
            <label>标题<input required maxLength={20} value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} /></label>
            <label>正文<textarea required rows={6} maxLength={1000} value={draft.content} onChange={e => setDraft({ ...draft, content: e.target.value })} /></label>
            <label>图片绝对路径（每行一张，按发布顺序）<textarea required rows={4} value={draft.images} onChange={e => setDraft({ ...draft, images: e.target.value })} /></label>
            <label>发布时间（北京时间）<input required type="datetime-local" value={draft.scheduledAt} onChange={e => setDraft({ ...draft, scheduledAt: e.target.value })} /></label>
            <fieldset><legend>内容核对</legend>{(['rightsConfirmed', 'factsConfirmed', 'platformRulesConfirmed'] as const).map(key => <label className="publishing-workspace__check" key={key}><input type="checkbox" checked={review[key]} onChange={e => setReview({ ...review, [key]: e.target.checked })} />{reviewLabels[key]}</label>)}{(['aiGenerated', 'commercial'] as const).map(key => <label key={key}>{reviewLabels[key]}<WorkbenchSelect label={reviewLabels[key]} value={review[key]} options={[{ value: '', label: '请选择' }, { value: 'yes', label: '是' }, { value: 'no', label: '否' }]} onChange={value => setReview({ ...review, [key]: value as '' | 'yes' | 'no' })} /></label>)}</fieldset>
            <button className="publishing-workspace__primary" disabled={busy || !draft.bindingId || !review.rightsConfirmed || !review.factsConfirmed || !review.platformRulesConfirmed || !review.aiGenerated || !review.commercial}>保存发布任务</button>
          </form>
          </details>
        </section>}
        {!accountSettings && section === 'tasks' && <section className="publishing-workspace__body"><div className="publishing-workspace__actions"><WorkbenchSelect label="状态筛选" value={filterStatus} options={[{ value: '', label: '全部状态' }, ...Object.entries(statusLabels).map(([value, label]) => ({ value, label }))]} onChange={setFilterStatus} /><WorkbenchSelect label="账号筛选" value={filterAccount} options={[{ value: '', label: '全部账号' }, ...view.bindings.map(item => ({ value: item.id, label: item.name }))]} onChange={setFilterAccount} /></div>
          <div className="publishing-workspace__task-layout"><div className="publishing-workspace__list">{view.tasks.filter(item => (!filterStatus || item.status === filterStatus) && (!filterAccount || item.bindingId === filterAccount)).map(item => <button key={item.id} type="button" aria-pressed={selected === item.id} onClick={() => setSelected(item.id)}><strong>{item.task.title}</strong><span>{view.bindings.find(account => account.id === item.bindingId)?.name} · {publicationLabel(item)}</span><small>{timeLabel(item.scheduledAt)}（北京时间）</small></button>)}{view.tasks.length === 0 && <p>尚无发布任务。</p>}</div>
          <article className="publishing-workspace__detail">{task ? <><h3>{task.task.title}</h3><p>{publicationLabel(task)} · {timeLabel(task.scheduledAt)}（北京时间）</p><p>发布账号：{task.task.accountId}</p><p className="publishing-workspace__content">{task.task.content}</p><ol className="publishing-workspace__images">{task.task.images.map((image, index) => {
            const key = imageKey(task.id, task.digest, image, index);
            return <li key={key}><span>第 {index + 1} 张</span><img loading="lazy" src={`/api/publishing/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(task.id)}/media/${index}?digest=${encodeURIComponent(task.digest)}`} alt={`第 ${index + 1} 张`} onError={() => setImageStates(previous => ({ ...previous, [key]: 'error' }))} onLoad={() => setImageStates(previous => ({ ...previous, [key]: 'loaded' }))} /><code>{image}</code>{imageStates[key] === 'error' ? <p role="alert" className="publishing-workspace__image-error">图片无法核对，请检查原素材，在能够确认全部图片前不要授权发布。</p> : imageStates[key] !== 'loaded' && <p role="status">图片待加载，加载完成后才能授权发布。</p>}</li>;
          })}</ol><p>内容核对：{Object.entries(reviewLabels).map(([key, label]) => `${label}：${task.task.review?.[key as keyof typeof review] ? '是' : '否'}`).join('；')}</p>{task.message && !task.record?.creatorVerification && <p role="status">{task.message}</p>}
            {task.record?.creatorVerification && <section aria-label="创作后台核验"><p role="status">{task.record.creatorVerification.status === 'published' ? creatorPublicationConfirmed(task) ? '创作后台的已发布列表已匹配本次作品。' : '找到后台候选，待核对本次内容。仅账号、标题和时间匹配，图文尚未完成核验或存在不符，不能确认是本次作品。' : `创作后台尚未确认本次作品：${task.record.creatorVerification.reason || '未找到匹配证据'}`}核验时间：{timeLabel(task.record.creatorVerification.checkedAt)}。</p>{task.record.creatorVerification.postId && <p>后台作品编号：{task.record.creatorVerification.postId}</p>}</section>}
            {task.record?.submissionDiagnostics?.map((diagnostic, index) => <p role="status" key={`${diagnostic.code}:${diagnostic.at}:${index}`}>{submissionDiagnosticLabel(diagnostic.code)} · {timeLabel(diagnostic.at)}</p>)}
            {task.record?.creatorVerification && !task.record.submissionReceipt && <p role="status">创建回执缺失，自动提交结果仍保留待核对状态。</p>}
            {task.record?.publicVerification && <p role="status">历史网页核验：{publicDetailVerified(task) ? '公开详情已核验，作品账号、标题、正文和图片与本次任务匹配。' : task.record.publicVerification.status === 'login-required' ? '当时公开网页被登录要求阻塞，不代表发布失败。后续内容访问统一使用虚拟手机，创作者中心发布登录另行核对。' : task.record.publicVerification.status === 'mismatch' ? '公开详情与本次任务不匹配，请人工核对。' : task.record.publicVerification.status === 'verified' ? '公开详情的作品编号与后台候选不一致，不能确认本次作品。' : '公开详情尚未取得完整匹配证据。'}核验时间：{timeLabel(task.record.publicVerification.checkedAt)}。</p>}
            {task.record?.mobileVerification && <section aria-label="虚拟手机详情证据"><p role="status">{task.record.mobileVerification.status === 'visible' ? '虚拟手机读到详情界面，作品归属未核验。本次仅记录详情界面文字和截图，不能证明是本篇作品；作者 UID 与原图哈希未完成核验，自动提交状态保持原记录。' : task.record.mobileVerification.status === 'blocked' ? `虚拟手机详情访问受阻：${task.record.mobileVerification.reason || '未取得可见详情，请检查本地证据'}` : `虚拟手机详情访问未完成：${task.record.mobileVerification.reason || '未取得可见详情，请检查本地证据'}`}观察时间：{timeLabel(task.record.mobileVerification.observedAt)}。</p><p>请求作品编号：{task.record.mobileVerification.requestedPostId}。这是打开页面时使用的请求编号，并非从页面读到的作品编号。</p><p>本地证据目录：<code>{task.record.mobileVerification.directory}</code></p>{task.record.mobileVerification.visibleTexts.length > 0 && <details><summary>查看界面文字</summary><ul>{task.record.mobileVerification.visibleTexts.map((text, index) => <li key={index}>{text}</li>)}</ul></details>}</section>}
            {task.status === 'unknown' && <p role="status">{creatorPublicationConfirmed(task) ? publicDetailVerified(task) ? '后台和公开详情已核验；自动提交结果仍保留待核对状态，请保留原任务，不要重复发布。' : '后台已确认发布，公开详情尚待核验。请核验原任务，不要重复发布。' : '提交结果未明，请核验原任务或人工检查平台作品记录，不要重复发布。'}</p>}
            <div className="publishing-workspace__actions">
              {!manual && task.status === 'draft' && button('上传并准备', () => setConfirmation({ title: '上传并准备', text: `将向账号 ${task.task.accountId} 上传「${task.task.title}」的 ${task.task.images.length} 张图片并填入正文，此步骤不公开发布。`, path: `/tasks/${task.id}/prepare`, body: { revision: view.revision } }))}
              {!manual && task.status === 'failed' && button('重新准备原任务', () => setConfirmation({ title: '重新准备原任务', text: '仅限此前准备失败、从未进入提交的原任务。须先在账号管理中核对并解除暂停；本次将重新上传原素材，之后仍需重新确认公开发布。已提交或结果未明的任务会被拒绝。', path: `/tasks/${task.id}/retry-preparation`, body: { revision: view.revision, digest: task.digest } }))}
              {!manual && task.status === 'prepared' && button('确认内容与排期', () => setConfirmation({ title: '授权公开发布', text: `确认已检查本页正文和图片顺序，授权账号 ${task.task.accountId} 在 ${timeLabel(task.scheduledAt)}（北京时间）公开发布「${task.task.title}」。授权仅适用于当前内容与排期。`, path: `/tasks/${task.id}/approve`, body: { revision: view.revision, digest: task.digest } }), !imagesLoaded)}
              {!manual && task.status === 'queued' && button('立即执行', () => setConfirmation({ title: '立即执行已授权任务', text: `将按已确认内容向账号 ${task.task.accountId} 公开发布「${task.task.title}」。仅在排期已到时执行，发布时间为 ${timeLabel(task.scheduledAt)}（北京时间）。`, path: `/tasks/${task.id}/run`, body: { revision: view.revision } }), Date.parse(task.scheduledAt) > Date.now())}
              {['unknown', 'submitting', 'published'].includes(task.status) && button('核验发布结果', () => { void mutate(`/tasks/${task.id}/verify`, { revision: view.revision }); })}
              {!manual && ['draft', 'prepared', 'queued'].includes(task.status) && button('取消任务', () => { void mutate(`/tasks/${task.id}/cancel`, { revision: view.revision }); })}
            </div>
            {!manual && task.status === 'failed' && task.task.channel === 'bitbrowser' && <ResumePreparationForm key={`${task.id}:${task.digest}`} busy={busy} onConfirm={target => setConfirmation({ title: '确认恢复原准备页', text: `原页编号：${target}。将核对原页账号与任务，保留匹配的图片和文案，仅补空字段，不重复上传图片，不公开提交。内容不匹配时停止；此前已提交或结果未明的任务会被拒绝。须先核对账号并解除暂停。`, path: `/tasks/${task.id}/retry-preparation`, body: { revision: view.revision, digest: task.digest, target } })} />}
            {!manual && ['draft', 'prepared', 'queued'].includes(task.status) && <RescheduleForm key={`${task.id}:${task.scheduledAt}`} scheduledAt={task.scheduledAt} busy={busy} onSave={scheduledAt => { setConfirmation(null); void mutate(`/tasks/${task.id}/reschedule`, { revision: view.revision, scheduledAt }); }} />}
            {!manual && task.task.channel === 'bitbrowser' && ['prepared', 'unknown', 'submitting'].includes(task.status) && task.record?.preview && <ManualPublicationForm key={`${task.id}:${task.digest}`} busy={busy} onConfirm={reference => setConfirmation({ title: '确认登记本人手动提交', text: `账号：${task.task.accountId}。标题：${task.task.title}。作品编号或完整链接：${reference}。确认已在平台核对账号、正文、图片和公开范围，且本人手动提交。此处只登记结果，不会发布，也不会解除账号暂停；原自动执行记录保留。`, path: `/tasks/${task.id}/manual-publication`, body: { revision: view.revision, digest: task.digest, reference, confirmed: true } })} />}
            {task.record?.manualPublication && <p>已登记作品编号：{task.record.manualPublication.postId}。原自动执行记录已保留。<a href={`https://www.xiaohongshu.com/explore/${encodeURIComponent(task.record.manualPublication.postId)}`} target="_blank" rel="noreferrer">查看已登记作品</a></p>}
            {!manual && task.record?.evidence?.status === 'published' && ('url' in task.record.evidence ? <p><a href={task.record.evidence.url} target="_blank" rel="noreferrer">查看已核验作品</a></p> : <p>渠道已确认发布完成。</p>)}
            {canCleanup && button('预览上传副本清理计划', () => { void previewCleanup(); })}
            {visibleCleanup && <section aria-label="上传副本清理计划"><h4>上传副本清理计划</h4><p>只将以下上传副本移入废纸篓，保留原素材，不永久删除。目录：<code>{visibleCleanup.directory}</code></p><ol>{visibleCleanup.files.map(file => <li key={file.path}><code>{file.path}</code><span>{file.bytes} 字节</span></li>)}</ol><p>合计：{visibleCleanup.totalBytes} 字节。目标：废纸篓。</p>{button('核对并移入废纸篓', () => setConfirmation({ title: '确认移入废纸篓', text: '仅处理当前列出的上传副本，原素材保留。请再次核对精确路径与字节数；任务或计划变化后须重新预览。', path: `/tasks/${task.id}/snapshot-cleanup`, body: { revision: view.revision, planDigest: visibleCleanup.digest }, cleanup: visibleCleanup }))}</section>}
            {task.record?.snapshotCleanup && <p role="status">{task.record.snapshotCleanup.status === 'trashed' ? '本次上传副本已移入废纸篓，原素材保留。' : '上传副本清理结果未明，请保留现场，不再重试。原素材不在本次清理范围内。'}</p>}
          </> : <p>选择任务查看完整内容与发布操作。</p>}</article></div>
        </section>}
      </>}
    </main>
    {confirmation && <WorkbenchModal label={confirmation.title} onClose={() => setConfirmation(null)} compact><p>{confirmation.text}</p>{confirmation.cleanup && <><p>目录：{confirmation.cleanup.directory}</p><ol>{confirmation.cleanup.files.map(file => <li key={file.path}>{file.path}（{file.bytes} 字节）</li>)}</ol><p>合计：{confirmation.cleanup.totalBytes} 字节，移入废纸篓。</p></>}{(!approvalCurrent || !manualCurrent || !cleanupCurrent) && <p role="alert">图片尚未全部加载，或任务、清理计划等核对依据已变化，请返回重新检查。</p>}<div className="publishing-workspace__actions"><button type="button" onClick={() => setConfirmation(null)}>返回检查</button><button type="button" disabled={busy || !approvalCurrent || !manualCurrent || !cleanupCurrent} onClick={() => { if (!approvalCurrent || !manualCurrent || !cleanupCurrent) return; const chosen = confirmation; setConfirmation(null); if (chosen.cleanup) setCleanupPlan(null); void mutate(chosen.path, chosen.body); }}>确认继续</button></div></WorkbenchModal>}
  </div>;
}

function submissionDiagnosticLabel(code: string) {
  return ({ 'request-shape-unrecognized': '创建请求格式未识别', 'request-query-present': '创建请求含额外参数，未采用为回执证据', 'request-body-unavailable': '创建请求内容无法读取', 'request-json-invalid': '创建请求内容格式无效', 'request-content-mismatch': '创建请求与本次内容不匹配', 'response-http-unexpected': '创建响应状态异常', 'response-shape-unrecognized': '创建响应格式未识别', 'response-read-failed': '创建响应读取失败', 'request-loading-failed': '创建请求加载失败', 'receipt-timeout': '创建回执缺失',
    'response-request-id-invalid': '创建响应缺少匹配请求编号', 'response-body-unavailable': '创建响应正文不可读取', 'response-body-too-large': '创建响应超过读取上限', 'response-encoding-invalid': '创建响应编码无效', 'response-json-invalid': '创建响应 JSON 无效', 'response-business-failed': '创建响应明确失败或状态字段无效', 'response-success-unconfirmed': '创建响应缺少明确成功标记', 'response-note-id-missing': '创建响应缺少作品编号', 'response-note-id-invalid': '创建响应作品编号格式无效', 'response-note-id-conflict': '创建响应中的作品编号相互冲突' } as Record<string, string>)[code] || '提交过程存在待核对记录';
}

function ResumePreparationForm({ busy, onConfirm }: { busy: boolean; onConfirm: (target: string) => void }) {
  const [target, setTarget] = useState('');
  const valid = /^[A-Fa-f0-9]{32}$/.test(target.trim());
  return <form className="publishing-workspace__form" aria-label="恢复原准备页" onSubmit={event => { event.preventDefault(); if (!busy && valid) onConfirm(target.trim()); }}>
    <label>原准备页编号<input required value={target} disabled={busy} maxLength={32} onInput={event => setTarget(event.currentTarget.value)} /></label>
    <p>输入原页的 32 位编号，保留匹配图片与文案，仅补空字段，不重复上传，不公开提交。</p>
    <button type="submit" disabled={busy || !valid}>核对并恢复原准备页</button>
  </form>;
}

function ManualPublicationForm({ busy, onConfirm }: { busy: boolean; onConfirm: (reference: string) => void }) {
  const [reference, setReference] = useState(''), [confirmed, setConfirmed] = useState(false);
  return <form className="publishing-workspace__form" aria-label="登记人工提交" onSubmit={event => { event.preventDefault(); if (!busy && confirmed && reference.trim()) onConfirm(reference.trim()); }}>
    <h4>已在平台手动提交</h4>
    <label>作品编号或完整链接<input required value={reference} disabled={busy} onInput={event => setReference(event.currentTarget.value)} /></label>
    <label className="publishing-workspace__check"><input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)} />已在平台核对账号、正文、图片和公开范围，且本人手动提交</label>
    <button type="submit" disabled={busy || !confirmed || !reference.trim()}>核对并登记人工提交</button>
  </form>;
}

function RescheduleForm({ scheduledAt, busy, onSave }: { scheduledAt: string; busy: boolean; onSave: (value: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const initial = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(scheduledAt)).replace(' ', 'T');
  return <form className="publishing-workspace__form" aria-label="修改排期" onSubmit={event => {
    event.preventDefault();
    if (input.current?.value) onSave(`${input.current.value}:00+08:00`);
  }}>
    <label>新发布时间（北京时间）<input ref={input} required type="datetime-local" defaultValue={initial} disabled={busy} /></label>
    <p>修改后原发布授权将撤回。已准备的任务需要重新确认内容与新排期后才能发布。</p>
    <button type="submit" disabled={busy}>保存新排期</button>
  </form>;
}
