import { useEffect, useMemo, useRef, useState } from "react";
import { WorkbenchSelect } from "../WorkbenchSelect.js";
import { getCatalog } from "@core/skill-catalog-registry.js";
import type { ConversationWorkflow } from "@core/conversation-workflow.js";
import type { BootstrapState, WorkspaceDirectory } from "../../shared/contracts.js";
import { CONTENT_CREATION_TOOLS, type VisualKind } from "./ContentCreationModule.js";
import { TEXT_TOOLS, type TextToolKind } from "./TextToolsModule.js";
import { ConversationModule } from "./ConversationModule.js";
import { WorkbenchModal } from "../WorkbenchModal.js";
import type { ConversationTurnInput } from "@core/conversation-types.js";

function ReferenceImage({ url, name, onChoose, selected, caption, details }: { url: string; name: string; onChoose?: () => void; selected?: boolean; caption?: string; details?: { name: string; pages: number; description?: string } }) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => { setFailed(false); setAttempt(0); }, [url]);
  const picture = failed ? <span className="native-workflow__image-error">图片加载失败</span> : <img key={`${url}-${attempt}`} src={attempt ? `${url}?retry=${attempt}` : url} alt={name} loading="lazy" onError={() => setFailed(true)} />;
  const content = <>{details ? <><span className="native-workflow__thumbnail">{picture}</span><span className="native-workflow__reference-details"><span className="native-workflow__reference-heading"><span className="native-workflow__reference-name">{details.name}</span><span className="native-workflow__page-count">{details.pages} 页</span></span>{details.description && <span className="native-workflow__reference-description">{details.description}</span>}</span></> : picture}{caption && <span>{caption}{selected && <span className="native-workflow__selected-mark" aria-hidden="true"> ✓</span>}</span>}</>;
  return <>{onChoose ? <button type="button" className="native-workflow__style-choice" aria-pressed={selected} onClick={onChoose}>{content}</button> : content}{failed && <div className="native-workflow__image-error-retry"><button type="button" onClick={() => { setFailed(false); setAttempt((value) => value + 1); }}>重试</button></div>}</>;
}

export type WorkflowHistoryHandoff = { requestId: string; tool: VisualKind; cwd: string; text: string; dimensions?: Record<string, string>; aspectRatio?: string; attachments: NonNullable<ConversationTurnInput["attachments"]> };

export function NativeWorkflowModule({ kind, tool: selectedTool, bootstrap, workspaceDirectories, selectedProjectId, active, historyHandoff, onHistoryConsumed, toolOptions, onToolChange }: {
  kind: "visual" | "text"; tool: VisualKind | TextToolKind; bootstrap: BootstrapState | null;
  toolOptions?: { value: string; label: string }[]; onToolChange?: (value: string) => void;
  workspaceDirectories: WorkspaceDirectory[]; selectedProjectId: string; active: boolean;
  historyHandoff?: WorkflowHistoryHandoff | null; onHistoryConsumed?: () => void;
}) {
  const [startedTool, setStartedTool] = useState<VisualKind | TextToolKind | null>(null);
  const tool = historyHandoff?.tool ?? startedTool ?? selectedTool;
  const entry = kind === "visual" ? CONTENT_CREATION_TOOLS.find((entry) => entry.kind === tool) : TEXT_TOOLS.find((entry) => entry.kind === tool);
  const catalog = useMemo(() => kind === "visual" && entry && "skillName" in entry ? getCatalog(entry.skillName) : null, [kind, tool]);
  const [values, setValues] = useState<Record<string, Record<string, string>>>({});
  const [ratios, setRatios] = useState<Record<string, string>>({});
  const [newDraft, setNewDraft] = useState<{ requestId: string; cwd: string; text: string; attachments: NonNullable<ConversationTurnInput["attachments"]>; preserveExistingDraft?: boolean } | null>(null);
  useEffect(() => {
    if (!historyHandoff) return;
    setStartedTool(null);
    setValues((current) => ({ ...current, [historyHandoff.tool]: historyHandoff.dimensions ?? {} }));
    if (historyHandoff.aspectRatio) setRatios((current) => ({ ...current, [historyHandoff.tool]: historyHandoff.aspectRatio! }));
  }, [historyHandoff?.requestId]);
  const [preview, setPreview] = useState<{ name: string; pages: Array<{ url: string; label: string }>; index: number } | null>(null);
  const previousTool = useRef(selectedTool);
  useEffect(() => {
    if (previousTool.current === selectedTool) return;
    previousTool.current = selectedTool;
    if (startedTool && !historyHandoff) {
      const cwd = bootstrap?.projects.find((project) => project.id === selectedProjectId)?.path ?? bootstrap?.settings.projectRoot;
      if (cwd) setNewDraft({ requestId: crypto.randomUUID(), cwd, text: "", attachments: [], preserveExistingDraft: true });
    }
    setStartedTool(null);
    setPreview(null);
  }, [selectedTool, startedTool, historyHandoff, bootstrap, selectedProjectId]);
  const dimensions = Object.fromEntries((catalog?.dimensions ?? []).filter((dimension) => ["style", "density"].includes(dimension.key)).map((dimension) => [dimension.key, dimension.options.some((option) => option.value === values[tool]?.[dimension.key]) ? values[tool]![dimension.key]! : dimension.default ?? dimension.options[0]?.value ?? ""]));
  const aspectRatio = catalog ? ratios[tool] ?? catalog.aspectRatios.find((ratio) => ratio.default)?.value ?? catalog.aspectRatios[0]?.value : undefined;
  const referenceDimension = catalog?.dimensions.find((dimension) => dimension.options.some((option) => option.previewUrl));
  const references = referenceDimension?.options.filter((option) => option.previewUrl) ?? [];
  const densityDimension = catalog?.dimensions.find((dimension) => dimension.key === "density");
  const workflow: ConversationWorkflow = { kind, tool, title: entry?.name ?? "内容处理", dimensions: kind === "visual" ? dimensions : undefined, aspectRatio };
  function choose(key: string, value: string) { setValues((current) => ({ ...current, [tool]: { ...(current[tool] ?? {}), [key]: value } })); }
  if (!bootstrap?.managedCodex) return <section className="native-workflow__unavailable"><h2>{entry?.name}</h2><p>此会话入口需要工作台内置 AI。请在桌面版连接账号后使用。</p></section>;
  return <div className={`native-workflow native-workflow--${kind}`}>
    {catalog && <aside className="native-workflow__settings" aria-label="做图样式与设置">
      <section className="native-workflow__styles" aria-label="风格参考"><h3 className="native-workflow__reference-title">风格参考</h3><div className="native-workflow__references">
        {references.map((option) => {
          const selected = dimensions[referenceDimension!.key] === option.value;
          return <article key={option.value} className={selected ? "is-selected" : ""}>
            <ReferenceImage url={option.previewUrl!} name={`${option.label}风格参考`} details={{ name: option.label, pages: option.previewPages?.length ?? 1, description: selected ? option.description : option.description?.split(/[；。]/, 1)[0] }} selected={selected} onChoose={() => choose(referenceDimension!.key, option.value)} />
            <button type="button" className="native-workflow__reference-preview" onClick={() => setPreview({ pages: option.previewPages ?? [{ url: option.previewUrl!, label: "完整成图" }], index: 0, name: `${option.label} · 风格参考` })}>{option.previewPages ? "查看整套" : "查看大图"}</button>
          </article>;
        })}
      </div></section>
      <section className="native-workflow__controls" aria-label="做图设置"><h3 className="native-workflow__settings-title">做图设置</h3>{toolOptions && onToolChange && <div className="native-workflow__purpose"><span>用途</span><WorkbenchSelect label="用途" value={selectedTool} options={toolOptions} onChange={onToolChange} /></div>}<div className={`native-workflow__ratios native-workflow__ratios--${catalog.aspectRatios.length > 4 ? "three" : "two"}`} role="group" aria-label="画幅比例"><span>画幅</span>{catalog.aspectRatios.map((ratio) => <button key={ratio.value} type="button" aria-pressed={aspectRatio === ratio.value} title={ratio.label} onClick={() => setRatios((current) => ({ ...current, [tool]: ratio.value }))}>{ratio.value}</button>)}</div>
      {densityDimension && <div className="native-workflow__ratios native-workflow__ratios--density" role="group" aria-label="内容密度"><span>内容密度</span>{densityDimension.options.map((option) => <button key={option.value} type="button" aria-pressed={dimensions.density === option.value} title={option.description} onClick={() => choose("density", option.value)}>{option.label}</button>)}</div>}</section>
    </aside>}
    <div className="native-workflow__conversation">
      {startedTool && <div className="native-workflow__continuation"><span>当前会话：{entry?.name}。后续处理要求可直接在消息中说明。</span><button type="button" onClick={() => { setStartedTool(null); const cwd = bootstrap.projects.find((project) => project.id === selectedProjectId)?.path ?? bootstrap.settings.projectRoot; if (cwd) setNewDraft({ requestId: crypto.randomUUID(), cwd, text: "", attachments: [] }); }}>新建创作</button></div>}
      <ConversationModule bootstrap={bootstrap} workspaceDirectories={workspaceDirectories} selectedProjectId={selectedProjectId} embedded workflow={workflow} active={active} onThreadChange={(id) => setStartedTool(id ? (current) => current ?? tool : null)} draftHandoff={historyHandoff ?? newDraft} onDraftHandoffConsumed={() => { if (historyHandoff) onHistoryConsumed?.(); setNewDraft(null); }} />
    </div>
    {preview && <WorkbenchModal label={preview.name} onClose={() => setPreview(null)}>
      <div className={`native-workflow__image-preview${preview.pages.length > 1 ? " native-workflow__image-preview--set" : ""}`}>
        <div className="native-workflow__preview-main">
          <div className="native-workflow__preview-picture"><ReferenceImage url={preview.pages[preview.index]!.url} name={`${preview.name} · ${preview.pages[preview.index]!.label}`} /></div>
          {preview.pages.length > 1 && <div className="native-workflow__preview-controls"><button type="button" disabled={preview.index === 0} onClick={() => setPreview({ ...preview, index: preview.index - 1 })}>上一页</button><span>{preview.index + 1} / {preview.pages.length} · {preview.pages[preview.index]!.label}</span><button type="button" disabled={preview.index === preview.pages.length - 1} onClick={() => setPreview({ ...preview, index: preview.index + 1 })}>下一页</button></div>}
        </div>
        {preview.pages.length > 1 && <div className="native-workflow__preview-pages">{preview.pages.map((page, index) => <div key={page.url} className={preview.index === index ? "is-selected" : ""}><ReferenceImage url={page.url} name={page.label} caption={page.label} selected={preview.index === index} onChoose={() => setPreview({ ...preview, index })} /></div>)}</div>}
      </div>
    </WorkbenchModal>}
  </div>;
}
