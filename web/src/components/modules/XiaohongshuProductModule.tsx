import { useEffect, useState } from "react";
import type { BootstrapState, WorkspaceDirectory } from "../../shared/contracts.js";
import { xiaohongshuProductApi, type ProductEntry, type ProductWorkspace, type ProductTemplate } from "../../lib/xiaohongshu-product-api.js";
import { ConversationModule } from "./ConversationModule.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import { ImagePreview } from "../ImagePreview.js";

const entries: Array<{ id: ProductEntry; label: string; placeholder: string }> = [
  { id: "templates", label: "模板生成", placeholder: "描述要制作的商品图片，或添加参考图…" },
  { id: "drive", label: "网盘资料", placeholder: "告诉我需要上传、整理或分享哪些资料…" },
  { id: "upload", label: "商品上传", placeholder: "发送商品资料，告诉我要上传或修改的内容…" },
  { id: "ops", label: "店铺数据", placeholder: "告诉我需要拉取哪些店铺的订单或千帆数据，或整理店铺商品分类…" }
];
export function createTemplateDraft(outputDirectory: string): string {
  return `我要创建一个可复用的商品图片模板。我会通过附件添加参考图，并补充风格和版式要求。请结合参考确认模板需求，在会话中展示真实图片结果，支持继续修改。确认后将模板保存在商品模板库并登记，商品图片默认保存到${outputDirectory}/商品名/批次/，按主图、详情图、规格图分类。`;
}

export function XiaohongshuProductModule({ bootstrap, workspaceDirectories, selectedProjectId, skillConfigurationRevision, active = true, onSelectProject, onAddWorkspaceDirectory, onOpenSettings }: {
  bootstrap: BootstrapState | null;
  workspaceDirectories: WorkspaceDirectory[];
  selectedProjectId: string;
  skillConfigurationRevision?: number;
  active?: boolean;
  onSelectProject: (id: string) => void;
  onAddWorkspaceDirectory?: () => Promise<string | null>;
  onOpenSettings: () => void;
}) {
  const [entry, setEntry] = useState<ProductEntry>("templates");
  const [visited, setVisited] = useState<ProductEntry[]>(["templates"]);
  const [workspace, setWorkspace] = useState<{ projectId: string; value: ProductWorkspace } | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [preview, setPreview] = useState<ProductTemplate | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ id: string; name: string } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [insert, setInsert] = useState<{ requestId: string; text: string } | null>(null);
  const project = bootstrap?.projects.find(value => value.id === selectedProjectId && value.status !== "missing");
  useEffect(() => {
    const controller = new AbortController(); setWorkspace(null); setError(""); setInsert(null); setPreview(null);
    if (project) void xiaohongshuProductApi.workspace(project.id, controller.signal).then(value => {
      if (!controller.signal.aborted) {
        setWorkspace({ projectId: project.id, value });
        setSelected(previous => previous.filter(id => value.templates.some(item => item.id === id)));
      }
    }).catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => controller.abort();
  }, [project?.id, revision, skillConfigurationRevision]);
  const data = workspace?.projectId === project?.id ? workspace?.value : null;
  const current = entries.find(value => value.id === entry)!;
  const binding = data?.bindings?.[entry];
  const canConverse = data?.nativeConversations || Boolean(binding);
  const outputDirectory = data?.outputDirectory;
  function addDraft(text: string) { setInsert({ requestId: crypto.randomUUID(), text }); }
  function selectEntry(task: ProductEntry) {
    setEntry(task);
    setVisited(previous => previous.includes(task) ? previous : [...previous, task]);
  }
  return <div className="xhs-product" aria-label="商品管理" hidden={!active}>
    <aside className="xhs-product__sidebar">
      <h2>商品管理</h2>
      <nav aria-label="商品功能">{entries.map(value => <button type="button" key={value.id} aria-current={entry === value.id ? "page" : undefined} onClick={() => selectEntry(value.id)}>{value.label}</button>)}</nav>
    </aside>
    <main className="xhs-product__main">
      <header className="xhs-product__header"><h2>{current.label}</h2></header>
      {!project && <p className="xhs-product__notice">商品保存位置尚未准备，请刷新工作台。</p>}
      {error && <p className="xhs-product__notice" role="alert">{error} <button type="button" onClick={() => setRevision(value => value + 1)}>重试</button></p>}
      {project && !data && !error && <p className="xhs-product__notice">正在读取商品工作区…</p>}
      {data && entry === "templates" && <section className="xhs-product__templates" aria-label="商品模板">
        <div className="xhs-product__template-heading"><h3>商品模板</h3><div><button type="button" className="xhs-product__link" disabled={!canConverse || !outputDirectory} onClick={() => { if (outputDirectory) { setSelected([]); addDraft(createTemplateDraft(outputDirectory)); } }}>＋ 创建</button></div></div>
        {!outputDirectory && <p className="xhs-product__notice" role="alert">商品保存位置未返回，暂不能创建模板。</p>}
        <div className="xhs-product__template-list">{data.templates.map(template => <div key={template.id} className="xhs-product__template-item">
          <button type="button" className="xhs-product__template-preview" aria-label={`预览模板组 ${template.name}`} onClick={() => setPreview(template)}>{template.previewUrl && <img src={template.previewUrl} alt="" />}</button>
          <button type="button" className="xhs-product__template" aria-pressed={selected.includes(template.id)} onClick={() => setSelected(previous => previous.includes(template.id) ? previous.filter(id => id !== template.id) : [...previous, template.id])}>
            <span className="xhs-product__check" aria-hidden="true">{selected.includes(template.id) ? "✓" : ""}</span><span>{template.name}<small>{template.images?.length ?? 1} 张 · {template.custom ? "自建模板" : "商品参考"}</small></span>
          </button>
          {template.custom && (template.images?.length ?? 1) === 1 && <button type="button" className="xhs-product__template-delete" aria-label={`删除模板 ${template.name}`} title="删除模板" onClick={() => setPendingDelete(template)}>×</button>}
        </div>)}</div>
        {!data.templates.length && <p>尚无模板，可创建模板并添加参考图。</p>}
      </section>}
      {data?.nativeConversations && project && entries.filter(value => visited.includes(value.id)).map(value => {
        const visible = value.id === entry;
        const templates = value.id === "templates" ? data.templates.filter(template => selected.includes(template.id)) : [];
        return <div key={`${project.id}:${value.id}`} className="xhs-product__conversation" hidden={!visible} style={visible ? undefined : { display: "none" }}>
          <ConversationModule bootstrap={bootstrap} workspaceDirectories={workspaceDirectories} selectedProjectId={project.id} skillConfigurationRevision={skillConfigurationRevision} active={active && visible} embedded productConversation={{ projectId: project.id, task: value.id, templates }} insertTextRequest={value.id === "templates" ? insert : undefined} composerPlaceholder={value.placeholder} productTemplates={templates} onClearProductTemplate={value.id === "templates" ? () => setSelected([]) : undefined} onSelectProject={onSelectProject} onAddWorkspaceDirectory={onAddWorkspaceDirectory} />
        </div>;
      })}
      {data && !data.nativeConversations && binding?.name && binding.path && <div className="xhs-product__conversation"><ConversationModule key={project?.id} bootstrap={bootstrap} workspaceDirectories={workspaceDirectories} selectedProjectId={selectedProjectId} skillConfigurationRevision={skillConfigurationRevision} active={active} embedded reopenUnfinishedOnEntry pinnedSkill={binding} insertTextRequest={insert} composerPlaceholder={current.placeholder} productTemplates={entry === "templates" ? data.templates.filter(template => selected.includes(template.id)) : []} onClearProductTemplate={() => setSelected([])} onSelectProject={onSelectProject} onAddWorkspaceDirectory={onAddWorkspaceDirectory} /></div>}
      {data && !canConverse && <p className="xhs-product__notice" role="alert">当前功能的会话入口尚未就绪。 <button type="button" onClick={onOpenSettings}>去设置</button></p>}
    </main>
    {preview && <ImagePreview images={(preview.images ?? [preview]).map(image => ({ src: image.previewUrl, name: image.name }))} onClose={() => setPreview(null)} renderActions={index => {
      const image = (preview.images ?? [preview])[index];
      return image.custom && <button type="button" className="ghost-button sc__danger" onClick={() => { setPreview(null); setPendingDelete(image); }}>删除这张模板</button>;
    }} />}
    {pendingDelete && <ConfirmDialog open title="删除商品模板" message={`确认删除商品模板「${pendingDelete.name}」？已生成的商品图片保留。`}
      variant="danger" busy={deleting} confirmLabel="删除" onCancel={() => setPendingDelete(null)} onConfirm={() => { setDeleting(true); void xiaohongshuProductApi.trashTemplate(pendingDelete.id).then(() => { setSelected(previous => previous.filter(id => id !== pendingDelete.id)); setPendingDelete(null); setRevision(value => value + 1); }).catch(reason => setError(reason instanceof Error ? reason.message : String(reason))).finally(() => setDeleting(false)); }} />}
  </div>;
}
