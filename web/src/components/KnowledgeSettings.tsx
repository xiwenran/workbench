import { useEffect, useState } from "react";
import { KnowledgeLibraryPanel } from "./KnowledgeLibraryPanel.js";
import { KnowledgeInitializePanel } from "./KnowledgeInitializePanel.js";
import { LarkConnectionPanel } from "./LarkConnectionPanel.js";
import { EchoRulePanel } from "./EchoRulePanel.js";
import { knowledgeApi } from "../lib/knowledge-api.js";
import { WorkbenchModal } from "./WorkbenchModal.js";
import { SettingsActions, SettingsCard, SettingsRow } from "./SettingsKit.js";
const registryApi = { list: knowledgeApi.libraries, register: knowledgeApi.registerLibrary, activate: knowledgeApi.activateLibrary, remove: knowledgeApi.removeLibrary };
type Registry = Awaited<ReturnType<typeof knowledgeApi.libraries>>;

export function KnowledgeSettings() {
  const [tab, setTab] = useState<"connect" | "scope" | "rules">("connect");
  const [source, setSource] = useState<"obsidian" | "feishu">("obsidian");
  const [dialog, setDialog] = useState<"connect" | "create" | null>(null);
  const [registry, setRegistry] = useState<Registry | null>(null);
  const [loadError, setLoadError] = useState("");
  useEffect(() => { if (dialog) return; let active = true; void knowledgeApi.libraries().then(value => { if (active) { setRegistry(value); setLoadError(""); } }).catch(() => { if (active) setLoadError("知识库登记读取失败，请稍后重试。"); }); return () => { active = false; }; }, [dialog]);
  const libraries = registry?.libraries ?? [];
  return <div className="knowledge-settings settings-page-stack">
    <div className="studio-settings-tabs" role="tablist" aria-label="知识库设置">{([["connect", "连接"], ["scope", "授权范围"], ["rules", "规则来源"]] as const).map(([value, label]) => <button key={value} type="button" role="tab" aria-selected={tab === value} className={tab === value ? "is-active" : ""} onClick={() => setTab(value)}>{label}</button>)}</div>
    {tab === "connect" && <>
      <div className="zf-seg knowledge-settings__source" role="tablist" aria-label="知识库来源"><button type="button" role="tab" aria-pressed={source === "obsidian"} aria-selected={source === "obsidian"} onClick={() => setSource("obsidian")}>Obsidian 知识库</button><button type="button" role="tab" aria-pressed={source === "feishu"} aria-selected={source === "feishu"} onClick={() => setSource("feishu")}>飞书知识库</button></div>
      {source === "obsidian" ? <SettingsCard title="Obsidian 知识库">
        {libraries.map((library) => {
          const rootLabel = typeof library.root === "string" && library.root ? library.root : (library as { name?: string }).name || library.id || "知识库";
          const shortName = rootLabel.split(/[\\/]/).filter(Boolean).at(-1) ?? rootLabel;
          return <SettingsRow key={library.id ?? rootLabel} label={shortName}><span className="sc-row__value" title={rootLabel}>{rootLabel}</span>{library.id && library.id === registry?.activeId && <span className="zf-tag is-ok">当前</span>}</SettingsRow>;
        })}
        {registry && !libraries.length && <SettingsRow label="已登记"><span className="sc-row__value">尚未登记</span></SettingsRow>}
        {loadError && <p className="sc__alert" role="alert">{loadError}</p>}
        <SettingsActions><button className="primary-button" onClick={() => setDialog("connect")}>连接已有知识库</button><button className="ghost-button" onClick={() => setDialog("create")}>新建知识库</button></SettingsActions>
      </SettingsCard> : <LarkConnectionPanel />}
    </>}
    {tab === "scope" && <KnowledgeLibraryPanel registryApi={registryApi} />}
    {tab === "rules" && <EchoRulePanel />}
    {dialog && <WorkbenchModal label={dialog === "connect" ? "连接已有知识库" : "新建知识库"} onClose={() => setDialog(null)}>{dialog === "connect" ? <KnowledgeLibraryPanel registryApi={registryApi} /> : <KnowledgeInitializePanel />}</WorkbenchModal>}
  </div>;
}
