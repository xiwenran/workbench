import { useEffect, useRef, useState } from "react";
import { knowledgeApi, type KnowledgeWorkflowDocument, type KnowledgeWorkflowId, type KnowledgeWorkflowRule, type KnowledgeRuleCompanion } from "../../lib/knowledge-api.js";
import { KnowledgeLibraryBrowser } from "../KnowledgeLibraryBrowser.js";
import { KnowledgeIngestPanel, type KnowledgeIngestHandoff } from "../KnowledgeIngestPanel.js";
import { KnowledgeIntakePanel, type KnowledgeIntakeHandoff } from "../KnowledgeIntakePanel.js";
import { KnowledgeInitializePanel } from "../KnowledgeInitializePanel.js";
import { KnowledgeSavePanel, type KnowledgeSaveHandoff } from "../KnowledgeSavePanel.js";
import { conversationApi, type KnowledgePreparationHandoff } from "../../lib/conversation-api.js";
import { KnowledgePublicationPanel } from "../KnowledgePublicationPanel.js";
import { KnowledgeProfilePanel } from "../KnowledgeProfilePanel.js";
import { WorkbenchModal } from "../WorkbenchModal.js";

export function KnowledgeModule({ onOpenSettings, cwd = "", projectId = "", onPreparation, saveHandoff, onSaveHandoffConsumed, ingestHandoff, onIngestHandoffConsumed, intakeHandoff, onIntakeHandoffConsumed }: { onOpenSettings?: () => void; cwd?: string; projectId?: string; onPreparation?: (value: KnowledgePreparationHandoff) => void; saveHandoff?: KnowledgeSaveHandoff | null; onSaveHandoffConsumed?: (requestId: string) => void; ingestHandoff?: KnowledgeIngestHandoff | null; onIngestHandoffConsumed?: () => void; intakeHandoff?: KnowledgeIntakeHandoff | null; onIntakeHandoffConsumed?: () => void }) {
  const [intakeDraft, setIntakeDraft] = useState<KnowledgeSaveHandoff | null>(null);
  const [tab, setTab] = useState<"rules" | "read">("rules");
  const [rules, setRules] = useState<KnowledgeWorkflowRule[] | null>(null);
  const [companion, setCompanion] = useState<KnowledgeRuleCompanion | null>(null);
  const [document, setDocument] = useState<KnowledgeWorkflowDocument | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [maintenance, setMaintenance] = useState<"publication" | "profile" | null>(null);
  const [intents, setIntents] = useState<Partial<Record<KnowledgeWorkflowId, string>>>({});
  const requests = useRef<Partial<Record<KnowledgeWorkflowId, string>>>({});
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
    if (mounted.current) { setRules(result.rules); setCompanion(result.companion ?? null); setDocument(null); }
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
  async function prepare(rule: KnowledgeWorkflowRule) {
    if (rule.id !== "obsidian-capture" && rule.id !== "obsidian-intake" && rule.id !== "obsidian-wiki") return;
    const intent = intents[rule.id]?.trim();
    if (!intent || !onPreparation) return;
    if (!cwd) throw new Error("请先设置工作目录，再进入整理会话。");
    if (!companion?.readable) throw new Error(companion?.error || "写作规范不可用，请刷新规则来源。");
    const status = await knowledgeApi.status();
    if (!status.connection?.enabled || !status.health.ok) throw new Error(status.health.error || "尚未连接知识库，请先在设置中连接并授权目录。");
    if (!status.connection.readonly) throw new Error("知识准备需要只读知识库连接。");
    if (!rule.sha256) throw new Error("原规则版本未确认，请刷新规则来源。");
    const requestId = requests.current[rule.id] ?? crypto.randomUUID();
    requests.current[rule.id] = requestId;
    const result = await conversationApi.start({ cwd, mode: "knowledgePreparation", preparation: {
      requestId, workflowId: rule.id, connection: status.connection, rule: { sourcePath: rule.sourcePath, sha256: rule.sha256 }
    } });
    if (!result.link?.preparation) throw new Error("整理会话缺少只读准备信息，请重试。");
    if (mounted.current) onPreparation({ requestId, thread: result.thread, link: result.link, intent });
  }
  useEffect(() => {
    mounted.current = true; void load(list);
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => { setMaintenance(null); }, [projectId]);
  return <section aria-label="知识管理" className="studio-settings-main" style={{ flex: 1, minHeight: 0 }}>
    <header className="studio-settings-main__header"><h3>知识管理</h3></header>
    <div className="studio-settings-main__body">
      <div className="knowledge-library-panel__actions" role="tablist" aria-label="知识管理分区">
        <button className="ghost-button" role="tab" aria-selected={tab === "rules"} onClick={() => setTab("rules")}>规则与流程</button>
        <button className="ghost-button" role="tab" aria-selected={tab === "read"} onClick={() => setTab("read")}>搜索与阅读</button>
      </div>
      {tab === "rules" ? <section aria-label="知识规则与流程">
        <p>复用本机原规则，查看用途、来源与当前版本。读取规则仅展示内容，未执行其中的脚本。</p>
        <p className="muted">本地正文可先判断去向并保存为项目草稿；收件箱可审阅建议并逐条确认。网页抓取和主动发现尚未接入。</p>
        <KnowledgeIntakePanel key={`intake-${projectId}`} projectId={projectId} cwd={cwd} onPreparation={onPreparation} handoff={intakeHandoff} onHandoffConsumed={onIntakeHandoffConsumed} onContinueSave={setIntakeDraft} />
        <KnowledgeIngestPanel key={`ingest-${projectId}`} projectId={projectId} cwd={cwd} onPreparation={onPreparation} handoff={ingestHandoff} onHandoffConsumed={onIngestHandoffConsumed} />
        <KnowledgeSavePanel key={projectId} projectId={projectId} handoff={intakeDraft?.projectId === projectId ? intakeDraft : saveHandoff} onHandoffConsumed={(requestId) => { setIntakeDraft((value) => value?.requestId === requestId ? null : value); onSaveHandoffConsumed?.(requestId); }} />
        <KnowledgeInitializePanel />
        <div className="knowledge-library-panel__actions" aria-label="已有知识页维护">
          <button className="ghost-button" onClick={() => setMaintenance("publication")}>归档已发布文章</button>
          <button className="ghost-button" onClick={() => setMaintenance("profile")}>维护项目总览与任务看板</button>
        </div>
        <button className="ghost-button" disabled={busy} onClick={() => void load(list)}>刷新规则来源</button>
        {busy && <p role="status">正在读取规则…</p>}
        {error && <p role="alert">{error}</p>}
        {rules && <details aria-label="写作规范来源"><summary>{companion?.readable ? "写作规范可用" : "写作规范缺失或不可读取"}</summary>
          {companion && <><p className="native-skills-panel__path">{companion.sourcePath}</p><p className="muted">{companion.readable ? `SHA-256：${companion.sha256} · ${companion.bytes} 字节` : companion.error}</p></>}
        </details>}
        {rules?.map((rule) => <article className="native-skills-panel__card" key={rule.id}>
          <h4>{rule.name}</h4><p>{rule.purpose}</p>
          <p className="native-skills-panel__path">来源：{rule.sourcePath}</p>
          <p className="muted">{rule.readable ? `原规则可读取 · 版本摘要 ${rule.sha256?.slice(0, 12)} · ${rule.bytes} 字节` : `原规则不可读取：${rule.error}`} · {rule.id === "obsidian-lint" ? "基础只读巡检已接入，可在搜索与阅读中运行" : rule.id === "obsidian-wiki" ? "收件箱可进入只读准备会话，审阅建议后逐条确认" : rule.id === "obsidian-intake" ? "本地正文可准备分流报告；网页抓取尚未接入" : rule.id === "obsidian-capture" ? "只读准备，原流程尚未完整接入" : "流程执行待接入"}</p>
          <button className="ghost-button" disabled={busy || !rule.readable} onClick={() => void load(() => read(rule.id))} aria-label={`查看原规则 ${rule.name}`}>查看原规则</button>
          {onPreparation && ["obsidian-capture", "obsidian-intake", "obsidian-wiki"].includes(rule.id) && <div>
            <textarea aria-label={`整理意图 ${rule.name}`} rows={3} value={intents[rule.id] ?? ""} placeholder="描述要整理的内容或需要确认的去向…" disabled={busy} onChange={(event) => { requests.current[rule.id] = undefined; setIntents((current) => ({ ...current, [rule.id]: event.target.value })); }} />
            <button className="ghost-button" disabled={busy || !rule.readable || !companion?.readable || !intents[rule.id]?.trim()} onClick={() => void load(() => prepare(rule))} aria-label={`进入整理会话 ${rule.name}`}>进入整理会话</button>
          </div>}
        </article>)}
        {document && <article className="knowledge-library-panel__preview" aria-label="原规则只读预览"><h4>{document.name}</h4><p className="muted">{document.sourcePath} · SHA-256：{document.sha256} · 只读</p><pre><code>{document.content}</code></pre></article>}
      </section> : <KnowledgeLibraryBrowser onOpenSettings={onOpenSettings} />}
    </div>
    {maintenance && <WorkbenchModal label={maintenance === "publication" ? "归档已发布文章" : "维护项目总览与任务看板"} onClose={() => setMaintenance(null)}>
      {maintenance === "publication" ? <KnowledgePublicationPanel key={`publication-${projectId}`} projectId={projectId} /> : <KnowledgeProfilePanel key={`profile-${projectId}`} projectId={projectId} />}
    </WorkbenchModal>}
  </section>;
}
