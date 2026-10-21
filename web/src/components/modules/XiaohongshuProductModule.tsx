import { useEffect, useState } from "react";
import type { BootstrapState, WorkspaceDirectory } from "../../shared/contracts.js";
import { xiaohongshuProductApi, type ProductEntry, type ProductTemplate, type ProductWorkspace } from "../../lib/xiaohongshu-product-api.js";
import { ConversationModule } from "./ConversationModule.js";
import { WorkbenchSelect } from "../WorkbenchSelect.js";

const entries: Array<{ id: ProductEntry; label: string; placeholder: string }> = [
  { id: "templates", label: "模板生成", placeholder: "描述要制作的商品图片，或添加参考图…" },
  { id: "drive", label: "网盘资料", placeholder: "告诉我需要上传、整理或分享哪些资料…" },
  { id: "upload", label: "商品上传", placeholder: "发送商品资料，告诉我要上传或修改的内容…" }
];
export function templateDraft(template: ProductTemplate, outputDirectory: string): string {
  return `使用「${template.name}」作为商品图片参考。参考文件：${template.referencePath}。请根据我接下来提供的商品资料制作，结果保存到${outputDirectory}/商品名/批次/，按主图、详情图、规格图分类。`;
}
export function createTemplateDraft(outputDirectory: string): string {
  return `我要创建一个可复用的商品图片模板。我会通过附件添加参考图，并补充风格和版式要求。请结合参考确认模板需求，在会话中展示真实图片结果，支持继续修改。确认后将模板保存在当前项目并登记，商品图片默认保存到${outputDirectory}/商品名/批次/，按主图、详情图、规格图分类。`;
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
  const [workspace, setWorkspace] = useState<{ projectId: string; value: ProductWorkspace } | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState("");
  const [insert, setInsert] = useState<{ requestId: string; text: string } | null>(null);
  const project = bootstrap?.projects.find(value => value.id === selectedProjectId && value.status !== "missing");
  useEffect(() => {
    const controller = new AbortController(); setWorkspace(null); setError(""); setInsert(null);
    if (project) void xiaohongshuProductApi.workspace(project.id, controller.signal).then(value => {
      if (!controller.signal.aborted) {
        setWorkspace({ projectId: project.id, value });
        setSelected(previous => value.templates.some(item => item.id === previous) ? previous : value.templates[0]?.id ?? "");
      }
    }).catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => controller.abort();
  }, [project?.id, revision, skillConfigurationRevision]);
  const data = workspace?.projectId === project?.id ? workspace?.value : null;
  const current = entries.find(value => value.id === entry)!;
  const binding = data?.bindings[entry];
  function addDraft(text: string) { setInsert({ requestId: crypto.randomUUID(), text }); }
  return <div className="xhs-product" aria-label="小红书商品" hidden={!active}>
    <aside className="xhs-product__sidebar">
      <h2>小红书商品</h2>
      <nav aria-label="商品功能">{entries.map(value => <button type="button" key={value.id} aria-current={entry === value.id ? "page" : undefined} onClick={() => setEntry(value.id)}>{value.label}</button>)}</nav>
      <div className="xhs-product__project"><WorkbenchSelect label="商品项目" value={selectedProjectId} options={(bootstrap?.projects ?? []).filter(value => value.status !== "missing").map(value => ({ value: value.id, label: value.name }))} onChange={onSelectProject} />
        {onAddWorkspaceDirectory && <button type="button" onClick={() => { void onAddWorkspaceDirectory().catch(reason => setError(reason instanceof Error ? reason.message : String(reason))); }}>选择文件夹…</button>}
      </div>
    </aside>
    <main className="xhs-product__main">
      <header className="xhs-product__header"><h2>{current.label}</h2><button type="button" onClick={onOpenSettings}>去设置</button></header>
      {!project && <p className="xhs-product__notice">请选择项目文件夹，再开始制作。</p>}
      {error && <p className="xhs-product__notice" role="alert">{error} <button type="button" onClick={() => setRevision(value => value + 1)}>重试</button></p>}
      {project && !data && !error && <p className="xhs-product__notice">正在读取商品工作区…</p>}
      {data && entry === "templates" && <section className="xhs-product__templates" aria-label="商品模板">
        <div className="xhs-product__template-heading"><h3>商品模板</h3><div><button type="button" onClick={() => setRevision(value => value + 1)}>刷新模板</button> <button type="button" onClick={() => { setSelected(""); addDraft(createTemplateDraft(data.outputDirectory)); }}>＋ 创建模板</button></div></div>
        <div className="xhs-product__template-list">{data.templates.map(template => <button type="button" key={template.id} className="xhs-product__template" aria-pressed={selected === template.id} onClick={() => { setSelected(template.id); addDraft(templateDraft(template, data.outputDirectory)); }}>
          {template.previewUrl && <img src={template.previewUrl} alt="" />}<span>{template.name}<small>{template.custom ? "自建模板" : "商品参考"}</small></span><span className="xhs-product__check" aria-hidden="true">✓</span>
        </button>)}</div>
        {!data.templates.length && <p>尚无模板，可创建模板并添加参考图。</p>}
      </section>}
      {data && binding?.name && binding.path && <div className="xhs-product__conversation"><ConversationModule key={project?.id} bootstrap={bootstrap} workspaceDirectories={workspaceDirectories} selectedProjectId={selectedProjectId} skillConfigurationRevision={skillConfigurationRevision} active={active} embedded pinnedSkill={binding} insertTextRequest={insert} composerPlaceholder={current.placeholder} onSelectProject={onSelectProject} onAddWorkspaceDirectory={onAddWorkspaceDirectory} /></div>}
      {data && (!binding?.name || !binding.path) && <p className="xhs-product__notice" role="alert">当前功能的技能尚未就绪，请到设置检查。</p>}
    </main>
  </div>;
}
