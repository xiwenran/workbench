import { useEffect, useRef, useState } from "react";
import { knowledgeApi, type KnowledgeWorkflowDocument, type KnowledgeWorkflowId, type KnowledgeWorkflowRule } from "../../lib/knowledge-api.js";
import { KnowledgeLibraryBrowser } from "../KnowledgeLibraryBrowser.js";
import { KnowledgeInitializePanel } from "../KnowledgeInitializePanel.js";

export function KnowledgeModule({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const [tab, setTab] = useState<"rules" | "read">("rules");
  const [rules, setRules] = useState<KnowledgeWorkflowRule[] | null>(null);
  const [document, setDocument] = useState<KnowledgeWorkflowDocument | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  const lock = useRef(false);
  async function load(operation: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError("");
    try { await operation(); }
    catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  }
  async function list() {
    const result = await knowledgeApi.workflowRules();
    if (mounted.current) { setRules(result.rules); setDocument(null); }
  }
  async function read(id: KnowledgeWorkflowId) {
    setDocument(null);
    const result = await knowledgeApi.workflowRule(id);
    if (mounted.current) {
      setDocument(result);
      const { content: _, ...metadata } = result;
      setRules((current) => current?.map((rule) => rule.id === id ? metadata : rule) ?? null);
    }
  }
  useEffect(() => {
    mounted.current = true; void load(list);
    return () => { mounted.current = false; };
  }, []);
  return <section aria-label="知识管理" className="studio-settings-main" style={{ flex: 1, minHeight: 0 }}>
    <header className="studio-settings-main__header"><h3>知识管理</h3></header>
    <div className="studio-settings-main__body">
      <div className="knowledge-library-panel__actions" role="tablist" aria-label="知识管理分区">
        <button className="ghost-button" role="tab" aria-selected={tab === "rules"} onClick={() => setTab("rules")}>规则与流程</button>
        <button className="ghost-button" role="tab" aria-selected={tab === "read"} onClick={() => setTab("read")}>搜索与阅读</button>
      </div>
      {tab === "rules" ? <section aria-label="知识规则与流程">
        <p>复用本机原规则，查看用途、来源与当前版本。读取规则仅展示内容，未执行其中的脚本。</p>
        <p className="muted">可预览并创建新的基础知识库，在授权目录内搜索、阅读与执行基础只读巡检。资料入库、沉淀和主动发现仍待接入。</p>
        <KnowledgeInitializePanel />
        <button className="ghost-button" disabled={busy} onClick={() => void load(list)}>刷新规则来源</button>
        {busy && <p role="status">正在读取规则…</p>}
        {error && <p role="alert">规则读取失败：{error}</p>}
        {rules?.map((rule) => <article className="native-skills-panel__card" key={rule.id}>
          <h4>{rule.name}</h4><p>{rule.purpose}</p>
          <p className="native-skills-panel__path">来源：{rule.sourcePath}</p>
          <p className="muted">{rule.readable ? `原规则可读取 · 版本摘要 ${rule.sha256?.slice(0, 12)} · ${rule.bytes} 字节` : `原规则不可读取：${rule.error}`} · {rule.id === "obsidian-lint" ? "基础只读巡检已接入，可在搜索与阅读中运行" : "流程执行待接入"}</p>
          <button className="ghost-button" disabled={busy || !rule.readable} onClick={() => void load(() => read(rule.id))} aria-label={`查看原规则 ${rule.name}`}>查看原规则</button>
        </article>)}
        {document && <article className="knowledge-library-panel__preview" aria-label="原规则只读预览"><h4>{document.name}</h4><p className="muted">{document.sourcePath} · SHA-256：{document.sha256} · 只读</p><pre><code>{document.content}</code></pre></article>}
      </section> : <KnowledgeLibraryBrowser onOpenSettings={onOpenSettings} />}
    </div>
  </section>;
}
