import { useEffect, useRef, useState } from 'react';
import type { ProjectRecord } from '@core/types.js';
import type { BootstrapState, WorkspaceDirectory } from '../../shared/contracts.js';
import type { ResearchAccount, ResearchComment, ResearchEnvironment, ResearchJob } from '@core/social-research/workspace.js';
import type { NativePlatform } from '@core/social-research/native.js';
import { socialResearchApi, type AssistantResult, type AssistantResultKind, type ResearchJobSummary } from '../../lib/social-research-api.js';
import { WorkbenchSelect } from '../WorkbenchSelect.js';
import { ConversationModule } from './ConversationModule.js';
import { OperationsFeedbackPanel } from '../OperationsFeedbackPanel.js';
import { ResearchTopicsPanel } from '../ResearchTopicsPanel.js';
import { AuthorMonitorPanel } from '../AuthorMonitorPanel.js';

const pages = [{ id: 'account', label: '动态监控' }, { id: 'downloads', label: '采集与下载' }, { id: 'feedback', label: '后台分析' }, { id: 'topics', label: '热点与选题' }] as const;
const statusLabels: Record<ResearchJob['status'], string> = {
  running: '采集中', complete: '已保存', partial: '已保存部分内容', blocked: '本次未取得内容', failed: '未完成', unknown: '状态待确认', cancelled: '已停止'
};
function time(value: string) { return new Date(value).toLocaleString('zh-CN', { hour12: false }); }
function CommentSample({comment}:{comment:ResearchComment}) {
  return <li><div><strong>{comment.author}</strong>{comment.time && <time>{comment.time}</time>}</div><p>{comment.text}</p>
    {!!comment.replies?.length && <details><summary>{comment.replies.length} 条回复样本</summary>
      <ol>{comment.replies.map((reply,index)=><CommentSample key={reply.id ?? index} comment={reply} />)}</ol>
    </details>}
  </li>;
}
const commentStopLabels: Record<string,string> = {
  end_reached:'接口返回末页标记', page_limit:'达到本次页数上限', time_budget:'达到本次读取时间上限',
  http_error:'网络响应异常', platform_error:'平台未返回正常状态', missing_list:'未返回评论列表',
  response_unavailable:'未取得有效响应', sdk_response_incomplete:'返回的数据未能完整读取',
  continuation_unknown:'未取得明确续页标记', no_new_items:'本页没有新增编号', cursor_not_advanced:'续页位置未有效推进', sdk_stopped:'读取提前结束'
};
function commentStopLabel(reason:string) {
  return Object.hasOwn(commentStopLabels,reason) ? commentStopLabels[reason] : '停止原因尚未确认';
}
function ResearchResult({ job }: { job: ResearchJob | null }) {
  if (!job) return <div className="research-empty"><h3>采集结果会显示在这里</h3></div>;
  return <section className="research-result" aria-label="采集结果">
    <div className="research-result__meta"><span className={`research-status research-status--${job.status}`}>{statusLabels[job.status] || '状态待确认'}</span><time>{time(job.createdAt)}</time></div>
    <p role={job.status === 'running' ? 'status' : undefined}>{job.message}</p>
    {job.comparison && <p className="research-comparison">{job.comparison.explanation}</p>}
    {job.status === 'running' && <p className="research-muted">可切换模块，采集将在工作台运行期间继续。</p>}
    {job.downloads && <ol className="research-video-list" aria-label="批量下载结果">{job.downloads.map(item => <li key={item.index}>
      <div><strong>{item.title}</strong><span>{job.status === 'unknown' && ['pending', 'downloading'].includes(item.status) ? '状态待确认' :
        ({ pending: '等待处理', downloading: '正在下载', downloaded: '已保存', partial: '部分保存', duplicate: '重复，已跳过', failed: '未完成' })[item.status]}</span></div>
      {item.error && <p>{item.error}</p>}
      {!!item.files.length && <details className="research-download-files" open={item.files.length <= 3}>
        <summary>已保存 {item.files.length}／{item.expectedFiles ?? item.files.length} 个文件</summary>
        {item.files.map((file, index) => <p key={file.name}><a href={socialResearchApi.downloadUrl(job.projectId, job.id, item.index, index)} download>
          {file.mime.startsWith('video/') ? '视频' : file.mime.startsWith('audio/') ? '音频' :
            file.mime === 'text/vtt' ? `字幕 · ${file.name.split('.').at(-2)}` :
            file.mime === 'application/json' ? '作品信息' : `图片 ${index + 1}`}</a> · {(file.bytes / 1024 ** 2).toFixed(1)} MiB</p>)}
      </details>}
    </li>)}</ol>}
    {job.items.map((item, index) => <article key={index} className="research-item">
      <header><h3>{item.title}</h3>{item.url && <a href={item.url} target="_blank" rel="noreferrer noopener">来源链接 ↗</a>}</header>
      {item.imageCount > 0 && <p className="research-muted">取得 {item.imageCount} 个图片地址，尚未识别图中文字。</p>}
      <div className="research-original">{item.text || '本次未取得可展示的文字。'}</div>
      {item.comments.length > 0 && <details className="research-comments"><summary>{item.comments.length} 条评论样本</summary>
        <ol>{item.comments.map((comment, commentIndex) => <CommentSample key={comment.id ?? commentIndex} comment={comment} />)}</ol>
      </details>}
      {item.commentCoverage && <details className="research-limits" aria-label="评论采集范围"><summary>评论采集范围</summary>
        <p>以下仅说明本次读取情况，完整评论覆盖尚未核验。</p>
        <ul><li>主评论：取得 {item.commentCoverage.main.pages} 页，{commentStopLabel(item.commentCoverage.main.stopReason)}。</li>
          {item.commentCoverage.replies.filter(group=>group.requests>0).map((group,index)=><li key={group.parentId}>回复第 {index+1} 组：取得 {group.pages} 页，{commentStopLabel(group.stopReason)}。</li>)}
        </ul>
        {item.commentCoverage.skippedReplyGroups>0 && <p>另有 {item.commentCoverage.skippedReplyGroups} 组回复尚未请求。</p>}
      </details>}
    </article>)}
    {job.warnings.length > 0 && <details className="research-limits"><summary>本次范围与限制</summary>
      <ul>{job.warnings.map((warning, index) => <li key={index}>{warning.replace(/SKU\/SPU/g, '商品或规格')}</li>)}</ul>
    </details>}
    {job.evidencePath && <p className="research-muted">原文与采集证据已保存在内容雷达资料目录。</p>}
  </section>;
}

function AssistantResults({ projectId }: { projectId: string }) {
  const [available, setAvailable] = useState(false);
  const [availabilityError, setAvailabilityError] = useState('');
  const [id, setId] = useState('');
  const [result, setResult] = useState<AssistantResult | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void socialResearchApi.assistantAvailable(projectId, controller.signal).then(value => {
      if (!controller.signal.aborted) setAvailable(value.available);
    }).catch(error => {
      if (!controller.signal.aborted) {
        const message = error instanceof Error ? error.message : '请稍后重试';
        setAvailabilityError('无法检查助理成果是否可用：' + message);
      }
    });
    return () => { controller.abort(); request.current?.abort(); };
  }, [projectId]);

  async function preview() {
    const key = id.trim();
    const kinds: Record<string, AssistantResultKind> = { note: 'notes', review: 'metric-reviews', research: 'research', project: 'project-reviews' };
    const prefix = key.match(/^(note|review|research|project)-[a-f0-9]{32}$/)?.[1];
    setResult(null);
    if (!prefix) { setError('请输入完整的助理成果编号'); return; }
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setError('');
    setPending(true);
    try {
      const value = await socialResearchApi.assistantResult(projectId, kinds[prefix]!, key, controller.signal);
      if (!controller.signal.aborted) setResult(value);
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : '助理成果暂不可查看');
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  }

  if (availabilityError) return <p className="research-error" role="alert">{availabilityError}</p>;
  if (!available) return null;
  return <details className="research-analysis"><summary>查看助理成果</summary>
    <form className="research-form" onSubmit={event => { event.preventDefault(); void preview(); }}>
      <label className="research-field">助理成果编号<input aria-label="助理成果编号" value={id} maxLength={48}
        onChange={event => setId(event.target.value)} /></label>
      <button className="primary-button" type="submit" disabled={pending || !id.trim()}>{pending ? '读取中…' : '读取成果'}</button>
      {error && <p role="alert">{error}</p>}
      {result && <div role="status"><p>{result.markdown === null ? '当前版本尚无可预览成果' : '成果已读取'}{result.version !== null ? ` · v${result.version}` : ''}</p>
        {result.markdown !== null && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{result.markdown}</pre>}</div>}
    </form>
  </details>;
}

export function SocialResearchModule({ active, projects, projectId, feedbackProjectId, bootstrap, workspaceDirectories, skillConfigurationRevision, onSelectProject, onAddWorkspaceDirectory }: {
  active: boolean; projects: ProjectRecord[]; projectId: string; feedbackProjectId?: string; bootstrap: BootstrapState;
  workspaceDirectories: WorkspaceDirectory[]; skillConfigurationRevision: number;
  onSelectProject: (id: string) => void; onAddWorkspaceDirectory?: () => Promise<string | null>;
}) {
  const [page, setPage] = useState<typeof pages[number]['id']>('account');
  const [accounts, setAccounts] = useState<ResearchAccount[]>([]);
  const [accountId, setAccountId] = useState('');
  const [accountName, setAccountName] = useState('');
  const [platform, setPlatform] = useState<NativePlatform>('xhs');
  const [accountDraft, setAccountDraft] = useState('');
  const [link, setLink] = useState('');
  const [readOnly, setReadOnly] = useState(false);
  const [jobs, setJobs] = useState<ResearchJobSummary[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [selected, setSelected] = useState<ResearchJob | null>(null);
  const [environment, setEnvironment] = useState<ResearchEnvironment | null>(null);
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const [insertText, setInsertText] = useState<{ requestId: string; text: string; projectId: string } | null>(null);
  const [revision, setRevision] = useState(0);
  const current = useRef({ projectId, page });
  current.current = { projectId, page };
  const running = jobs.some(job => job.status === 'running');
  const selectedAccount = accounts.find(value => value.id === accountId && value.projectId === projectId);
  const result = page === 'downloads' && selected?.projectId === projectId && selected.id === selectedId ? selected : null;

  useEffect(() => {
    setJobs([]); setAccounts([]); setAccountId(''); setAccountDraft(''); setSelectedId(''); setSelected(null);
    setLink(''); setError(''); setNotice('');
  }, [projectId]);

  useEffect(() => {
    if (!active || page !== 'account' || !projectId) return;
    let stopped = false;
    void socialResearchApi.accounts(projectId).then(value => { if (!stopped) setAccounts(value); })
      .catch(cause => { if (!stopped) setError(cause instanceof Error ? cause.message : '关注账号读取失败。'); });
    return () => { stopped = true; };
  }, [active, page, projectId, revision]);

  useEffect(() => {
    if (!active || page !== 'downloads' || !projectId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const list = await socialResearchApi.list(projectId);
        if (stopped) return;
        setJobs(list);
        setSelectedId(id => list.some(job => job.id === id) ? id : list.find(job => job.source === 'downloads' || job.source === 'link')?.id ?? '');
        if (list.some(job => job.status === 'running')) timer = setTimeout(refresh, 2500);
      } catch (cause) { if (!stopped) setError(cause instanceof Error ? cause.message : '采集记录读取失败。'); }
    }
    void refresh();
    return () => { stopped = true; clearTimeout(timer); };
  }, [active, page, projectId, revision]);

  const selectedStatus = jobs.find(job => job.id === selectedId)?.status;
  useEffect(() => {
    if (!active || page !== 'downloads' || !projectId || !selectedId) return;
    let stopped = false;
    void socialResearchApi.get(projectId, selectedId).then(job => { if (!stopped) setSelected(job); })
      .catch(cause => { if (!stopped) setError(cause instanceof Error ? cause.message : '采集结果读取失败。'); });
    return () => { stopped = true; };
  }, [active, page, projectId, selectedId, selectedStatus, revision]);

  useEffect(() => {
    if (!active || page !== 'downloads') return;
    let stopped = false;
    void socialResearchApi.environment('xhs').then(state => { if (!stopped) setEnvironment(state); })
      .catch(() => { if (!stopped) setEnvironment({ available: false, platform: 'xhs', state: 'failed', busy: false, message: '未能读取采集组件状态。' }); });
    return () => { stopped = true; };
  }, [active, page, revision]);

  function refresh() { setRevision(value => value + 1); }
  function ownsRequest() { return current.current.projectId === projectId && current.current.page === page; }
  function showError(cause: unknown, fallback: string) {
    if (ownsRequest()) setError(cause instanceof Error ? cause.message : fallback);
  }
  function selectJob(job: ResearchJob) {
    setSelectedId(job.id);
    setSelected(job);
    setJobs(list => [{ ...job, itemCount: job.items.length }, ...list.filter(item => item.id !== job.id)]);
    refresh();
  }

  async function submit() {
    if (!projectId || pending || (page === 'downloads' && running)) return;
    setPending(true); setError(''); setNotice('');
    try {
      if (page === 'account') {
        const saved = await socialResearchApi.addAccount(projectId, { name: accountName, platform, url: accountDraft });
        if (!ownsRequest()) return;
        setAccounts(list => list.some(item => item.id === saved.id) ? list : [...list, saved]);
        setAccountId(saved.id); setAccountName(''); setAccountDraft('');
        return;
      }
      const job = await socialResearchApi.start(projectId, { source: readOnly ? 'link' : 'downloads', input: link });
      if (ownsRequest()) selectJob(job);
    } catch (cause) { showError(cause, '采集未能启动。'); }
    finally { setPending(false); }
  }

  async function jobAction(action: 'cancel' | 'retry') {
    if (!result || pending) return;
    setPending(true); setError('');
    try {
      const job = await socialResearchApi[action](projectId, result.id);
      if (ownsRequest()) selectJob(job);
    } catch (cause) { showError(cause, '任务操作失败。'); }
    finally { setPending(false); }
  }

  function sendDownloadsToDraft() {
    if (!result?.downloads?.some(item => item.files.length)) return;
    const project = bootstrap?.businessWorkspaces?.research ?? projects.find(item => item.id === projectId);
    const materials = project && project.path.replace(/[\\/]$/, '') + '/research/collections/' + result.id + '/materials.json';
    setInsertText({ projectId, requestId: crypto.randomUUID(),
      text: '请读取内容雷达采集记录 ' + result.id + ' 的已保存资料，帮我分析这些作品的选题和内容形式。' +
        (materials ? '\n资料清单：' + materials : '') });
    setNotice('已填入下方对话框。');
  }

  return <div className="research-module">
    <nav className="research-nav" aria-label="内容雷达">
      <h2 className="workbench-section-heading">内容雷达</h2>
      <div className="research-nav__items">{pages.map(item => <button key={item.id} type="button" className={item.id === page ? 'is-active' : ''}
        aria-current={item.id === page ? 'page' : undefined} onClick={() => { setPage(item.id); setError(''); setNotice(''); }}>{item.label}</button>)}</div>
    </nav>
    <main className={page === 'account' ? 'research-main research-main--monitor' : 'research-main'}>
      <header className="research-header"><h2>{pages.find(item => item.id === page)?.label}</h2>
        {page === 'downloads' && !!result?.downloads?.some(item => item.files.length) && <button className="ghost-button" type="button" onClick={sendDownloadsToDraft}>在对话中分析</button>}
      </header>
      <div className="research-page">
        {error && <p className="research-error" role="alert">{error}</p>}
        {notice && <p className="research-notice" role="status">{notice}</p>}
        {page !== 'topics' && !(page === 'feedback' ? feedbackProjectId : projectId) && <p className="research-notice">资料空间正在准备，请稍后重试。</p>}
        {page === 'topics' && <ResearchTopicsPanel active={active} />}
        {page === 'feedback' && feedbackProjectId && <OperationsFeedbackPanel key={feedbackProjectId} projectId={feedbackProjectId} />}
        {page === 'account' && <div className="research-workspace">
          <aside className="research-history" aria-label="关注账号">
            <details className="research-monitor__add">
              <summary>添加账号</summary>
              <form className="research-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
                <label className="research-field">账号名称<input maxLength={80} value={accountName} onChange={event => setAccountName(event.target.value)} placeholder="填写平台显示的昵称" /></label>
                <WorkbenchSelect label="账号平台" value={platform} options={[{ value: 'xhs', label: '小红书' }, { value: 'douyin', label: '抖音' }]} onChange={value => setPlatform(value as NativePlatform)} />
                <label className="research-field">账号主页链接<textarea rows={2} value={accountDraft} onChange={event => setAccountDraft(event.target.value)} maxLength={8000} /></label>
                <button type="submit" className="primary-button" disabled={!projectId || pending || !accountName.trim() || !accountDraft.trim()}>收集账号</button>
              </form>
            </details>
            {accounts.map(account => <button type="button" key={account.id} className={account.id === accountId ? 'is-active' : ''}
              aria-pressed={account.id === accountId} onClick={() => setAccountId(account.id)}>
              <strong>{account.name}</strong><span>{account.platform === 'xhs' ? '小红书' : '抖音'}</span>
            </button>)}
          </aside>
          <div className="research-result-pane research-monitor">
            {active && selectedAccount ? <AuthorMonitorPanel key={JSON.stringify([projectId, selectedAccount.id])} account={selectedAccount} /> :
              <p className="research-muted">{accounts.length ? '选择账号，查看近 7 天的作品和选题变化。' : '添加关注账号后可查看近期作品。'}</p>}
          </div>
        </div>}
        {page === 'downloads' && <div className="research-workspace">
          <div className="research-history research-download-history" aria-label="采集与下载">
            <form className="research-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
              <label className="research-field">作品链接或分享文字
                <textarea rows={4} value={link} onChange={event => setLink(event.target.value)} maxLength={8000} placeholder="每行一条链接，也可以粘贴到下方对话框" />
              </label>
              <p className="research-muted">支持小红书、抖音作品分享链接及 YouTube 公开视频。</p>
              <label><input type="checkbox" checked={readOnly} onChange={event => setReadOnly(event.target.checked)} /> 只采集文字或网页资料</label>
              <button type="submit" className="primary-button" disabled={!link.trim() || !projectId || pending || running}>{readOnly ? '采集内容' : '开始批量下载'}</button>
              {environment && !environment.available && <p className="research-muted" role="status">{environment.message || '采集组件尚未就绪。'}</p>}
            </form>
            <p className="research-muted">采集记录</p>
            {jobs.map(job => <button type="button" key={job.id} className={selectedId === job.id ? 'is-active' : ''} onClick={() => setSelectedId(job.id)}>
              <strong>{job.title}</strong><span>{statusLabels[job.status]} · {time(job.createdAt)}</span>
            </button>)}
          </div>
          <div className="research-result-pane">
            {projectId && <AssistantResults key={projectId} projectId={projectId} />}
            {result?.status === 'running' && <button className="ghost-button" type="button" disabled={pending} onClick={() => void jobAction('cancel')}>停止本次采集</button>}
            {result?.source === 'downloads' && ['failed', 'partial', 'cancelled'].includes(result.status) &&
              <button className="ghost-button" type="button" disabled={pending || running} onClick={() => void jobAction('retry')}>重试未完成项</button>}
            <ResearchResult job={result} />
          </div>
        </div>}
      </div>
      {projectId && page !== 'feedback' && <div className="research-conversation" aria-label="内容雷达会话"><ConversationModule key={projectId} embedded active={active}
        bootstrap={bootstrap} workspaceDirectories={workspaceDirectories} selectedProjectId={projectId}
        skillConfigurationRevision={skillConfigurationRevision} composerPlaceholder="粘贴作品分享链接，采集下载或分析已保存资料…"
        insertTextRequest={insertText?.projectId === projectId ? insertText : null}
        onTurnCompleted={refresh} onSelectProject={onSelectProject} onAddWorkspaceDirectory={onAddWorkspaceDirectory} /></div>}
    </main>
  </div>;
}
