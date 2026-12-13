import { useEffect, useRef, useState } from 'react';
import type { ProjectRecord } from '@core/types.js';
import type { BootstrapState, WorkspaceDirectory } from '../../shared/contracts.js';
import type { ResearchAccount } from '@core/social-research/workspace.js';
import type { NativePlatform } from '@core/social-research/native.js';
import { socialResearchApi } from '../../lib/social-research-api.js';
import { xiaohongshuProductApi, type ProductWorkspace } from '../../lib/xiaohongshu-product-api.js';
import { WorkbenchSelect } from '../WorkbenchSelect.js';
import { ConversationModule } from './ConversationModule.js';
import { OperationsFeedbackPanel } from '../OperationsFeedbackPanel.js';
import { AuthorMonitorPanel } from '../AuthorMonitorPanel.js';
import { ShopOpsDashboardPanel } from '../ShopOpsDashboardPanel.js';

const pages = [
  { id: 'feedback', label: '账号数据' },
  { id: 'shop', label: '店铺数据' },
  { id: 'account', label: '动态监控' }
] as const;

export interface ShopOpsWorkspaceContext {
  bootstrap: BootstrapState | null;
  workspaceDirectories: WorkspaceDirectory[];
  projectId: string;
}

export function SocialResearchModule({ active, projects: _projects, projectId, feedbackProjectId, productWorkspace, bootstrap, workspaceDirectories, skillConfigurationRevision, onSelectProject, onAddWorkspaceDirectory }: {
  active: boolean; projects: ProjectRecord[]; projectId: string; feedbackProjectId?: string;
  productWorkspace?: ShopOpsWorkspaceContext;
  bootstrap: BootstrapState;
  workspaceDirectories: WorkspaceDirectory[]; skillConfigurationRevision: number;
  onSelectProject: (id: string) => void; onAddWorkspaceDirectory?: () => Promise<string | null>;
}) {
  const [page, setPage] = useState<typeof pages[number]['id']>('feedback');
  const [accounts, setAccounts] = useState<ResearchAccount[]>([]);
  const [accountId, setAccountId] = useState('');
  const [addAccountOpen, setAddAccountOpen] = useState(false);
  const [accountName, setAccountName] = useState('');
  const [platform, setPlatform] = useState<NativePlatform>('xhs');
  const [accountDraft, setAccountDraft] = useState('');
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const [revision, setRevision] = useState(0);
  const [shopWorkspace, setShopWorkspace] = useState<{ projectId: string; value: ProductWorkspace } | null>(null);
  const [shopError, setShopError] = useState('');
  const current = useRef({ projectId, page });
  current.current = { projectId, page };
  const selectedAccount = accounts.find(value => value.id === accountId && value.projectId === projectId);
  const shopProjectId = productWorkspace?.projectId ?? '';
  const shopProject = productWorkspace?.bootstrap?.projects.find(value => value.id === shopProjectId && value.status !== 'missing');

  useEffect(() => {
    setAccounts([]); setAccountId(''); setAccountDraft(''); setError(''); setNotice('');
  }, [projectId]);

  useEffect(() => {
    if (!active || page !== 'account' || !projectId) return;
    let stopped = false;
    void socialResearchApi.accounts(projectId).then(value => { if (!stopped) setAccounts(value); })
      .catch(cause => { if (!stopped) setError(cause instanceof Error ? cause.message : '关注账号读取失败。'); });
    return () => { stopped = true; };
  }, [active, page, projectId, revision]);

  useEffect(() => {
    if (!active || page !== 'shop' || !shopProject) return;
    const controller = new AbortController();
    setShopError('');
    void xiaohongshuProductApi.workspace(shopProject.id, controller.signal).then(value => {
      if (!controller.signal.aborted) setShopWorkspace({ projectId: shopProject.id, value });
    }).catch(reason => {
      if (!controller.signal.aborted) setShopError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => controller.abort();
  }, [active, page, shopProject?.id, skillConfigurationRevision]);

  function refresh() { setRevision(value => value + 1); }
  function ownsRequest() { return current.current.projectId === projectId && current.current.page === page; }

  async function addAccount() {
    if (!projectId || pending) return;
    setPending(true); setError(''); setNotice('');
    try {
      const saved = await socialResearchApi.addAccount(projectId, { name: accountName, platform, url: accountDraft });
      if (!ownsRequest()) return;
      setAccounts(list => list.some(item => item.id === saved.id) ? list : [...list, saved]);
      setAccountId(saved.id); setAccountName(''); setAccountDraft(''); setAddAccountOpen(false);
    } catch (cause) {
      if (ownsRequest()) setError(cause instanceof Error ? cause.message : '账号添加未完成。');
    } finally { setPending(false); }
  }

  const shopData = shopWorkspace?.projectId === shopProject?.id ? shopWorkspace?.value : null;
  const shopBinding = shopData?.bindings?.ops;
  const chatPlaceholder = page === 'feedback'
    ? '告诉我需要更新哪些账号的后台数据、按脚本聚合或分析选题表现…'
    : '粘贴作品分享链接读取正文，或让 AI 刷新关注账号作品与整理选题…';

  return <div className="research-module">
    <nav className="research-nav" aria-label="运营数据">
      <h2 className="workbench-section-heading">运营数据</h2>
      <div className="research-nav__items">{pages.map(item => <button key={item.id} type="button" className={item.id === page ? 'is-active' : ''}
        aria-current={item.id === page ? 'page' : undefined} onClick={() => { setPage(item.id); setError(''); setNotice(''); }}>{item.label}</button>)}</div>
    </nav>
    <main className={page === 'account' ? 'research-main research-main--monitor' : 'research-main'}>
      <div className="research-page">
        {error && <p className="research-error" role="alert">{error}</p>}
        {notice && <p className="research-notice" role="status">{notice}</p>}
        {page === 'account' && !projectId && <p className="research-notice">资料空间正在准备，请稍后重试。</p>}
        {page === 'feedback' && !feedbackProjectId && <p className="research-notice">资料空间正在准备，请稍后重试。</p>}
        {page === 'feedback' && feedbackProjectId && <OperationsFeedbackPanel key={feedbackProjectId} projectId={feedbackProjectId} refreshToken={revision} />}
        {page === 'account' && <div className="research-workspace">
          <aside className="research-history research-monitor__rail" aria-label="关注账号">
            <div className="research-monitor__rail-head">
              <div className="research-monitor__rail-title">
                <span>关注账号</span>
                <small>{accounts.length}</small>
              </div>
              <button
                type="button"
                className={`research-monitor__add-btn${addAccountOpen ? ' is-open' : ''}`}
                aria-expanded={addAccountOpen}
                onClick={() => setAddAccountOpen(open => !open)}
              >
                {addAccountOpen ? '收起' : '＋ 添加'}
              </button>
            </div>
            {addAccountOpen && (
              <form className="research-form research-monitor__add-form" onSubmit={event => { event.preventDefault(); void addAccount(); }}>
                <label className="research-field">账号名称<input maxLength={80} value={accountName} onChange={event => setAccountName(event.target.value)} placeholder="填写平台显示的昵称" /></label>
                <WorkbenchSelect label="账号平台" value={platform} options={[{ value: 'xhs', label: '小红书' }, { value: 'douyin', label: '抖音' }]} onChange={value => setPlatform(value as NativePlatform)} />
                <label className="research-field">账号主页链接<textarea rows={2} value={accountDraft} onChange={event => setAccountDraft(event.target.value)} maxLength={8000} placeholder="粘贴小红书或抖音主页链接" /></label>
                <button type="submit" className="primary-button" disabled={!projectId || pending || !accountName.trim() || !accountDraft.trim()}>收集账号</button>
              </form>
            )}
            <div className="research-monitor__account-list">
              {accounts.length ? accounts.map(account => <button type="button" key={account.id} className={`research-monitor__account-item${account.id === accountId ? ' is-active' : ''}`}
                aria-pressed={account.id === accountId} onClick={() => setAccountId(account.id)}>
                <strong>{account.name}</strong><span>{account.platform === 'xhs' ? '小红书' : '抖音'}</span>
              </button>) : <p className="research-monitor__rail-empty">暂无关注账号</p>}
            </div>
          </aside>
          <div className="research-result-pane research-monitor">
            {active && selectedAccount ? <AuthorMonitorPanel key={JSON.stringify([projectId, selectedAccount.id])} account={selectedAccount} refreshToken={revision} /> :
              <div className="research-monitor__empty">
                <p className="research-monitor__empty-title">{accounts.length ? '选择左侧账号查看动态' : '尚未添加关注账号'}</p>
                <span>{accounts.length ? '可查看近 7 天作品与趋势；更新数据或分析单篇链接请在下方对话框处理' : '点击左上角「＋ 添加」登记关注账号，或直接在下方对话框粘贴作品链接分析'}</span>
              </div>}
          </div>
        </div>}
        {page === 'shop' && <>
          {!shopProject && <p className="research-notice">店铺数据工作区尚未准备，请刷新工作台。</p>}
          {shopError && <p className="research-error" role="alert">{shopError}</p>}
          {shopProject && <ShopOpsDashboardPanel projectId={shopProject.id} refreshToken={revision} />}
        </>}
      </div>
      {projectId && page !== 'shop' && <div className="research-conversation" aria-label="运营数据会话"><ConversationModule key={projectId} embedded active={active && page !== 'shop'}
        bootstrap={bootstrap} workspaceDirectories={workspaceDirectories} selectedProjectId={projectId}
        skillConfigurationRevision={skillConfigurationRevision} composerPlaceholder={chatPlaceholder}
        onTurnCompleted={refresh} onSelectProject={onSelectProject} onAddWorkspaceDirectory={onAddWorkspaceDirectory} /></div>}
      {page === 'shop' && shopProject && shopData?.nativeConversations && <div className="research-conversation" aria-label="店铺数据会话">
        <ConversationModule
          key={`shop-ops:${shopProject.id}`}
          bootstrap={productWorkspace?.bootstrap ?? null}
          workspaceDirectories={productWorkspace?.workspaceDirectories ?? []}
          selectedProjectId={shopProject.id}
          skillConfigurationRevision={skillConfigurationRevision}
          active={active && page === 'shop'}
          embedded
          productConversation={{ projectId: shopProject.id, task: 'ops', templates: [] }}
          composerPlaceholder="告诉我需要拉取哪些店铺的订单或千帆数据，拉完自动刷新上方看板…"
          onTurnCompleted={refresh}
          onSelectProject={onSelectProject}
          onAddWorkspaceDirectory={onAddWorkspaceDirectory}
        />
      </div>}
      {page === 'shop' && shopProject && shopData && !shopData.nativeConversations && shopBinding?.name && shopBinding.path && <div className="research-conversation" aria-label="店铺数据会话">
        <ConversationModule
          key={`shop-ops-web:${shopProject.id}`}
          bootstrap={productWorkspace?.bootstrap ?? null}
          workspaceDirectories={productWorkspace?.workspaceDirectories ?? []}
          selectedProjectId={shopProject.id}
          skillConfigurationRevision={skillConfigurationRevision}
          active={active && page === 'shop'}
          embedded
          reopenUnfinishedOnEntry
          pinnedSkill={shopBinding}
          composerPlaceholder="告诉我需要拉取哪些店铺的订单或千帆数据，拉完自动刷新上方看板…"
          onTurnCompleted={refresh}
          onSelectProject={onSelectProject}
          onAddWorkspaceDirectory={onAddWorkspaceDirectory}
        />
      </div>}
    </main>
  </div>;
}
