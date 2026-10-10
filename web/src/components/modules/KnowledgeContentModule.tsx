export function KnowledgeContentModule({ onSettings }: { onSettings: () => void }) {
  return <div className="studio-settings-shell"><nav className="studio-settings-nav" aria-label="知识管理"><h2 className="workbench-section-heading">知识管理</h2><button type="button" className="studio-settings-nav__item is-active" aria-current="page">知识库内容</button></nav><main className="studio-settings-main"><header className="studio-settings-main__header"><h2>知识库内容</h2></header><div className="knowledge-content-body"><section className="knowledge-content-empty">
    <svg className="knowledge-content-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M12 5v15M3 4c4-1 6 0 9 1 3-1 5-2 9-1v15c-4-1-6 0-9 1-3-1-5-2-9-1Z" /></svg>
    <h3>知识库内容阅读</h3><p>查看飞书与 Obsidian 知识库的内容。</p><span className="knowledge-content-badge">后续开放</span><p>先在设置中连接知识库并配置保存规则。</p><details><summary>阅读方式</summary><p>Obsidian 以 Markdown 转换的 HTML 展示；飞书按文档结构展示。</p></details><button type="button" className="ghost-button" onClick={onSettings}>知识库设置</button>
  </section></div></main></div>;
}
