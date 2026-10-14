import { useState } from "react";
import { KnowledgeLibraryPanel } from "./KnowledgeLibraryPanel.js";
import { KnowledgeInitializePanel } from "./KnowledgeInitializePanel.js";
import { LarkConnectionPanel } from "./LarkConnectionPanel.js";
import { WorkbenchModal } from "./WorkbenchModal.js";
export function KnowledgeSettings() {
  const [source, setSource] = useState<"obsidian" | "feishu">("obsidian");
  const [dialog, setDialog] = useState<"connect" | "create" | null>(null);
  return <div className="knowledge-settings settings-page-stack">
    <div className="knowledge-settings__tabs" role="tablist" aria-label="知识库来源"><button role="tab" aria-selected={source === "obsidian"} onClick={() => setSource("obsidian")}>Obsidian 知识库</button><button role="tab" aria-selected={source === "feishu"} onClick={() => setSource("feishu")}>飞书知识库</button></div>
    {source === "obsidian" ? <section className="settings-service-card"><h4>Obsidian 知识库</h4><p>连接本地知识库，在允许的文件夹中搜索与阅读。当前连接只读。</p><div className="settings-service-actions"><button className="primary-button" onClick={() => setDialog("connect")}>连接已有知识库</button><button className="ghost-button" onClick={() => setDialog("create")}>新建知识库</button></div></section> : <LarkConnectionPanel />}
    {dialog && <WorkbenchModal label={dialog === "connect" ? "连接已有知识库" : "新建知识库"} onClose={() => setDialog(null)}>{dialog === "connect" ? <KnowledgeLibraryPanel /> : <KnowledgeInitializePanel />}</WorkbenchModal>}
  </div>;
}
