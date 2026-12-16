import { useEffect, useState } from 'react';
import type { ProjectRecord } from '@core/types.js';
import type { BootstrapState, WorkspaceDirectory } from '../../shared/contracts.js';
import { xiaohongshuProductApi, type ProductWorkspace } from '../../lib/xiaohongshu-product-api.js';
import { ConversationModule } from './ConversationModule.js';
import { OperationsFeedbackPanel } from '../OperationsFeedbackPanel.js';
import { ShopOpsDashboardPanel } from '../ShopOpsDashboardPanel.js';
import { TopicRadarDashboardPanel } from '../TopicRadarDashboardPanel.js';

const pages = [
  { id: 'feedback', label: '账号数据' },
  { id: 'shop', label: '店铺数据' },
  { id: 'radar', label: '选题监控' }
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
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const [shopWorkspace, setShopWorkspace] = useState<{ projectId: string; value: ProductWorkspace } | null>(null);
  const [shopError, setShopError] = useState('');
  const shopProjectId = productWorkspace?.projectId ?? '';
  const shopProject = productWorkspace?.bootstrap?.projects.find(value => value.id === shopProjectId && value.status !== 'missing');

  useEffect(() => {
    setError(''); setNotice('');
  }, [projectId]);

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

  const shopData = shopWorkspace?.projectId === shopProject?.id ? shopWorkspace?.value : null;
  const shopBinding = shopData?.bindings?.ops;
  const chatPlaceholder = page === 'feedback'
    ? '告诉我需要更新哪些账号的后台数据、按脚本聚合或分析选题表现…'
    : '基于上方选题监控数据挑 3 个今天能拍的题、按赛道对比或补充词表…';

  return <div className="research-module">
    <nav className="research-nav" aria-label="运营数据">
      <h2 className="workbench-section-heading">运营数据</h2>
      <div className="research-nav__items">{pages.map(item => <button key={item.id} type="button" className={item.id === page ? 'is-active' : ''}
        aria-current={item.id === page ? 'page' : undefined} onClick={() => { setPage(item.id); setError(''); setNotice(''); }}>{item.label}</button>)}</div>
    </nav>
    <main className="research-main">
      <div className="research-page">
        {error && <p className="research-error" role="alert">{error}</p>}
        {notice && <p className="research-notice" role="status">{notice}</p>}
        {page === 'feedback' && !feedbackProjectId && <p className="research-notice">资料空间正在准备，请稍后重试。</p>}
        {page === 'feedback' && feedbackProjectId && <OperationsFeedbackPanel key={feedbackProjectId} projectId={feedbackProjectId} refreshToken={revision} />}
        {page === 'radar' && <TopicRadarDashboardPanel refreshToken={revision} />}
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
