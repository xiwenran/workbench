import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { WorkbenchFileField } from "../WorkbenchFileField.js";
import type { RongjingTemplateDTO, RongjingJob, RongjingBatchInput, RongjingSource, rongjingCapabilities } from "@core/rongjing-workspace.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";
import { mapConcurrent, imageImportConcurrency } from "../../lib/concurrent.js";
import { WorkbenchSelect } from "../WorkbenchSelect.js";
import { WorkbenchModal } from "../WorkbenchModal.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import { RongjingOutputFolder, requiresDesktopOutputFolder } from "../rongjing/OutputFolder.js";
import { openRongjingOutputFolder, resolveJobOutputDirectory } from "../rongjing/JobResults.js";
import { getNativeBridge } from "../../lib/native-bridge.js";
import { CornerCanvas } from "../rongjing/CornerCanvas.js";
import { RongjingUnavailablePage } from "../rongjing/UnavailablePages.js";
import { groupSelectedImages } from "../rongjing/input-files.js";
import { RongjingVideoPage } from "../rongjing/OperationPages.js";
import { IMAGE_ACCEPT, loadBatchSettings, rememberPath, rememberedPath, saveBatchSettings } from "../rongjing/path-memory.js";

const pages = ["模板配置", "批量导出", "资料导出", "拼图", "去水印"];
const categories = ["桌面显示器", "近景平板/笔记本", "文档纸张", "自定义场景"];
type Group = { id: string; name: string; sources: (RongjingSource & { previewUrl: string; name: string })[]; templateKeys: string[] };
function fileData(file: File): Promise<string> { return new Promise((resolve, reject) => { if (file.size > 20 * 1024 * 1024) { reject(new Error("请选择 20 MB 以内的图片")); return; } const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(new Error("图片读取失败")); reader.readAsDataURL(file); }); }
export function RongjingModule({ projectId, projectPath, onOpenSettings, active = true }: { active?: boolean; projectId: string | null; projectPath?: string; onOpenSettings: () => void }) {
  const [page, setPage] = useState("模板配置");
  const [templates, setTemplates] = useState<RongjingTemplateDTO[]>([]);
  const [capabilities, setCapabilities] = useState<Partial<typeof rongjingCapabilities>>({});
  const [available, setAvailable] = useState(false), [loading, setLoading] = useState(true);
  const [templateLoadError, setTemplateLoadError] = useState("");
  const [error, setError] = useState(""), [message, setMessage] = useState(""), [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState("");
  const [selectedTemplates, setSelectedTemplates] = useState<string[]>([]);
  const [name, setName] = useState(""), [category, setCategory] = useState("桌面显示器"), [customCategory, setCustomCategory] = useState("");
  const [background, setBackground] = useState<{ backgroundId?: string; previewUrl: string; width: number; height: number }>();
  const [points, setPoints] = useState<number[][]>([]);
  const [previewSource, setPreviewSource] = useState<{ backgroundId: string; previewUrl: string }>();
  const [capabilityRevision, setCapabilityRevision] = useState(0);
  const [embeddedPreview, setEmbeddedPreview] = useState("");
  const [previewName, setPreviewName] = useState("");
  const [canvasView, setCanvasView] = useState<"points" | "preview">("points");
  const [confirmTrash, setConfirmTrash] = useState(false);
  const [trashPicker, setTrashPicker] = useState(false);
  const [trashFilter, setTrashFilter] = useState("");
  const [trashCategory, setTrashCategory] = useState("");
  const [trashProgress, setTrashProgress] = useState<{ done: number; total: number } | null>(null);
  const [size, setSize] = useState("auto"), [width, setWidth] = useState(1080), [height, setHeight] = useState(1920);
  const [mode, setMode] = useState("图片文件夹");
  const [progress, setProgress] = useState<{ done: number; total: number }>();
  const initialSettings = loadBatchSettings();
  const [groups, setGroups] = useState<Group[]>([]), [format, setFormat] = useState(initialSettings.format), [fit, setFit] = useState(initialSettings.fit), [maxWidth, setMaxWidth] = useState(initialSettings.maxWidth);
  const [realism, setRealism] = useState(initialSettings.realism), [strength, setStrength] = useState(initialSettings.strength);
  const [diversify, setDiversify] = useState<"none" | "low" | "medium" | "high">(initialSettings.diversify);
  const [inputPath, setInputPath] = useState(() => rememberedPath("batch", "input"));
  const [picker, setPicker] = useState<string | null>(null), [picked, setPicked] = useState<string[]>([]);
  const [job, setJob] = useState<RongjingJob>();
  const [outputDirectory, setOutputDirectory] = useState("");
  const previousProject = useRef(projectId);
  const running = job?.status === "running";
  useEffect(() => { saveBatchSettings({ format, maxWidth, fit, realism, strength, diversify }); }, [format, maxWidth, fit, realism, strength, diversify]);
  function rememberInput(directory: string) { setInputPath(directory); rememberPath("batch", "input", directory); }
  function onTemplateClick(event: ReactMouseEvent, template: RongjingTemplateDTO) {
    const keys = templates.map(item => item.key);
    if (event.shiftKey && (selected || selectedTemplates[0])) {
      const origin = selected || selectedTemplates[0]!;
      const from = keys.indexOf(origin), to = keys.indexOf(template.key);
      if (from >= 0 && to >= 0) {
        const range = keys.slice(Math.min(from, to), Math.max(from, to) + 1);
        load(template, true);
        setSelectedTemplates(range);
        return;
      }
    }
    if (event.metaKey || event.ctrlKey) {
      const next = selectedTemplates.includes(template.key) ? selectedTemplates.filter(key => key !== template.key) : [...selectedTemplates, template.key];
      load(template, true);
      setSelectedTemplates(next);
      return;
    }
    load(template);
  }
  useEffect(() => { setEmbeddedPreview(""); }, [points, background, previewSource]);
  useEffect(() => {
    if (!capabilities.templatePreview || !previewSource || points.length !== 4 || !(background?.backgroundId || selected)) return;
    let active = true;
    const timer = setTimeout(() => {
      void getWorkbenchApi().previewRongjingTemplate({ ...(background?.backgroundId ? { backgroundId: background.backgroundId } : { templateKey: selected }), sourceBackgroundId: previewSource.backgroundId, points, templateType: (customCategory.trim() || category) === "文档纸张" ? "document_paper" : "screen", fit: "stretch" }).then(value => { if (active) setEmbeddedPreview(value.previewUrl); }).catch(reason => { if (active) setError(reason instanceof Error ? reason.message : String(reason)); });
    }, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [capabilities.templatePreview, previewSource, points, background, selected, category, customCategory]);
  useEffect(() => { if (active && !available && !loading) setCapabilityRevision(value => value + 1); }, [active]);
  useEffect(() => { let active = true; getWorkbenchApi().getRongjingWorkspace().then(value => { if (active) { setTemplates(value.templates); setCapabilities(value.capabilities); setAvailable(value.available); if (!value.available) setError(value.message ?? "当前版本尚未准备图片合成资源"); else setError(current => current === "当前版本尚未准备图片合成资源" ? "" : current); } }).catch(reason => { if (active) setTemplateLoadError(String(reason.message ?? reason)); }).finally(() => { if (active) setLoading(false); }); return () => { active = false; }; }, [capabilityRevision]);
  useEffect(() => { if (previousProject.current !== projectId) { setGroups([]); setJob(undefined); setError(""); previousProject.current = projectId; } }, [projectId]);
  useEffect(() => {
    if (!job || job.status !== "running") return;
    let active = true; let timer: ReturnType<typeof setTimeout>;
    async function poll() { try { const next = await getWorkbenchApi().getRongjingJob(job!.projectId, job!.id); if (active) { setJob(next); if (next.status === "running") timer = setTimeout(() => void poll(), 700); } } catch (reason) { if (active) setError(reason instanceof Error ? reason.message : String(reason)); } }
    timer = setTimeout(() => void poll(), 700); return () => { active = false; clearTimeout(timer); };
  }, [job?.id, job?.status]);
  async function act(action: () => Promise<void>) { setBusy(true); setError(""); setMessage(""); try { await action(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setBusy(false); } }
  function load(template: RongjingTemplateDTO, preserveSelection = false) { setCanvasView("points"); setSelected(template.key); if (!preserveSelection) setSelectedTemplates([template.key]); setName(template.name); setCategory(categories.includes(template.category) ? template.category : "自定义场景"); setCustomCategory(categories.includes(template.category) ? "" : template.category); setPoints(template.points.map(point => [...point])); setBackground({ previewUrl: template.backgroundUrl, width: template.width, height: template.height }); setSize(template.outputWidth ? "custom" : "auto"); setWidth(template.outputWidth || 1080); setHeight(template.outputHeight || 1920); setMessage(""); }
  function fresh() { setCanvasView("points"); setSelected(""); setSelectedTemplates([]); setName(""); setCategory("桌面显示器"); setCustomCategory(""); setPoints([]); setBackground(undefined); setSize("auto"); setMessage(""); }
  async function confirmTrashSelected() {
    const targets = [...new Set(selectedTemplates.length ? selectedTemplates : (selected ? [selected] : []))];
    if (!targets.length) { setConfirmTrash(false); return; }
    setBusy(true); setError(""); setMessage(""); setTrashProgress({ done: 0, total: targets.length });
    const removed: string[] = [];
    const failed: { key: string; name: string; reason: string }[] = [];
    try {
      for (let index = 0; index < targets.length; index++) {
        const key = targets[index]!;
        const label = templates.find(template => template.key === key)?.name ?? key;
        try {
          await getWorkbenchApi().trashRongjingTemplate(key, { confirm: true, expectedKey: key });
          removed.push(key);
        } catch (reason) {
          failed.push({ key, name: label, reason: reason instanceof Error ? reason.message : String(reason) });
        }
        setTrashProgress({ done: index + 1, total: targets.length });
      }
      try {
        const refreshed = await getWorkbenchApi().getRongjingWorkspace();
        setTemplates(refreshed.templates);
        const stillExists = new Set(refreshed.templates.map((template: RongjingTemplateDTO) => template.key));
        if (selected && !stillExists.has(selected)) fresh();
        setSelectedTemplates(failed.map(item => item.key).filter(key => stillExists.has(key)));
      } catch (refreshError) {
        if (removed.includes(selected)) fresh();
        setError(refreshError instanceof Error ? refreshError.message : String(refreshError));
      }
      if (removed.length && !failed.length) setMessage(`已移除 ${removed.length} 个模板`);
      else if (removed.length && failed.length) {
        setMessage(`已移除 ${removed.length} 个模板`);
        const first = failed[0]!;
        setError(`有 ${failed.length} 个模板移除失败（如「${first.name}」：${first.reason}）`);
      } else if (failed.length) {
        const first = failed[0]!;
        setError(failed.length === 1 ? `移除「${first.name}」失败：${first.reason}` : `移除失败（共 ${failed.length} 个，首条「${first.name}」：${first.reason}）`);
      }
    } finally {
      setTrashProgress(null);
      setConfirmTrash(false);
      setBusy(false);
    }
  }
  async function save() { await act(async () => { const actualCategory = customCategory.trim() || category; const response = await getWorkbenchApi().saveRongjingWorkspaceTemplate({ ...(background?.backgroundId ? { backgroundId: background.backgroundId } : {}), name: name.trim(), category: actualCategory, points, templateType: actualCategory === "文档纸张" ? "document_paper" : "screen", outputWidth: size === "custom" ? width : 0, outputHeight: size === "custom" ? height : 0 }, selected || undefined); const refreshed = await getWorkbenchApi().getRongjingWorkspace(); setTemplates(refreshed.templates); load(response.template); setMessage("模板已保存"); }); }
  async function importFiles(files: FileList | File[] | null, directory = false) {
    if (!files?.length || !projectId) return;
    const targetProject = projectId;
    await act(async () => {
      const selected = groupSelectedImages(Array.from(files), directory);
      if (!selected.accepted) throw new Error("未找到可导入的图片，隐藏文件、临时文件与其它格式已跳过。");
      const imported: Group[] = [];
      const total = selected.groups.reduce((sum, group) => sum + group.files.length, 0);
      let done = 0;
      setProgress({ done, total });
      for (const group of selected.groups) {
        const sources: Group["sources"] = [];
        sources.push(...await mapConcurrent(group.files, imageImportConcurrency, async file => {
          if (file.size > 20 * 1024 * 1024) throw new Error("请选择 20 MB 以内的图片");
          const source = await getWorkbenchApi().uploadRongjingSource(targetProject, file, file.name);
          setProgress({ done: ++done, total });
          return { ...source, name: file.name };
        }));
        imported.push({ id: crypto.randomUUID(), name: group.name, sources, templateKeys: [] });
      }
      if (previousProject.current !== targetProject) return;
      setGroups(previous => directory ? imported : [...previous, ...imported.map(group => ({ ...group, name: "图片批量" }))]);
      setMessage(`已导入 ${selected.accepted} 张图片，${selected.groups.length} 组；跳过 ${selected.skipped} 项。`);
    });
    setProgress(undefined);
  }
  const templatePage = <div className="rj-split"><aside className="rj-parameters rj-parameters--editor"><div className="rj-parameter-scroll">
    <div className="rj-row-head"><h3>模板库</h3><div className="rj-actions"><button type="button" onClick={fresh} disabled={busy}>＋ 新建</button><button type="button" className="rj-danger-link" disabled={busy || !selected || !capabilities.deleteTemplate} title={selected ? "移除当前选中的模板" : "请先选中模板"} onClick={() => { setSelectedTemplates([selected]); setConfirmTrash(true); }}>删除当前</button><button type="button" className="rj-danger-link" disabled={busy || !templates.length || !capabilities.deleteTemplate} title={capabilities.deleteTemplate ? "多选后删除模板" : "当前资源不支持删除模板"} onClick={() => { const validKeys = new Set(templates.map(template => template.key)); const kept = selectedTemplates.filter(key => validKeys.has(key)); setSelectedTemplates(kept.length ? kept : (selected && validKeys.has(selected) ? [selected] : [])); setTrashFilter(""); setTrashCategory(""); setTrashPicker(true); }}>批量删除</button></div></div>
    <div className="rj-template-list rj-template-list--library" aria-label="模板库" role="listbox" aria-multiselectable="true">{loading ? <p>正在读取模板…</p> : templates.length ? [...new Set(templates.map(template => template.category))].map(group => <div key={group} className="rj-template-list__group"><h4 className="rj-template-list__category">{group}</h4>{templates.filter(template => template.category === group).map(template => <button type="button" key={template.key} role="option" aria-selected={selected === template.key || selectedTemplates.includes(template.key)} disabled={busy} onClick={event => onTemplateClick(event, template)} title={template.name}><img src={template.backgroundUrl} alt="" /><span>{template.name}</span></button>)}</div>) : <p>{templateLoadError ? "模板读取失败" : "暂无模板"}</p>}</div>
    <h3>模板信息</h3><label>名称<input value={name} maxLength={80} onChange={event => setName(event.target.value)} disabled={busy} placeholder="例如：手机竖屏" /></label>
    <div className="rj-field">模板分类<WorkbenchSelect label="模板分类" value={category} options={categories.map(value => ({ value, label: value }))} onChange={setCategory} disabled={busy} /></div><input className="rj-indent" aria-label="自定义分类" placeholder="自定义分类（可选）" value={customCategory} onChange={event => setCustomCategory(event.target.value)} disabled={busy} />
    <div className="rj-row"><span className="rj-row__label">背景图</span><div className="rj-actions rj-actions--fill"><WorkbenchFileField compact ariaLabel="选择背景图片" buttonText="选择文件" accept={IMAGE_ACCEPT} disabled={busy || !available || !(capabilities.createTemplate || capabilities.editTemplate)} onFiles={files => { const file = files[0]; if (file) void act(async () => { const response = await getWorkbenchApi().uploadRongjingWorkspaceBackground(await fileData(file)); setBackground(response); setPoints([]); }); }} /><button type="button" disabled={busy || !capabilities.autoDetect || !(background?.backgroundId || selected)} title={!(background?.backgroundId || selected) ? "请先选择背景图片" : undefined} onClick={() => void act(async () => { const value = await getWorkbenchApi().detectRongjingTemplate({ ...(background?.backgroundId ? { backgroundId: background.backgroundId } : { templateKey: selected }), templateType: (customCategory.trim() || category) === "文档纸张" ? "document_paper" : "screen" }); setPoints(value.points); })}>自动识别</button></div></div>
    <div className="rj-row"><span className="rj-row__label">屏幕角点</span><div className="rj-corners" aria-label={`已放置 ${points.length} / 4 个角点`}>{["左上", "右上", "右下", "左下"].map((corner, index) => <span key={corner} className={index < points.length ? "is-set" : ""}>{corner}</span>)}<button type="button" title="清除角点" onClick={() => setPoints([])} disabled={busy || !points.length}>清除</button></div></div>
    <div className="rj-field">输出尺寸<WorkbenchSelect label="输出尺寸" value={size} options={[{ value: "auto", label: "跟随背景图" }, { value: "custom", label: "自定义…", disabled: !capabilities.templateOutputSize }]} onChange={setSize} disabled={busy} /></div>{size === "custom" && <div className="rj-actions"><label>W<input type="number" min={100} max={8000} value={width} onChange={event => setWidth(Number(event.target.value))} /></label><label>H<input type="number" min={100} max={8000} value={height} onChange={event => setHeight(Number(event.target.value))} /></label></div>}
    <hr /><h3>预览效果（可选）</h3><div className="rj-pick"><span className={`rj-pick__field${previewName ? " is-set" : ""}`} title={previewName || undefined}>{previewName || "选择一张预览图"}</span><WorkbenchFileField compact ariaLabel="选择预览图片" buttonText="选择" selection="" accept={IMAGE_ACCEPT} disabled={busy || !capabilities.templatePreview} onFiles={files => { const file = files[0]; if (file) void act(async () => { const value = await getWorkbenchApi().uploadRongjingWorkspaceBackground(await fileData(file)); setPreviewSource(value); setPreviewName(file.name); }); }} /></div>
    </div><footer className="rj-bottom"><button type="button" className="rj-primary" disabled={busy || !available || (selected ? !capabilities.editTemplate : !capabilities.createTemplate) || !background || !name.trim() || points.length !== 4 || (size === "custom" && (!Number.isInteger(width) || !Number.isInteger(height) || width < 100 || height < 100 || width > 8000 || height > 8000))} onClick={() => void save()}>{busy ? "保存中…" : "保存模板"}</button></footer></aside><main className="rj-canvas-main"><header className="rj-canvas-head"><h3>画布</h3>{canvasView === "points" && <span className="rj-canvas-tip" title="左键依次放置四角（TL → TR → BR → BL），拖拽调整位置，右键撤销">左键放角点 · 右键撤销</span>}<div className="rj-seg rj-canvas-seg" role="group" aria-label="画布显示"><button type="button" aria-pressed={canvasView === "points"} onClick={() => setCanvasView("points")}>标注角点</button><button type="button" aria-pressed={canvasView === "preview"} disabled={!capabilities.templatePreview} title={!capabilities.templatePreview ? "当前资源未提供嵌入预览" : !previewSource ? "先在左侧选择一张预览图" : points.length !== 4 ? "先放好四个角点" : undefined} onClick={() => setCanvasView("preview")}>嵌入效果</button></div></header>{canvasView === "preview" ? <div className="rj-canvas-preview">{embeddedPreview ? <img src={embeddedPreview} alt="嵌入预览" /> : <p className="rj-hint">{!previewSource ? "先在左侧选择一张预览图" : points.length !== 4 ? "先放好四个角点" : "正在生成嵌入效果…"}</p>}</div> : <CornerCanvas background={background} points={points} onChange={setPoints} disabled={busy} />}</main></div>;
  const batchPage = mode === "视频文件" ? <RongjingVideoPage active={active && page === "批量导出"} projectId={projectId} projectPath={projectPath} capabilities={capabilities} templates={templates} onModeChange={setMode} /> : <div className="rj-split"><aside className="rj-parameters rj-parameters--batch"><header className="rj-mode-header"><h3>处理模式</h3><div className="rj-modes">{["图片文件夹", "图片批量", "视频文件"].map(value => <button type="button" key={value} aria-pressed={mode === value} disabled={busy || running} onClick={() => setMode(value)}>{value}</button>)}</div></header>
    <div className="rj-parameter-scroll"><h3>输入来源</h3>{!projectId && <p className="rj-notice">工作台数据目录尚未就绪，请先在「设置 → 常规与导航」配置数据与默认导出目录。</p>}
    {mode === "图片批量" ? <>
      <WorkbenchFileField compact ariaLabel="选择批量图片" rongjingScope="batch-input" buttonText="选择图片" accept={IMAGE_ACCEPT} multiple disabled={!projectId || busy || running || !capabilities.imageImport} defaultPath={inputPath} onPickedPath={rememberInput} onFiles={files => void importFiles(files)} />
      {!!groups.length && <p className="rj-hint">已导入 {groups.reduce((sum, group) => sum + group.sources.length, 0)} 张图片</p>}
    </> : mode === "图片文件夹" ? <>
      <WorkbenchFileField compact ariaLabel="选择图片文件夹" rongjingScope="batch-input" buttonText="选择文件夹" accept={IMAGE_ACCEPT} multiple directory disabled={!projectId || busy || running || !capabilities.imageImport} defaultPath={inputPath} onPickedPath={rememberInput} onFiles={files => void importFiles(files, true)} />
      {progress && <p className="rj-hint" role="status">正在导入 {progress.done} / {progress.total} 张</p>}
    </> : null}
    <hr /><h3>输出设置</h3><div className="rj-field">导出到<RongjingOutputFolder scope="batch" active={active && page === "批量导出"} projectId={projectId} projectPath={projectPath} onDirectoryChange={setOutputDirectory} job={job} disabled={busy || running} /></div><div className="rj-field">图片格式<WorkbenchSelect label="图片格式" value={format} options={[{ value: "JPEG", label: "JPEG" }, { value: "PNG", label: "PNG" }]} onChange={setFormat} disabled={busy || running} /></div><div className="rj-field">分辨率<WorkbenchSelect label="分辨率" value={maxWidth} options={[{ value: "0", label: "原始 / 模板尺寸" }, ...[1920, 2560, 3840].map(value => ({ value: String(value), label: `${value} 宽`, disabled: !capabilities.resolution }))]} onChange={setMaxWidth} disabled={busy || running} title={capabilities.resolution ? "输出分辨率" : "指定分辨率尚未接通"} /></div>
    <div className="rj-field">内容适配<WorkbenchSelect label="内容适配" value={fit} options={[{ value: "stretch", label: "拉伸铺满" }, { value: "contain", label: "完整内容（补白）" }, { value: "cover", label: "居中裁切铺满" }]} onChange={setFit} disabled={busy || running} /></div><label className="rj-check"><input type="checkbox" checked={realism} disabled={busy || running || !capabilities.realism} onChange={event => setRealism(event.target.checked)} />实拍质感（模拟随手拍摄效果）</label><label>强度<input type="number" min={0} max={100} value={strength} disabled={!realism || busy || running} onChange={event => setStrength(Number(event.target.value))} /></label><div className="rj-row"><span className="rj-row__label">批次差异化</span><div className="rj-seg" role="group" aria-label="批次差异化">{([["none", "关"], ["low", "低"], ["medium", "中"], ["high", "高"]] as const).map(([value, label]) => <button type="button" key={value} aria-pressed={diversify === value} disabled={busy || running || !capabilities.diversify} onClick={() => setDiversify(value)}>{label}</button>)}</div></div></div>
    <footer className="rj-bottom">
    <button type="button" className="rj-primary" disabled={!projectId || busy || running || mode === "视频文件" || !capabilities.imageBatch || !groups.length || (requiresDesktopOutputFolder() && !outputDirectory) || groups.some(group => !group.templateKeys.length) || !Number.isFinite(strength) || strength < 0 || strength > 100} onClick={() => void act(async () => { const input: RongjingBatchInput = { groups: groups.map(group => ({ ...group, sources: group.sources.map(source => "sourceId" in source ? { sourceId: source.sourceId } : { artifactId: source.artifactId, imageIndex: source.imageIndex }) })), format: format as "PNG" | "JPEG", fit: fit as RongjingBatchInput["fit"], maxWidth: capabilities.resolution ? Number(maxWidth) : 0, realismEnabled: realism, realismStrength: strength, diversify, outputDirectory: outputDirectory || undefined }; setJob(await getWorkbenchApi().startRongjingJob(projectId!, input)); })}>开始合成</button></footer>
    </aside><main className="rj-batch-main"><h3>{mode === "视频文件" ? "视频 / 页面序列与模板" : "场景模板"}</h3><button type="button" disabled={!groups.length || busy || running} onClick={() => { setPicked([]); setPicker("all"); }}>统一选模板…</button><table><thead><tr><th>子文件夹 / 图片组</th><th>图片数</th><th>已选模板（点击修改）</th><th>操作</th></tr></thead><tbody>{groups.map(group => <tr key={group.id}><td>{group.name}<div className="rj-source-strip">{group.sources.map(source => <img key={"sourceId" in source ? source.sourceId : `${source.artifactId}:${source.imageIndex}`} src={source.previewUrl} alt={source.name} title={source.name} />)}</div></td><td>{group.sources.length}</td><td><button type="button" disabled={busy || running} onClick={() => { setPicked(group.templateKeys); setPicker(group.id); }}>{group.templateKeys.map(key => templates.find(template => template.key === key)?.name ?? key).join("、") || "选择模板…"}</button></td><td><button type="button" aria-label={`移除${group.name}`} disabled={busy || running} onClick={() => { if (busy || running) return; setGroups(previous => previous.filter(value => value.id !== group.id)); if (picker === group.id) { setPicker(null); setPicked([]); } }}>移除</button></td></tr>)}</tbody></table>{!groups.length && <p className="rj-hint">从左侧选择图片，分组清单将显示在这里。</p>}
    {job && <section className="rj-job-progress" role="status"><progress max={job.total || 1} value={job.completed} /><p>{job.status === "running" ? "正在合成" : job.status === "completed" ? "合成完成" : job.status === "cancelled" ? "已停止" : "合成失败"} · {job.completed} / {job.total}</p>{job.error && <p role="alert">{job.error}</p>}{job.status === "completed" && <p>已按来源文件夹归档，共 {job.completed} 张。</p>}{running && <button type="button" onClick={() => void act(async () => setJob(await getWorkbenchApi().cancelRongjingJob(job!.projectId, job!.id)))} disabled={busy}>停止</button>}</section>}
    {(() => {
      const savedDir = resolveJobOutputDirectory(job, projectPath) || job?.outputDirectory || "";
      if (!savedDir) return null;
      const canOpen = Boolean(getNativeBridge()?.revealRongjingOutput || getNativeBridge()?.revealPath);
      return <div className="rj-output-saved"><span className="rj-hint" title={savedDir}>保存位置：{savedDir}</span>{canOpen && <button type="button" onClick={() => void openRongjingOutputFolder(savedDir, projectId, "batch-output").catch(reason => setError(reason instanceof Error ? reason.message : "未能打开导出文件夹"))}>打开文件夹</button>}</div>;
    })()}
    {job?.results.some(result => result.previewUrl) ? <section className="rj-results"><h3>合成结果</h3>{job.results.filter(result => result.previewUrl).map(result => <figure key={result.artifactId}><a href={result.previewUrl} target="_blank" rel="noreferrer"><img src={result.previewUrl} alt="合成结果" /></a><figcaption>{templates.find(template => template.key === result.templateKey)?.name ?? result.templateKey}<br />{result.imagePath}</figcaption></figure>)}</section> : null}</main></div>;
  return <section className="rj-workspace" aria-label="笔记制作"><nav className="rj-nav" aria-label="笔记制作功能"><strong>笔记制作</strong>{pages.map(value => <button type="button" aria-current={page === value ? "page" : undefined} key={value} onClick={() => setPage(value)}>{value}</button>)}</nav><div className="rj-page">{templateLoadError && <div className="rj-error" role="alert">{templateLoadError}</div>}{error && <div className="rj-error" role="alert">{error}</div>}{message && <div className="rj-feedback" role="status">{message}</div>}<div className="rj-page-content" hidden={page !== "模板配置"}>{templatePage}</div><div className="rj-page-content" hidden={page !== "批量导出"}>{batchPage}</div>{pages.slice(2).map(value => <div className="rj-page-content" key={value} hidden={page !== value}><RongjingUnavailablePage active={active && page === value} page={value} projectId={projectId} projectPath={projectPath} capabilities={capabilities} onOpenSettings={onOpenSettings} onBackground={value => { fresh(); setBackground(value); setCategory(value.category ?? "桌面显示器"); setPage("模板配置"); }} /></div>)}</div>
    {picker !== null && <WorkbenchModal label="选择场景模板" onClose={() => setPicker(null)}><div className="rj-picker"><div className="rj-actions"><button type="button" onClick={() => setPicked(templates.map(template => template.key))}>全选</button><button type="button" onClick={() => setPicked([])}>全不选</button></div>{templates.map(template => <label className="rj-check" key={template.key}><input type="checkbox" checked={picked.includes(template.key)} onChange={event => setPicked(event.target.checked ? [...picked, template.key] : picked.filter(key => key !== template.key))} />{template.category} · {template.name}</label>)}{!templates.length && <p>暂无模板，请先在模板配置中创建。</p>}<button type="button" className="rj-primary" onClick={() => { setGroups(groups.map(group => picker === "all" || picker === group.id ? { ...group, templateKeys: picked } : group)); setPicker(null); }}>确定</button></div></WorkbenchModal>}
    {trashPicker && (() => {
      const allCategories = [...new Set(templates.map(template => template.category))];
      const keyword = trashFilter.trim().toLowerCase();
      const visible = templates.filter(template => (!trashCategory || template.category === trashCategory) && (!keyword || template.name.toLowerCase().includes(keyword) || template.category.toLowerCase().includes(keyword)));
      const visibleKeys = visible.map(template => template.key);
      return <WorkbenchModal label="批量删除模板" onClose={() => setTrashPicker(false)}><div className="rj-picker">
        <div className="rj-picker__toolbar">
          <input className="rj-picker__search" type="search" aria-label="筛选模板" placeholder="按名称或分类筛选模板…" value={trashFilter} onChange={event => setTrashFilter(event.target.value)} />
          {allCategories.length > 1 && <div className="rj-picker__cats">
            <button type="button" aria-pressed={!trashCategory} onClick={() => setTrashCategory("")}>全部（{templates.length}）</button>
            {allCategories.map(cat => <button type="button" key={cat} aria-pressed={trashCategory === cat} onClick={() => setTrashCategory(cat)}>{cat}（{templates.filter(t => t.category === cat).length}）</button>)}
          </div>}
          <div className="rj-actions"><button type="button" onClick={() => setSelectedTemplates(current => [...new Set([...current, ...visibleKeys])])}>全选</button><button type="button" onClick={() => setSelectedTemplates(current => keyword || trashCategory ? current.filter(key => !visibleKeys.includes(key)) : [])}>全不选</button></div>
        </div>
        <div className="rj-picker__list">{visible.length ? visible.map(template => <label className="rj-check" key={template.key}><input type="checkbox" checked={selectedTemplates.includes(template.key)} onChange={event => setSelectedTemplates(event.target.checked ? [...selectedTemplates, template.key] : selectedTemplates.filter(key => key !== template.key))} />{template.category} · {template.name}</label>) : <p className="rj-hint">没有匹配的模板</p>}</div>
        <div className="rj-picker__footer"><span className="rj-hint">已选 {selectedTemplates.length} / {templates.length} 个</span><button type="button" className="rj-danger" disabled={!selectedTemplates.length} onClick={() => { setTrashPicker(false); setConfirmTrash(true); }}>删除所选（{selectedTemplates.length}）</button></div>
      </div></WorkbenchModal>;
    })()}
    {confirmTrash && <ConfirmDialog open title="确认删除模板" message={trashProgress ? `正在移除模板（${trashProgress.done} / ${trashProgress.total}）…` : `确认删除${selectedTemplates.length > 1 ? `${selectedTemplates.length} 个选中模板` : `「${templates.find(template => template.key === (selectedTemplates[0] ?? selected))?.name ?? name}」`}？背景图片与已有成品保留。`}
      variant="danger" busy={busy} confirmLabel={trashProgress ? `移除中 ${trashProgress.done}/${trashProgress.total}` : "确认移除"} onCancel={() => setConfirmTrash(false)} onConfirm={() => void confirmTrashSelected()} />}
  </section>;
}
