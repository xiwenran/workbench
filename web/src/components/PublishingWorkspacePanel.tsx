import { useEffect, useRef, useState, type FormEvent } from 'react';
import { publishingWorkspaceApi as api, type PublishingWorkspaceView } from '../lib/publishing-workspace-api.js';
import { WorkbenchSelect } from './WorkbenchSelect.js';
import { WorkbenchModal } from './WorkbenchModal.js';
import { getWorkbenchApi } from '../lib/workbench-api.js';
import type { LocalDraft } from '@core/zhifa-preparation.js';
import { PublishingConversation, type PublishingConversationProps } from './PublishingConversation.js';
import { assistanceApi } from '../lib/publishing-assistance-api.js';

const statusLabels = { draft: '待准备', preparing: '正在上传', prepared: '待确认', queued: '等待排期', submitting: '正在提交', unknown: '结果未明', published: '已发布', failed: '失败', cancelled: '已取消' };
const reviewLabels = { rightsConfirmed: '已确认图片与文字使用授权', factsConfirmed: '已核对内容事实', platformRulesConfirmed: '已核对平台规则', aiGenerated: '包含 AI 生成内容', commercial: '包含商业推广' };
const emptyReview = () => ({ rightsConfirmed: false, factsConfirmed: false, platformRulesConfirmed: false, aiGenerated: '' as '' | 'yes' | 'no', commercial: '' as '' | 'yes' | 'no' });
const imageKey = (id: string, digest: string, image: string, index: number) => JSON.stringify([id, digest, image, index]);
const timeLabel = (value: string) => new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
type Confirmation = { title: string; text: string; path: string; body: object };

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
  const [connection, setConnection] = useState({ address: 'http://127.0.0.1:54345', apiKey: '' });
  const connectionEdited = useRef(false);
  const [draft, setDraft] = useState({ bindingId: '', title: '', content: '', images: '', scheduledAt: '' });
  const [review, setReview] = useState(emptyReview);
  const [localDrafts, setLocalDrafts] = useState<LocalDraft[]>([]), [localDraftId, setLocalDraftId] = useState('');
  const [draftLoading, setDraftLoading] = useState(false);
  const draftRequest = useRef(0);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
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
  const imagesLoaded = Boolean(task?.task.images.length && task.task.images.every((image, index) => imageStates[imageKey(task.id, task.digest, image, index)] === 'loaded'));
  const approvalCurrent = !confirmation?.path.endsWith('/approve') || Boolean(task && view && imagesLoaded && task.status === 'prepared' && confirmation.path === `/tasks/${task.id}/approve` && (confirmation.body as { revision?: number }).revision === view.revision && (confirmation.body as { digest?: string }).digest === task.digest);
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
      {accountSettings ? <header className="publishing-workspace__toolbar"><strong>发布账号</strong>{button('刷新', () => { void refresh(); void refreshProposals(); })}</header> : <header className="publishing-workspace__toolbar"><strong>小红书发布</strong><span>{view ? view.schedulerRunning ? '排期执行中' : '排期已停止' : '正在读取'}</span><button type="button" onClick={onOpenSettings}>发布账号设置</button>{button('刷新', () => { void refresh(); void refreshProposals(); })}{button(view?.schedulerRunning ? '停止排期' : '启动排期', () => view?.schedulerRunning ? void mutate('/scheduler/stop', {}) : setConfirmation({ title: '启动已确认排期', text: '执行器将按北京时间自动发布已经明确授权的任务。请确认账号与排期无误。', path: '/scheduler/start', body: {} }))}</header>}
      {error && <p role="alert" className="publishing-workspace__error">{error}</p>}
      {view?.schedulerError && <p role="alert" className="publishing-workspace__error">排期已停止：{view.schedulerError}</p>}
      {!view ? <p>正在读取当前项目发布记录。</p> : <>
        {accountSettings && <section className="publishing-workspace__body">
          {conversation ? <PublishingConversation {...conversation} purpose="account" onTurnCompleted={turnCompleted} /> : <p>可在工作台 AI 对话中描述要登记的账号，再载入账号草稿核对；也可以手工填写。</p>}
          {proposalError && <p role="alert">{proposalError}</p>}
          {proposals.filter(item => item.kind === 'account' && !item.applied && !item.dismissed).map(item => <article key={item.id}><p>AI 账号草稿：{typeof item.value.name === 'string' ? item.value.name : '待核对账号'}</p><button type="button" onClick={() => loadProposal(item)}>载入账号草稿</button><button type="button" disabled={busy} onClick={() => { void dismissProposal(item); }}>忽略建议</button></article>)}
          <h3>比特连接</h3><p>连接仅本次工作台运行有效，重启后需要重新填写。接口密钥只发送到本机服务，保存后不回显；留空保存将清除当前密钥。</p>
          <form className="publishing-workspace__form" onSubmit={event => { event.preventDefault(); void (async () => {
            if (await mutate('/connection', { revision: view.revision, address: connection.address, apiKey: connection.apiKey || null })) {
              if (active.current) setConnection(previous => ({ ...previous, apiKey: '' }));
            }
          })(); }}>
            <label>本机比特接口地址<input required type="url" value={connection.address} onChange={e => { connectionEdited.current = true; setConnection({ ...connection, address: e.target.value }); }} /></label>
            <label>接口密钥（可选）<input type="password" autoComplete="off" value={connection.apiKey} onChange={e => setConnection({ ...connection, apiKey: e.target.value })} /></label>
            <span>{view.connection?.apiKeyConfigured ? '当前接口密钥已配置' : '当前未配置接口密钥'}</span><button className="publishing-workspace__primary" disabled={busy}>保存本次连接</button>
          </form>
          <h3>账号管理</h3><p>登记平台真实账号与发布渠道，再点击核对确认登录身份。</p>
          <form className="publishing-workspace__form" onSubmit={event => { event.preventDefault(); void mutate('/bindings', { revision: view.revision, ...binding }); }}>
            <label>账号名称<input required value={binding.name} onChange={e => setBinding({ ...binding, name: e.target.value })} /></label>
            <label>发布渠道<WorkbenchSelect label="发布渠道" value={binding.channel} options={[{ value: 'bitbrowser', label: '比特浏览器' }, { value: 'yixiaoer', label: '蚁小二' }]} onChange={channel => setBinding({ ...binding, channel })} /></label>
            <label>小红书真实账号 ID<input required value={binding.accountId} onChange={e => setBinding({ ...binding, accountId: e.target.value })} /></label>
            <label>{binding.channel === 'bitbrowser' ? '比特窗口 ID' : '蚁小二账号 ID'}<input required value={binding.connectionId} onChange={e => setBinding({ ...binding, connectionId: e.target.value })} /></label>
            <button className="publishing-workspace__primary" disabled={busy}>登记账号</button>
          </form>
          <div className="publishing-workspace__actions"><button type="button" onClick={onOpenSettings}>连接设置</button>{button('恢复项目占用', () => setConfirmation({ title: '恢复项目占用', text: '仅在确认原执行进程已结束后操作。恢复不会重新发布任务。', path: '/recover', body: {} }))}</div>
          {view.bindings.map(item => { const state = view.accountStates.find(entry => entry.bindingId === item.id); return <article className="publishing-workspace__account" key={item.id}>
            <h4>{item.name} · {item.enabled ? '已启用' : '已停用'}</h4><p>小红书账号：{item.accountId}<br />{item.channel === 'bitbrowser' ? '比特窗口' : '蚁小二账号'}：{item.connectionId}</p>
            <p>{item.verifiedAt ? `已核对：${timeLabel(item.verifiedAt)}` : '尚未核对登录账号'}</p>
            <div className="publishing-workspace__actions">{button('核对登录账号', () => setConfirmation({ title: '核对登录账号', text: item.channel === 'bitbrowser' ? `将打开比特窗口 ${item.connectionId}，核对实际登录的小红书账号是否为 ${item.accountId}。此步骤不上传或发布内容。` : `将查询蚁小二账号 ${item.connectionId}，核对绑定的小红书账号是否为 ${item.accountId}。此步骤不上传或发布内容。`, path: `/bindings/${item.id}/verify`, body: { revision: view.revision } }), !item.enabled)}{button(item.enabled ? '停用账号' : '启用账号', () => { void mutate(`/bindings/${item.id}/enabled`, { revision: view.revision, enabled: !item.enabled }); })}</div>
            {state?.locked && <p role="status">账号正在占用。确认原执行进程已结束后可恢复占用。</p>}
            {state?.stop && <p role="status">账号已暂停：{state.stop.reason}（{timeLabel(state.stop.at)}）</p>}
            {(state?.locked || state?.stop) && <><label>恢复原因<input aria-label={`恢复原因 ${item.name}`} value={reasons[item.id] ?? ''} onChange={e => setReasons({ ...reasons, [item.id]: e.target.value })} /></label><div className="publishing-workspace__actions">
              {state.locked && button('恢复账号占用', () => setConfirmation({ title: '恢复账号占用', text: `账号：${item.name}。${reasons[item.id]}。请确认原执行进程已结束。`, path: `/accounts/${item.id}/recover`, body: {} }), !reasons[item.id]?.trim())}
              {state.stop && button('确认核对并解除暂停', () => setConfirmation({ title: '解除账号暂停', text: `账号：${item.name}。暂停原因：${state.stop?.reason}。核对说明：${reasons[item.id]}。此操作不会重发结果未明的任务。`, path: `/accounts/${item.id}/acknowledge`, body: { digest: state.digest, reason: reasons[item.id]?.trim() } }), !reasons[item.id]?.trim())}
            </div></>}
          </article>; })}
        </section>}
        {!accountSettings && section === 'create' && <section className="publishing-workspace__body publishing-workspace__arrange"><h3>AI安排</h3>
          {view.bindings.length === 0 && <p>尚未登记发布账号，请先到「设置 → 发布账号」完成登记与登录核对。</p>}
          {conversation ? <PublishingConversation {...conversation} purpose="task" onTurnCompleted={turnCompleted} /> : <p>请进入工作台的 AI 对话描述发布内容、账号和时间；AI 草稿载入后仍需逐项核对。</p>}
          {proposalError && <p role="alert">{proposalError}</p>}
          {proposals.filter(item => item.kind === 'task' && !item.applied && !item.dismissed).map(item => <article className="publishing-workspace__proposal" key={item.id}><strong>{typeof item.value.title === 'string' ? item.value.title : '待核对发布草稿'}</strong><button type="button" onClick={() => loadProposal(item)}>载入AI草稿</button><button type="button" disabled={busy} onClick={() => { void dismissProposal(item); }}>忽略建议</button></article>)}
          <details open={advanced} onToggle={event => setAdvanced(event.currentTarget.open)}><summary>手工核对与高级编辑</summary><p>图片须已保存在当前项目内。创建任务只保存本地记录，上传和公开发布分别确认。</p>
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
          <div className="publishing-workspace__task-layout"><div className="publishing-workspace__list">{view.tasks.filter(item => (!filterStatus || item.status === filterStatus) && (!filterAccount || item.bindingId === filterAccount)).map(item => <button key={item.id} type="button" aria-pressed={selected === item.id} onClick={() => setSelected(item.id)}><strong>{item.task.title}</strong><span>{view.bindings.find(account => account.id === item.bindingId)?.name} · {statusLabels[item.status]}</span><small>{timeLabel(item.scheduledAt)}（北京时间）</small></button>)}{view.tasks.length === 0 && <p>尚无发布任务。</p>}</div>
          <article className="publishing-workspace__detail">{task ? <><h3>{task.task.title}</h3><p>{statusLabels[task.status]} · {timeLabel(task.scheduledAt)}（北京时间）</p><p>发布账号：{task.task.accountId}</p><p className="publishing-workspace__content">{task.task.content}</p><ol className="publishing-workspace__images">{task.task.images.map((image, index) => {
            const key = imageKey(task.id, task.digest, image, index);
            return <li key={key}><span>第 {index + 1} 张</span><img loading="lazy" src={`/api/publishing/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(task.id)}/media/${index}?digest=${encodeURIComponent(task.digest)}`} alt={`第 ${index + 1} 张`} onError={() => setImageStates(previous => ({ ...previous, [key]: 'error' }))} onLoad={() => setImageStates(previous => ({ ...previous, [key]: 'loaded' }))} /><code>{image}</code>{imageStates[key] === 'error' ? <p role="alert" className="publishing-workspace__image-error">图片无法核对，请检查原素材，在能够确认全部图片前不要授权发布。</p> : imageStates[key] !== 'loaded' && <p role="status">图片待加载，加载完成后才能授权发布。</p>}</li>;
          })}</ol><p>内容核对：{Object.entries(reviewLabels).map(([key, label]) => `${label}：${task.task.review?.[key as keyof typeof review] ? '是' : '否'}`).join('；')}</p>{task.message && <p role="status">{task.message}</p>}{task.status === 'unknown' && <p role="status">提交结果未明，请核验原任务或人工检查平台作品记录，不要重复发布。</p>}
            <div className="publishing-workspace__actions">
              {task.status === 'draft' && button('上传并准备', () => setConfirmation({ title: '上传并准备', text: `将向账号 ${task.task.accountId} 上传「${task.task.title}」的 ${task.task.images.length} 张图片并填入正文，此步骤不公开发布。`, path: `/tasks/${task.id}/prepare`, body: { revision: view.revision } }))}
              {task.status === 'failed' && button('重新准备原任务', () => setConfirmation({ title: '重新准备原任务', text: '仅限此前准备失败、从未进入提交的原任务。须先在账号管理中核对并解除暂停；本次将重新上传原素材，之后仍需重新确认公开发布。已提交或结果未明的任务会被拒绝。', path: `/tasks/${task.id}/retry-preparation`, body: { revision: view.revision, digest: task.digest } }))}
              {task.status === 'prepared' && button('确认内容与排期', () => setConfirmation({ title: '授权公开发布', text: `确认已检查本页正文和图片顺序，授权账号 ${task.task.accountId} 在 ${timeLabel(task.scheduledAt)}（北京时间）公开发布「${task.task.title}」。授权仅适用于当前内容与排期。`, path: `/tasks/${task.id}/approve`, body: { revision: view.revision, digest: task.digest } }), !imagesLoaded)}
              {task.status === 'queued' && button('立即执行', () => setConfirmation({ title: '立即执行已授权任务', text: `将按已确认内容向账号 ${task.task.accountId} 公开发布「${task.task.title}」。仅在排期已到时执行，发布时间为 ${timeLabel(task.scheduledAt)}（北京时间）。`, path: `/tasks/${task.id}/run`, body: { revision: view.revision } }), Date.parse(task.scheduledAt) > Date.now())}
              {['unknown', 'submitting', 'published'].includes(task.status) && button('核验发布结果', () => { void mutate(`/tasks/${task.id}/verify`, { revision: view.revision }); })}
              {['draft', 'prepared', 'queued'].includes(task.status) && button('取消任务', () => { void mutate(`/tasks/${task.id}/cancel`, { revision: view.revision }); })}
            </div>
            {['draft', 'prepared', 'queued'].includes(task.status) && <RescheduleForm key={`${task.id}:${task.scheduledAt}`} scheduledAt={task.scheduledAt} busy={busy} onSave={scheduledAt => { setConfirmation(null); void mutate(`/tasks/${task.id}/reschedule`, { revision: view.revision, scheduledAt }); }} />}
            {task.record?.evidence?.status === 'published' && ('url' in task.record.evidence ? <p><a href={task.record.evidence.url} target="_blank" rel="noreferrer">查看已核验作品</a></p> : <p>渠道已确认发布完成。</p>)}
          </> : <p>选择任务查看完整内容与发布操作。</p>}</article></div>
        </section>}
      </>}
    </main>
    {confirmation && <WorkbenchModal label={confirmation.title} onClose={() => setConfirmation(null)} compact><p>{confirmation.text}</p>{!approvalCurrent && <p role="alert">图片尚未全部加载，或任务内容与排期已变化，请返回重新核对。</p>}<div className="publishing-workspace__actions"><button type="button" onClick={() => setConfirmation(null)}>返回检查</button><button type="button" disabled={busy || !approvalCurrent} onClick={() => { if (!approvalCurrent) return; const chosen = confirmation; setConfirmation(null); void mutate(chosen.path, chosen.body); }}>确认继续</button></div></WorkbenchModal>}
  </div>;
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
