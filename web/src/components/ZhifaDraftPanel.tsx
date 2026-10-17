import { useEffect, useState } from "react";
import type { DraftImage, LocalDraft } from "@core/zhifa-preparation.js";
import { workbenchApi } from "../lib/workbench-api.js";
import { projectContentApi, type ProjectContentItem } from "../lib/project-content-api.js";
import { toFileUrl } from "../lib/helpers.js";
import { WorkbenchModal } from "./WorkbenchModal.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";
import { ZhifaPlanPanel } from "./ZhifaPlanPanel.js";

export function ZhifaDraftPanel({ projectId, artifactId, onClose }: { projectId: string; artifactId: string; onClose: () => void }) {
  const [images, setImages] = useState<DraftImage[]>([]);
  const [coverIndex, setCoverIndex] = useState(0);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [drafts, setDrafts] = useState<LocalDraft[]>([]);
  const [texts, setTexts] = useState<ProjectContentItem[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [savedId, setSavedId] = useState("");
  const [planning, setPlanning] = useState(false);
  useEffect(() => {
    let active = true;
    void Promise.all([workbenchApi.previewLocalDraft(projectId, { artifactId }), workbenchApi.listLocalDrafts(projectId, artifactId), projectContentApi.list(projectId)])
      .then(([preview, saved, contents]) => { if (active) { setImages(preview.images); setDrafts(saved); setTexts(contents.filter((item) => item.kind === "text")); } })
      .catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [projectId, artifactId]);
  async function act(action: () => Promise<void>) {
    setBusy(true); setError("");
    try { await action(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }
  function move(index: number, step: number) {
    const next = [...images]; const target = index + step;
    [next[index], next[target]] = [next[target]!, next[index]!];
    setImages(next); setCoverIndex(coverIndex === index ? target : coverIndex === target ? index : coverIndex); setSavedId("");
  }
  return <WorkbenchModal label={planning ? "本地排期计划" : "整理本地草稿"} onClose={() => { if (!busy) onClose(); }}>{planning ? <ZhifaPlanPanel projectId={projectId} drafts={drafts} initialDraftId={savedId || drafts[0]?.id || ""} onBack={() => setPlanning(false)} /> : <div className="zhifa-draft-panel">
    <p>选择图片顺序、封面和已有文字，保存到当前项目。</p>
    {error && <p role="alert">{error}</p>}
    {drafts.length > 0 && <WorkbenchSelect label="已保存草稿" value={savedId} displayLabel={savedId ? "已保存的本地草稿" : "重新打开草稿"} disabled={busy} options={drafts.map((draft) => ({ value: draft.id, label: (draft.title || "未填写标题") + " · " + new Date(draft.createdAt).toLocaleString("zh-CN") }))} onChange={(id) => void act(async () => { const draft = await workbenchApi.readLocalDraft(projectId, id); setImages(draft.images); setCoverIndex(draft.coverIndex); setTitle(draft.title); setBody(draft.body); setSavedId(draft.id); })} />}
    {!busy && !images.length && <p>请选择当前项目的图片作品。</p>}
    <ol className="zhifa-draft-panel__images">{images.map((image, index) => <li key={image.imageIndex}>
      <img src={toFileUrl(image.path)} alt={"图片 " + (index + 1)} />
      <span>图片 {index + 1}{coverIndex === index ? " · 封面" : ""}</span>
      <div><button type="button" disabled={busy || index === 0} onClick={() => move(index, -1)}>前移</button><button type="button" disabled={busy || index === images.length - 1} onClick={() => move(index, 1)}>后移</button></div>
    </li>)}</ol>
    {images.length > 0 && <WorkbenchSelect label="封面" value={String(coverIndex)} disabled={busy} options={images.map((_, index) => ({ value: String(index), label: "图片 " + (index + 1) }))} onChange={(value) => { setCoverIndex(Number(value)); setSavedId(""); }} />}
    <WorkbenchSelect label="带入已有文字" value="" displayLabel="选择当前项目的文字作品" disabled={busy || !texts.length} options={texts.map((item) => ({ value: item.id, label: item.title }))} onChange={(id) => void act(async () => { const result = await projectContentApi.get(projectId, id); setTitle(result.item.title); setBody(result.text ?? ""); setSavedId(""); })} />
    <label>标题<input aria-label="草稿标题" value={title} placeholder="尚未填写标题" disabled={busy} onChange={(event) => { setTitle(event.target.value); setSavedId(""); }} /></label>
    <label>正文<textarea aria-label="草稿正文" rows={6} value={body} placeholder="尚未填写正文" disabled={busy} onChange={(event) => { setBody(event.target.value); setSavedId(""); }} /></label>
    <button type="button" className="studio-btn-primary" disabled={busy || !images.length || Boolean(savedId)} onClick={() => void act(async () => { const draft = await workbenchApi.saveLocalDraft(projectId, { artifactId, imageIndexes: images.map((image) => image.imageIndex), coverIndex, title, body }); setDrafts([draft, ...drafts]); setSavedId(draft.id); })}>{busy ? "正在读取…" : savedId ? "已保存本地草稿" : "保存本地草稿"}</button>
    {drafts.length > 0 && <button type="button" disabled={busy} onClick={() => setPlanning(true)}>制作本地排期计划</button>}
  </div>}</WorkbenchModal>;
}
