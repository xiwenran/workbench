import { useEffect, useId, useState } from 'react';
import type { ProjectRecord } from '@core/types.js';
import type { BootstrapState, WorkspaceDirectory } from '../../shared/contracts.js';
import { xiaohongshuProductApi, type ProductWorkspace } from '../../lib/xiaohongshu-product-api.js';
import { ConversationModule } from './ConversationModule.js';
import { ModuleAiDrawer, ModuleAiDrawerTrigger } from '../ModuleAiDrawer.js';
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
  const [aiOpen, setAiOpen] = useState(false);
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const [shopWorkspace, setShopWorkspace] = useState<{ projectId: string; value: ProductWorkspace } | null>(null);
  const [shopError, setShopError] = useState('');
  const drawerId = useId();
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

  const hasAssistant = Boolean(
    (projectId && page !== 'shop') ||
    (page === 'shop' && shopProject && (shopData?.nativeConversations || (shopData && !shopData.nativeConversations && shopBinding?.name && shopBinding.path)))
  );

  const assistantTitle = page === 'shop' ? '店铺数据 · AI 助手' : page === 'radar' ? '选题监控 · AI 助手' : '账号数据 · AI 助手';

  const assistantNode = <>
    {projectId && page !== 'shop' && <div className="research-conversation" aria-label="运营数据会话"><ConversationModule key={projectId} embedded active={active && page !== 'shop' && aiOpen}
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
        active={active && page === 'shop' && aiOpen}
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
        active={active && page === 'shop' && aiOpen}
        embedded
        reopenUnfinishedOnEntry
        pinnedSkill={shopBinding}
        composerPlaceholder="告诉我需要拉取哪些店铺的订单或千帆数据，拉完自动刷新上方看板…"
        onTurnCompleted={refresh}
        onSelectProject={onSelectProject}
        onAddWorkspaceDirectory={onAddWorkspaceDirectory}
      />
    </div>}
  </>;

  return <div className="research-module">
    <header className="research-topbar">
      <nav className="research-nav__items research-topbar__tabs" aria-label="运营数据">
        {pages.map(item => <button key={item.id} type="button" className={item.id === page ? 'is-active' : ''}
          aria-current={item.id === page ? 'page' : undefined} onClick={() => { setPage(item.id); setError(''); setNotice(''); }}>{item.label}</button>)}
      </nav>
      <div className="research-topbar__actions">
        {hasAssistant && <ModuleAiDrawerTrigger open={aiOpen} controls={drawerId} onToggle={() => setAiOpen(value => !value)} />}
      </div>
    </header>
    <ModuleAiDrawer
      open={aiOpen && hasAssistant}
      onClose={() => setAiOpen(false)}
      onToggle={hasAssistant ? () => setAiOpen(value => !value) : undefined}
      active={active}
      title={assistantTitle}
      drawerId={drawerId}
      drawerLabel={page === 'shop' ? '店铺数据会话' : '运营数据会话'}
      widthKey="tuyan.ui.researchDrawerWidth"
      assistant={assistantNode}
    >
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
      </main>
    </ModuleAiDrawer>
  </div>;
}
