import { useEffect, useMemo, useState } from "react";
import { getCatalog } from "@core/skill-catalog-registry.js";
import type { ConversationWorkflow } from "@core/conversation-workflow.js";
import type { BootstrapState, WorkspaceDirectory } from "../../shared/contracts.js";
import { CONTENT_CREATION_TOOLS, type VisualKind } from "./ContentCreationModule.js";
import { TEXT_TOOLS, type TextToolKind } from "./TextToolsModule.js";
import { ConversationModule } from "./ConversationModule.js";
import { WorkbenchSelect } from "../WorkbenchSelect.js";
import { WorkbenchModal } from "../WorkbenchModal.js";
import type { ConversationTurnInput } from "@core/conversation-types.js";

export type WorkflowHistoryHandoff = { requestId: string; tool: VisualKind; cwd: string; text: string; dimensions?: Record<string, string>; aspectRatio?: string; attachments: NonNullable<ConversationTurnInput["attachments"]> };

export function NativeWorkflowModule({ kind, tool: selectedTool, bootstrap, workspaceDirectories, selectedProjectId, active, historyHandoff, onHistoryConsumed }: {
  kind: "visual" | "text"; tool: VisualKind | TextToolKind; bootstrap: BootstrapState | null;
  workspaceDirectories: WorkspaceDirectory[]; selectedProjectId: string; active: boolean;
  historyHandoff?: WorkflowHistoryHandoff | null; onHistoryConsumed?: () => void;
}) {
  const [startedTool, setStartedTool] = useState<VisualKind | TextToolKind | null>(null);
  const tool = historyHandoff?.tool ?? startedTool ?? selectedTool;
  const entry = kind === "visual" ? CONTENT_CREATION_TOOLS.find((entry) => entry.kind === tool) : TEXT_TOOLS.find((entry) => entry.kind === tool);
  const catalog = useMemo(() => kind === "visual" && entry && "skillName" in entry ? getCatalog(entry.skillName) : null, [kind, tool]);
  const [values, setValues] = useState<Record<string, Record<string, string>>>({});
  const [ratios, setRatios] = useState<Record<string, string>>({});
  const [newDraft, setNewDraft] = useState<{ requestId: string; cwd: string; text: string; attachments: NonNullable<ConversationTurnInput["attachments"]> } | null>(null);
  useEffect(() => {
    if (!historyHandoff) return;
    setStartedTool(null);
    setValues((current) => ({ ...current, [historyHandoff.tool]: historyHandoff.dimensions ?? {} }));
    if (historyHandoff.aspectRatio) setRatios((current) => ({ ...current, [historyHandoff.tool]: historyHandoff.aspectRatio! }));
  }, [historyHandoff?.requestId]);
  const [preview, setPreview] = useState<{ path: string; name: string } | null>(null);
  const dimensions = Object.fromEntries((catalog?.dimensions ?? []).filter((dimension) => !["count", "slides"].includes(dimension.key)).map((dimension) => [dimension.key, values[tool]?.[dimension.key] ?? dimension.default ?? dimension.options[0]?.value ?? ""]));
  const aspectRatio = catalog ? ratios[tool] ?? catalog.aspectRatios.find((ratio) => ratio.default)?.value ?? catalog.aspectRatios[0]?.value : undefined;
  const referenceDimension = catalog?.dimensions.find((dimension) => dimension.options.some((option) => option.previewUrl));
  const references = referenceDimension?.options.filter((option) => option.previewUrl) ?? [];
  const workflow: ConversationWorkflow = { kind, tool, title: entry?.name ?? "内容处理", dimensions: kind === "visual" ? dimensions : undefined, aspectRatio };
  function choose(key: string, value: string) { setValues((current) => ({ ...current, [tool]: { ...(current[tool] ?? {}), [key]: value } })); }
  if (!bootstrap?.managedCodex) return <section className="native-workflow__unavailable"><h2>{entry?.name}</h2><p>此会话入口需要图言内置 AI。请在桌面版连接账号后使用。</p></section>;
  return <div className={`native-workflow native-workflow--${kind}`}>
    {catalog && <aside className="native-workflow__settings" aria-label="做图样式与设置">
      <section><div className="native-workflow__references">
        {references.map((option) => <article key={option.value} className={dimensions[referenceDimension!.key] === option.value ? "is-selected" : ""}>
          <button type="button" aria-pressed={dimensions[referenceDimension!.key] === option.value} onClick={() => choose(referenceDimension!.key, option.value)}><img src={option.previewUrl} width="160" height="120" alt={`${option.label}版式示意`} loading="lazy"/><span>{option.label} · 版式示意</span></button>
          <button type="button" onClick={() => setPreview({ path: option.previewUrl!, name: `${option.label} · 版式示意` })}>查看大图</button>
        </article>)}
      </div></section>
      <section>{catalog.dimensions.filter((dimension) => !["count", "slides"].includes(dimension.key)).map((dimension) => <div className="native-workflow__field" key={dimension.key}>
        <label>{dimension.label}</label>{["composition", "treatment"].includes(dimension.key) ? <div className="native-workflow__options">{dimension.options.map((option) => <button type="button" key={option.value} aria-pressed={dimensions[dimension.key] === option.value} className={dimensions[dimension.key] === option.value ? "is-selected" : ""} onClick={() => choose(dimension.key, option.value)}>{option.label}</button>)}</div> : <WorkbenchSelect label={dimension.label} value={dimensions[dimension.key]!} options={dimension.options.map((option) => ({ value: option.value, label: option.label }))} onChange={(value) => choose(dimension.key, value)} />}
      </div>)}</section>
      <section><h3>画幅比例</h3><WorkbenchSelect label="画幅比例" value={aspectRatio ?? ""} options={catalog.aspectRatios.map((ratio) => ({ value: ratio.value, label: ratio.label }))} onChange={(value) => setRatios((current) => ({ ...current, [tool]: value }))} /></section>
    </aside>}
    <div className="native-workflow__conversation">
      {startedTool && <div className="native-workflow__continuation"><span>当前会话：{entry?.name}。后续处理要求可直接在消息中说明。</span><button type="button" onClick={() => { setStartedTool(null); const cwd = bootstrap.projects.find((project) => project.id === selectedProjectId)?.path ?? bootstrap.settings.projectRoot; if (cwd) setNewDraft({ requestId: crypto.randomUUID(), cwd, text: "", attachments: [] }); }}>新建创作</button></div>}
      <ConversationModule bootstrap={bootstrap} workspaceDirectories={workspaceDirectories} selectedProjectId={selectedProjectId} embedded workflow={workflow} active={active} onThreadChange={(id) => setStartedTool(id ? (current) => current ?? tool : null)} draftHandoff={historyHandoff ?? newDraft} onDraftHandoffConsumed={() => { if (historyHandoff) onHistoryConsumed?.(); setNewDraft(null); }} />
    </div>
    {preview && <WorkbenchModal label={preview.name} onClose={() => setPreview(null)}><div className="native-workflow__image-preview"><img src={preview.path} alt={preview.name}/></div></WorkbenchModal>}
  </div>;
}
