import { useState } from 'react';
import type { BootstrapState } from '../../shared/contracts.js';
import { OperationsFeedbackPanel } from '../OperationsFeedbackPanel.js';
import { ShopOpsDashboardPanel } from '../ShopOpsDashboardPanel.js';
import { TopicRadarDashboardPanel } from '../TopicRadarDashboardPanel.js';

const pages = [
  { id: 'feedback', label: '账号数据' },
  { id: 'shop', label: '店铺数据' },
  { id: 'radar', label: '选题参考' }
] as const;

export interface ShopOpsWorkspaceContext {
  bootstrap: BootstrapState | null;
  projectId: string;
}

export function SocialResearchModule({ feedbackProjectId, productWorkspace }: {
  active?: boolean;
  feedbackProjectId?: string;
  productWorkspace?: ShopOpsWorkspaceContext;
}) {
  const [page, setPage] = useState<typeof pages[number]['id']>('feedback');
  const shopProjectId = productWorkspace?.projectId ?? '';
  const shopProject = productWorkspace?.bootstrap?.projects.find(value => value.id === shopProjectId && value.status !== 'missing');

  return <div className="research-module">
    <header className="research-topbar">
      <nav className="research-nav__items research-topbar__tabs" aria-label="运营数据">
        {pages.map(item => <button key={item.id} type="button" className={item.id === page ? 'is-active' : ''}
          aria-current={item.id === page ? 'page' : undefined} onClick={() => setPage(item.id)}>{item.label}</button>)}
      </nav>
    </header>
    <main className="research-main">
      <div className="research-page">
        {page === 'feedback' && !feedbackProjectId && <p className="research-notice">资料空间正在准备，请稍后重试。</p>}
        {page === 'feedback' && feedbackProjectId && <OperationsFeedbackPanel key={feedbackProjectId} projectId={feedbackProjectId} refreshToken={0} />}
        {page === 'radar' && <TopicRadarDashboardPanel refreshToken={0} />}
        {page === 'shop' && <>
          {!shopProject && <p className="research-notice">店铺数据工作区尚未准备，请刷新工作台。</p>}
          {shopProject && <ShopOpsDashboardPanel projectId={shopProject.id} refreshToken={0} />}
        </>}
      </div>
    </main>
  </div>;
}
