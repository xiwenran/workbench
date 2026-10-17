import { useState } from "react";
import type { RongjingSource } from "@core/rongjing-workspace.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";
import { toFileUrl } from "../../lib/helpers.js";
import { WorkbenchModal } from "../WorkbenchModal.js";

export type SelectedImage = { source: RongjingSource; previewUrl: string; name: string };
export function ProjectImages({ projectId, onSelect, disabled }: { projectId: string | null; onSelect: (images: SelectedImage[]) => void; disabled?: boolean }) {
  const [images, setImages] = useState<SelectedImage[] | null>(null);
  const [selected, setSelected] = useState<number[]>([]), [error, setError] = useState(""), [loading, setLoading] = useState(false);
  async function open() {
    if (!projectId) return;
    setLoading(true); setError("");
    try {
      const artifacts = await getWorkbenchApi().listProjectArtifacts(projectId);
      setImages(artifacts.flatMap(artifact => {
        const paths = artifact.kind === "visual" ? artifact.imagePaths : artifact.isImage ? [artifact.path] : [];
        return paths.map((path, imageIndex) => ({ source: { artifactId: artifact.id, imageIndex }, previewUrl: toFileUrl(path), name: path.split(/[\\/]/).at(-1) ?? "图片", path })).filter(image => /\.(png|jpe?g)$/i.test(image.path));
      })); setSelected([]);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setLoading(false); }
  }
  return <><button type="button" disabled={!projectId || disabled || loading} onClick={() => void open()}>{loading ? "读取中…" : "选择项目图片"}</button>{error && <p role="alert">{error}</p>}{images !== null && <WorkbenchModal label="选择项目图片" onClose={() => setImages(null)}><div className="rj-project-images"><div className="rj-actions"><button type="button" onClick={() => setSelected(images.map((_, index) => index))}>全选</button><button type="button" onClick={() => setSelected([])}>全不选</button></div>{images.length ? images.map((image, index) => <label key={`${"artifactId" in image.source ? image.source.artifactId : ""}:${index}`}><input type="checkbox" checked={selected.includes(index)} onChange={event => setSelected(event.target.checked ? [...selected, index] : selected.filter(value => value !== index))} /><img src={image.previewUrl} alt={image.name} /><span>{image.name}</span></label>) : <p>当前项目没有 PNG / JPEG 图片。</p>}<button type="button" className="rj-primary" disabled={!selected.length} onClick={() => { onSelect(selected.map(index => images[index]!)); setImages(null); }}>使用选中图片</button></div></WorkbenchModal>}</>;
}
