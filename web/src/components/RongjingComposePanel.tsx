import { useEffect, useRef, useState } from "react";
import { workbenchApi } from "../lib/workbench-api.js";
import { toFileUrl } from "../lib/helpers.js";
import { WorkbenchModal } from "./WorkbenchModal.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";

export function RongjingComposePanel({ projectId, artifactId, images, onClose, onCreated }: { projectId: string; artifactId: string; images: string[]; onClose: () => void; onCreated: () => void }) {
  const [templates, setTemplates] = useState<{ key: string; name: string }[]>([]);
  const [available, setAvailable] = useState(false);
  const [loading, setLoading] = useState(true);
  const [templateKey, setTemplateKey] = useState("");
  const [imageIndex, setImageIndex] = useState(0);
  const [background, setBackground] = useState<{ backgroundId: string; width: number; height: number; preview: string }>();
  const [points, setPoints] = useState<number[][]>([]);
  const [name, setName] = useState("");
  const [templateType, setTemplateType] = useState("screen");
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    let active = true;
    void workbenchApi.listRongjingTemplates(projectId).then((response) => {
      if (!active) return;
      setAvailable(response.available); setTemplates(response.templates);
      if (!response.available) setError(response.message ?? "当前版本尚未准备图片合成资源");
    }).catch((reason) => { if (active) setError(String(reason.message ?? reason)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [projectId]);
  async function act(action: () => Promise<void>) {
    pending.current = new AbortController();
    setBusy(true); setError("");
    try { await action(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { pending.current = null; setBusy(false); }
  }
  async function upload(file?: File) {
    if (!file) return;
    await act(async () => {
      if (file.size > 20 * 1024 * 1024) throw new Error("请选择 20 MB 以内的图片");
      const data = await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = reject; reader.readAsDataURL(file); });
      const response = await workbenchApi.uploadRongjingBackground(projectId, data);
      setBackground({ ...response, preview: data }); setPoints([]);
    });
  }
  return <WorkbenchModal label="笔记制作合成" onClose={() => { if (!busy) onClose(); }}><div className="rongjing-panel">
    {loading ? <p>正在读取模板…</p> : <>
      {error && <p role="alert">{error}</p>}
      {available && <>
        <WorkbenchSelect label="待合成图片" value={String(imageIndex)} options={images.map((_, index) => ({ value: String(index), label: `图片 ${index + 1}` }))} disabled={busy} onChange={(value) => { setImageIndex(Number(value)); setResult(""); }} />
        <img className="rongjing-panel__source" src={toFileUrl(images[imageIndex]!)} alt="待合成图片" />
        <WorkbenchSelect label="合成模板" value={templateKey} displayLabel={templates.find((item) => item.key === templateKey)?.name ?? "请选择模板"} options={templates.map((item) => ({ value: item.key, label: item.name }))} disabled={busy} onChange={setTemplateKey} />
        {!templates.length && <p>还没有模板，请上传背景并标记四个角。</p>}
        <button type="button" className="studio-btn-ghost-sm" disabled={busy} onClick={() => setCreating(!creating)}>{creating ? "收起新模板" : "新建模板"}</button>
        {creating && <section className="rongjing-panel__create" aria-label="新建笔记制作模板">
          <label>背景图片<input type="file" accept="image/png,image/jpeg" disabled={busy} onChange={(event) => void upload(event.target.files?.[0])} /></label>
          <label>模板名称<input value={name} maxLength={80} disabled={busy} onChange={(event) => setName(event.target.value)} /></label>
          <WorkbenchSelect label="模板类型" value={templateType} options={[{ value: "screen", label: "屏幕" }, { value: "document_paper", label: "纸张" }]} disabled={busy} onChange={setTemplateType} />
          {background && <><p>按左上、右上、右下、左下依次点击四角（已标记 {points.length}/4）。</p>
            <div className="rongjing-panel__corners" onClick={(event) => {
              if (busy || points.length >= 4) return;
              const rect = event.currentTarget.getBoundingClientRect();
              setPoints([...points, [Math.min(background.width - 1, Math.max(0, Math.round((event.clientX - rect.left) / rect.width * background.width))), Math.min(background.height - 1, Math.max(0, Math.round((event.clientY - rect.top) / rect.height * background.height)))]]);
            }}><img src={background.preview} alt="点击背景标记四角" draggable={false} />{points.map((point, index) => <span key={index} style={{ left: `${point[0]! / background.width * 100}%`, top: `${point[1]! / background.height * 100}%` }}>{index + 1}</span>)}</div>
            <button type="button" disabled={busy} onClick={() => setPoints([])}>重新标记</button>
            <button type="button" className="studio-btn-ghost-sm" disabled={busy || points.length !== 4 || !name.trim()} onClick={() => void act(async () => {
              const response = await workbenchApi.createRongjingTemplate(projectId, { backgroundId: background.backgroundId, name, points, templateType }, pending.current?.signal);
              const refreshed = await workbenchApi.listRongjingTemplates(projectId);
              setTemplates(refreshed.templates); setTemplateKey(response.template.key); setCreating(false);
            })}>保存模板</button></>}
        </section>}
        <button type="button" className="studio-btn-primary" disabled={busy || !templateKey} onClick={() => void act(async () => {
          const response = await workbenchApi.composeRongjingImage(projectId, { artifactId, imageIndex, templateKey }, pending.current?.signal);
          setResult(response.imagePath); onCreated();
        })}>{busy ? "处理中…" : "合成图片"}</button>
        {busy && <button type="button" onClick={() => pending.current?.abort()}>取消处理</button>}
        {result && <figure><img className="rongjing-panel__result" src={toFileUrl(result)} alt="笔记制作合成结果" /><figcaption>已保存到当前项目，可在项目记录中再次查看。</figcaption></figure>}
      </>}
    </>}
  </div></WorkbenchModal>;
}
