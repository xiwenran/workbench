import { useEffect, useState } from "react";
import type { BootstrapState } from "../../shared/contracts.js";
import { xiaohongshuProductApi, type ProductWorkspace, type ProductTemplate } from "../../lib/xiaohongshu-product-api.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import { ImagePreview } from "../ImagePreview.js";

export function XiaohongshuProductModule({ bootstrap, selectedProjectId, active = true, onOpenSettings }: {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  active?: boolean;
  onOpenSettings: () => void;
}) {
  const [workspace, setWorkspace] = useState<{ projectId: string; value: ProductWorkspace } | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState<ProductTemplate | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ id: string; name: string } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const project = bootstrap?.projects.find(value => value.id === selectedProjectId && value.status !== "missing");

  useEffect(() => {
    const controller = new AbortController();
    setWorkspace(null);
    setError("");
    setPreview(null);
    if (project) {
      void xiaohongshuProductApi.workspace(project.id, controller.signal).then(value => {
        if (!controller.signal.aborted) setWorkspace({ projectId: project.id, value });
      }).catch(reason => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
      });
    }
    return () => controller.abort();
  }, [project?.id, revision]);

  const data = workspace?.projectId === project?.id ? workspace?.value : null;
  const outputDirectory = data?.outputDirectory;

  return <div className="xhs-product xhs-product--single" aria-label="商品管理" hidden={!active}>
    <main className="xhs-product__main">
      <header className="xhs-product__header">
        <h2>商品管理</h2>
        <button type="button" className="ghost-button" onClick={onOpenSettings}>商品设置</button>
      </header>
      {!project && <p className="xhs-product__notice">商品保存位置尚未准备，请刷新工作台。</p>}
      {error && <p className="xhs-product__notice" role="alert">{error} <button type="button" className="ghost-button" onClick={() => setRevision(value => value + 1)}>重试</button></p>}
      {project && !data && !error && <p className="xhs-product__notice">正在读取商品工作区…</p>}
      {data && <section className="xhs-product__templates" aria-label="商品模板">
        <div className="xhs-product__template-heading">
          <h3>商品模板</h3>
          {outputDirectory && <small>{outputDirectory}</small>}
        </div>
        {!outputDirectory && <p className="xhs-product__notice" role="alert">商品保存位置未返回，请检查商品设置。</p>}
        <div className="xhs-product__template-list">{data.templates.map(template => <div key={template.id} className="xhs-product__template-item">
          <button type="button" className="xhs-product__template-preview" aria-label={`预览模板组 ${template.name}`} onClick={() => setPreview(template)}>{template.previewUrl && <img src={template.previewUrl} alt="" />}</button>
          <button type="button" className="xhs-product__template" onClick={() => setPreview(template)}>
            <span>{template.name}<small>{template.images?.length ?? 1} 张 · {template.custom ? "自建模板" : "商品参考"}</small></span>
          </button>
          {template.custom && (template.images?.length ?? 1) === 1 && <button type="button" className="xhs-product__template-delete" aria-label={`删除模板 ${template.name}`} title="删除模板" onClick={() => setPendingDelete(template)}>×</button>}
        </div>)}</div>
        {!data.templates.length && <p>尚无模板，请通过命令行或本机目录添加商品参考图。</p>}
      </section>}
    </main>
    {preview && <ImagePreview images={(preview.images ?? [preview]).map(image => ({ src: image.previewUrl, name: image.name }))} onClose={() => setPreview(null)} renderActions={index => {
      const image = (preview.images ?? [preview])[index];
      return image.custom && <button type="button" className="ghost-button sc__danger" onClick={() => { setPreview(null); setPendingDelete(image); }}>删除这张模板</button>;
    }} />}
    {pendingDelete && <ConfirmDialog open title="删除商品模板" message={`确认删除商品模板「${pendingDelete.name}」？已生成的商品图片保留。`}
      variant="danger" busy={deleting} confirmLabel="删除" onCancel={() => setPendingDelete(null)} onConfirm={() => { setDeleting(true); void xiaohongshuProductApi.trashTemplate(pendingDelete.id).then(() => { setPendingDelete(null); setRevision(value => value + 1); }).catch(reason => setError(reason instanceof Error ? reason.message : String(reason))).finally(() => setDeleting(false)); }} />}
  </div>;
}
