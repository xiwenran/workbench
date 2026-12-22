import { useCallback, useEffect, useRef, useState } from "react";
import { WorkbenchFileField, WorkbenchColorField } from "../WorkbenchFileField.js";
import type { RongjingAsset, RongjingCollageTemplate, RongjingOperationInput, RongjingAIInput, RongjingTemplateDTO, RongjingSource, RongjingPreviewInput, RongjingPreviewJob, rongjingCapabilities } from "@core/rongjing-workspace.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";
import { getNativeBridge } from "../../lib/native-bridge.js";
import { mapConcurrent, imageImportConcurrency } from "../../lib/concurrent.js";
import { WorkbenchSelect } from "../WorkbenchSelect.js";
import { WorkbenchModal } from "../WorkbenchModal.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import type { SelectedImage } from "./ProjectImages.js";
import { RongjingOutputFolder, requiresDesktopOutputFolder } from "./OutputFolder.js";
import { JobResults, useRongjingOperation } from "./JobResults.js";
import { groupSelectedImages } from "./input-files.js";
import { IMAGE_ACCEPT, rememberPath, rememberedPath } from "./path-memory.js";
import { CollagePreview, renderCollage, type CollageAppearance, type CollageTextMode } from "./CollagePreview.js";
import { autoFitCollageGrid, collageGroups, type CollageFitMode } from "@core/collage-layout.js";
import { TEACHER_COVER_NAME, teacherCoverTemplate, teacherCoverStyle } from "@core/teacher-cover-template.js";

type Props = { page: string; projectId: string | null; projectPath?: string; active?: boolean; capabilities: Partial<typeof rongjingCapabilities>; onOpenSettings: () => void; onBackground: (background: { backgroundId: string; width: number; height: number; previewUrl: string; category?: string }) => void };
const defaultCollage: RongjingCollageTemplate = teacherCoverTemplate;
const initialAI: RongjingAIInput = { target: "桌面显示器", device: "", scene: "", greenscreen: false, decor: "", light: "", angle: "", extra: "", aspectRatio: "3:4", count: 4 };
const devices: Record<string, string[]> = { "桌面显示器": ["普通黑框显示器", "家用办公显示器", "窄黑框桌面大屏"], "近景平板/笔记本": ["黑色办公笔记本", "银灰轻薄笔记本", "小红点商务本", "笔记本外接屏"], "文档纸张": ["A4 竖版纯白纸", "A4 横版纯白纸"], "自定义场景": ["屏幕区域", "纸张区域"] };
const scenes: Record<string, string[]> = { "桌面显示器": ["暗素墙办公桌", "家里书桌近景", "教师工位桌面", "居家晚间备课"], "近景平板/笔记本": ["暗调素墙近景", "家里书桌近景", "教师工位桌面", "居家晚间备课"], "文档纸张": ["深灰羊毛毡桌垫", "哑光深灰岩板", "雾面皮革桌垫", "素色棉麻桌布", "浅冷灰哑光书桌", "深炭灰家用书桌"], "自定义场景": ["暗素墙办公桌", "家里书桌近景", "暗调素墙近景", "深灰羊毛毡桌垫"] };
const lights: Record<string, string[]> = { "桌面显示器": ["偏暗原相机弱光", "室内普通顶灯", "阴天窗边自然光", "傍晚柔和暖光"], "近景平板/笔记本": ["偏暗原相机弱光", "室内普通顶灯", "傍晚柔和暖光", "阴天窗边自然光"], "文档纸张": ["偏暗自然光", "阴天柔和中性灰", "傍晚暖色台灯", "窗边柔和斜影", "晨光偏冷清", "暖调室内灯"], "自定义场景": ["偏暗原相机弱光", "室内普通顶灯", "阴天窗边自然光", "傍晚柔和暖光"] };
function NumberField({ label, value, min = 0, max = 9999, onChange, disabled }: { label: string; value: number; min?: number; max?: number; onChange: (value: number) => void; disabled?: boolean }) { return <label>{label}<input type="number" value={value} min={min} max={max} step={min === 0.2 ? 0.1 : 1} disabled={disabled} onChange={event => onChange(Number(event.target.value))} /></label>; }
function Choice({ label, value, values, onChange, disabled }: { label: string; value: string; values: [string, string][]; onChange: (value: string) => void; disabled?: boolean }) { return <label>{label}<WorkbenchSelect label={label} value={value} options={values.map(([value, label]) => ({ value, label }))} onChange={onChange} disabled={disabled} /></label>; }
async function readImage(file: File) { if (file.size > 20 * 1024 * 1024) throw new Error("请选择 20 MB 以内的图片"); return new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(new Error("图片读取失败")); reader.readAsDataURL(file); }); }

function useRongjingPreview(projectId: string | null, input: RongjingPreviewInput | null, active: boolean, debounce: number, requestVersion = 0) {
  const key = active && projectId && input ? JSON.stringify([projectId, input, requestVersion]) : "";
  const [value, setValue] = useState<{ key: string; job?: RongjingPreviewJob; error?: string }>();
  const revision = useRef(0), current = useRef<RongjingPreviewJob | undefined>(undefined), controller = useRef<AbortController | undefined>(undefined), heartbeat = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const release = useCallback(() => {
    if (heartbeat.current) clearInterval(heartbeat.current); heartbeat.current = undefined;
    const job = current.current;
    if (job) void getWorkbenchApi().setRongjingPreviewPlaying(job.projectId, job.previewId, false).catch(() => undefined);
  }, []);
  const playing = useCallback((enabled: boolean) => {
    release(); const job = current.current;
    if (!enabled || !job?.previewUrl || job.status !== "completed") return;
    const pin = () => { void getWorkbenchApi().setRongjingPreviewPlaying(job.projectId, job.previewId, true).catch(() => { setValue(previous => previous ? { ...previous, error: "预览使用状态更新失败，请关闭后重新预览。" } : previous); }); };
    pin(); heartbeat.current = setInterval(pin, 8000);
  }, [release]);
  useEffect(() => {
    const token = ++revision.current; const abort = new AbortController(); controller.current = abort;
    let timer: ReturnType<typeof setTimeout>;
    current.current = undefined;
    if (!key || !projectId || !input) { setValue(undefined); return () => { abort.abort(); release(); }; }
    setValue({ key });
    async function follow(job: RongjingPreviewJob) {
      if (token !== revision.current || abort.signal.aborted) { if (job.status === "running") void getWorkbenchApi().cancelRongjingPreview(job.projectId, job.previewId).catch(() => undefined); return; }
      current.current = job; setValue({ key, job });
      if (job.status === "running") timer = setTimeout(() => { void getWorkbenchApi().getRongjingPreview(job.projectId, job.previewId, abort.signal).then(follow).catch(reason => { if (!abort.signal.aborted && token === revision.current) setValue({ key, error: reason instanceof Error ? reason.message : "读取预览失败" }); }); }, 350);
    }
    timer = setTimeout(() => { void getWorkbenchApi().createRongjingPreview(projectId, input, abort.signal).then(follow).catch(reason => { if (!abort.signal.aborted && token === revision.current) setValue({ key, error: reason instanceof Error ? reason.message : "生成预览失败" }); }); }, debounce);
    return () => { revision.current++; clearTimeout(timer); abort.abort(); release(); const old = current.current; if (old?.status === "running") void getWorkbenchApi().cancelRongjingPreview(old.projectId, old.previewId).catch(() => undefined); current.current = undefined; };
  }, [key, release]);
  async function cancel() {
    revision.current++; controller.current?.abort(); release();
    const job = current.current;
    if (!job) { setValue({ key, error: "预览已取消" }); return; }
    try { const cancelled = await getWorkbenchApi().cancelRongjingPreview(job.projectId, job.previewId); current.current = cancelled; setValue({ key, job: cancelled }); }
    catch { setValue({ key, error: "取消结果未确认，请关闭预览；正式任务不受影响。" }); }
  }
  const result = value?.key === key ? value : undefined;
  return { job: result?.job, error: result?.error, pending: !!key && (!result?.job || result.job.status === "running") && !result?.error, playing, cancel };
}

export function RongjingOperationPage({ page, projectId, projectPath, capabilities, onOpenSettings, onBackground, active = true }: Props) {
  const operation = useRongjingOperation(projectId);
  const { job, busy, running, error, act, start, setError } = operation;
  const [images, setImages] = useState<SelectedImage[]>([]), [excluded, setExcluded] = useState<number[]>([]);
  const [folders, setFolders] = useState<{ name: string; images: SelectedImage[] }[]>([]), [folder, setFolder] = useState("");
  const [assets, setAssets] = useState<RongjingAsset[]>([]), [documentType, setDocumentType] = useState<"ppt" | "word">("ppt"), [maxPages, setMaxPages] = useState(17), [backend, setBackend] = useState("auto");
  const [backends, setBackends] = useState<string[]>([]);
  const [format, setFormat] = useState<"JPEG" | "PNG" | "original">("JPEG"), [strength, setStrength] = useState<"low" | "medium" | "high">("medium"), [previewMode, setPreviewMode] = useState("processed"), [previewIndex, setPreviewIndex] = useState(0);
  const [progress, setProgress] = useState<{ done: number; total: number }>();
  const [collage, setCollage] = useState<RongjingCollageTemplate>(defaultCollage), [savedTemplates, setSavedTemplates] = useState<RongjingCollageTemplate[]>([]), [templateName, setTemplateName] = useState(TEACHER_COVER_NAME), [confirmTrash, setConfirmTrash] = useState(false), [diversify, setDiversify] = useState<"none" | "low" | "medium" | "high">("none");
  const [collageFitMode, setCollageFitMode] = useState<CollageFitMode>("contain");
  const [collageBackground, setCollageBackground] = useState<{ backgroundId: string; previewUrl: string; name: string }>(), [backgroundBlur, setBackgroundBlur] = useState(32), [backgroundUploading, setBackgroundUploading] = useState(false);
  const [backgroundMode, setBackgroundMode] = useState<CollageAppearance['background']>('auto');
  const [textMode, setTextMode] = useState<CollageTextMode>('highlight');
  const [textAngle, setTextAngle] = useState<number>(teacherCoverStyle.angle);
  const [collageText, setCollageText] = useState(teacherCoverStyle.defaultText), [savedTexts, setSavedTexts] = useState<string[]>([]), [selectedSavedText, setSelectedSavedText] = useState(""), [textSize, setTextSize] = useState(72), [textColor, setTextColor] = useState('#080808');
  const [importedPptName, setImportedPptName] = useState(""), [firstImageAspect, setFirstImageAspect] = useState(16 / 9);
  const localUrls = useRef<string[]>([]), importRevision = useRef(0);
  const thumbnailStrip = useRef<HTMLDivElement>(null), [selectedImageIndex, setSelectedImageIndex] = useState(0);
  const [preparing, setPreparing] = useState('');
  const backgroundPicker = useRef<HTMLInputElement>(null);
  const backgroundRevision = useRef(0), currentProject = useRef(projectId);
  currentProject.current = projectId;
  const pathTab = page === "资料导出" ? "office" : page === "拼图" ? "collage" : page === "去水印" ? "dewatermark" : page === "AI 背景" ? "ai" : "batch";
  const [inputPath, setInputPath] = useState(() => rememberedPath(pathTab, "input"));
  useEffect(() => { setInputPath(rememberedPath(pathTab, "input")); }, [pathTab]);
  function rememberInput(directory: string) { setInputPath(directory); rememberPath(pathTab, "input", directory); }
  const [ai, setAI] = useState<RongjingAIInput>(initialAI), [selectedResults, setSelectedResults] = useState<number[]>([]);
  const enabled = page === "资料导出" ? capabilities.office : page === "拼图" ? capabilities.collage : page === "AI 背景" ? capabilities.aiBackground : capabilities.dewatermark;
  const blocked = busy || running || backgroundUploading || !enabled || !projectId;
  const [officeOutput, setOfficeOutput] = useState("");
  const [collageOutput, setCollageOutput] = useState("");
  const [watermarkOutput, setWatermarkOutput] = useState("");
  const [backgroundOutput, setBackgroundOutput] = useState("");
  useEffect(() => { backgroundRevision.current++; setCollageBackground(undefined); setBackgroundBlur(32); setBackgroundUploading(false); return () => { backgroundRevision.current++; importRevision.current++; localUrls.current.forEach(url => URL.revokeObjectURL(url)); localUrls.current = []; }; }, [projectId]);
  useEffect(() => { let active = true; void getWorkbenchApi().getRongjingCommonTexts().then(value => { if (active) setSavedTexts(value.texts); }).catch(() => { if (active) setError('常用文字读取失败，请检查本机存储'); }); return () => { active = false; }; }, []);
  useEffect(() => {
    const strip = thumbnailStrip.current;
    if (page !== '拼图' || !strip) return;
    const wheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? strip.clientWidth : 1);
      const next = Math.max(0, Math.min(strip.scrollWidth - strip.clientWidth, strip.scrollLeft + delta));
      if (next !== strip.scrollLeft) { event.preventDefault(); strip.scrollLeft = next; }
    };
    strip.addEventListener('wheel', wheel, { passive: false });
    return () => strip.removeEventListener('wheel', wheel);
  }, [page]);
  useEffect(() => { setSelectedImageIndex(0); setPreviewIndex(0); }, [projectId, folder, collage.rows, collage.cols, collage.layout, collage.outputCount]);
  function saveText() {
    const trimmed = collageText.trim();
    if (!trimmed) return;
    if (savedTexts.length >= 20 && !savedTexts.includes(trimmed)) { setError('常用文字已保存二十条，请先删除一条再保存；本次内容仍保留在编辑框。'); return; }
    const next = [trimmed, ...savedTexts.filter(value => value !== trimmed)];
    void act(async () => {
      const updated = (await getWorkbenchApi().saveRongjingCommonTexts(next)).texts;
      setSavedTexts(updated);
      setSelectedSavedText(trimmed);
    });
  }
  function removeSavedText() {
    if (!selectedSavedText) return;
    const next = savedTexts.filter(value => value !== selectedSavedText);
    void act(async () => {
      const updated = (await getWorkbenchApi().saveRongjingCommonTexts(next)).texts;
      setSavedTexts(updated);
      setSelectedSavedText("");
    });
  }
  async function uploadCollageBackground(file: File) {
    if (!projectId) return;
    const token = ++backgroundRevision.current, targetProject = projectId;
    setCollageBackground(undefined); setBackgroundUploading(true); setError("");
    try {
      const response = await getWorkbenchApi().uploadRongjingWorkspaceBackground(await readImage(file));
      if (token === backgroundRevision.current && currentProject.current === targetProject) { setCollageBackground({ ...response, name: file.name }); setBackgroundMode('image'); }
    } catch (reason) {
      if (token === backgroundRevision.current && currentProject.current === targetProject) setError(reason instanceof Error ? reason.message : "背景图片上传失败");
    } finally { if (token === backgroundRevision.current && currentProject.current === targetProject) setBackgroundUploading(false); }
  }
  useEffect(() => { setImages([]); setAssets([]); setFolders([]); setExcluded([]); setPreviewIndex(0); setSelectedResults([]); setImportedPptName(""); }, [projectId]);
  useEffect(() => { if (page === "拼图" && capabilities.collage) void act(async () => setSavedTemplates((await getWorkbenchApi().getRongjingCollageTemplates()).templates)); }, [page, capabilities.collage]);
  useEffect(() => { if (page === "资料导出" && capabilities.office) void act(async () => setBackends((await getWorkbenchApi().getRongjingOfficeBackends()).backends)); }, [page, capabilities.office]);
  useEffect(() => { setSelectedResults([]); }, [job?.id]);
  const activeImages = images.filter((_, index) => !excluded.includes(index));
  useEffect(() => {
    const firstUrl = activeImages[0]?.previewUrl;
    if (!firstUrl || typeof Image === "undefined") return;
    let alive = true;
    const probe = new Image();
    probe.onload = () => { if (alive && probe.naturalHeight > 0) setFirstImageAspect(probe.naturalWidth / probe.naturalHeight); };
    probe.src = firstUrl;
    return () => { alive = false; };
  }, [activeImages[0]?.previewUrl]);
  const candidateSource = images[previewIndex];
  const watermarkSource = candidateSource && (!("sourceId" in candidateSource.source) || candidateSource.source.sourceId !== "pending") ? candidateSource : undefined;
  const watermarkPreview = useRongjingPreview(projectId, watermarkSource ? { kind: "dewatermark", source: watermarkSource.source, strength } : null, active && page === "去水印" && !!capabilities.dewatermarkPreview, 250);
  useEffect(() => { watermarkPreview.playing(active && previewMode === "processed" && watermarkPreview.job?.status === "completed"); return () => watermarkPreview.playing(false); }, [active, previewMode, watermarkPreview.job?.previewId, watermarkPreview.job?.status, watermarkPreview.playing]);
  async function uploadImages(files: File[], directory = false) {
    if (!projectId) return;
    const owner = projectId, token = ++importRevision.current;
    await act(async () => {
      const selection = groupSelectedImages(files, directory);
      if (!selection.accepted) throw new Error("未找到可导入的图片；隐藏、临时和其它格式已跳过。");
      if (selection.groups.some(group => group.files.some(file => file.size > 20 * 1024 * 1024))) throw new Error('请选择 20 MB 以内的图片');
      localUrls.current.forEach(url => URL.revokeObjectURL(url)); localUrls.current = [];
      const groups = selection.groups.map(group => ({ name: group.name, images: group.files.map(file => {
        const previewUrl = URL.createObjectURL(file); localUrls.current.push(previewUrl);
        return { source: { sourceId: 'pending' }, previewUrl, name: file.name } as SelectedImage;
      }) }));
      setFolders(groups); setFolder(groups[0]!.name); setImages(groups[0]!.images); setExcluded([]); setPreviewIndex(0);
      const total = selection.groups.reduce((sum, group) => sum + group.files.length, 0);
      let done = 0;
      setProgress({ done, total });
      await mapConcurrent(selection.groups.flatMap((group, groupIndex) => group.files.map((file, index) => ({ file, groupIndex, index }))), imageImportConcurrency, async ({ file, groupIndex, index }) => {
        if (token !== importRevision.current || currentProject.current !== owner) return;
        const result = await getWorkbenchApi().uploadRongjingSource(owner, file, file.name);
        if (token !== importRevision.current || currentProject.current !== owner) return;
        groups[groupIndex]!.images[index] = { ...groups[groupIndex]!.images[index]!, source: { sourceId: result.sourceId } };
        setFolders(groups.map(group => ({ ...group, images: [...group.images] })));
        if (groupIndex === 0) setImages([...groups[0]!.images]);
        setProgress({ done: ++done, total });
      });
      if (token !== importRevision.current || currentProject.current !== owner) return;
      if (selection.skipped) setError(`已导入 ${selection.accepted} 张，跳过 ${selection.skipped} 项（隐藏、临时、其它格式或非直属层文件）。`);
    });
    if (token === importRevision.current) setProgress(undefined);
  }
  async function importPresentationNative() {
    if (!projectId) return;
    const bridge = getNativeBridge();
    if (!bridge?.importRongjingPresentation) return;
    const owner = projectId, token = ++importRevision.current;
    setPreparing("正在导入 PPT 并生成页图…");
    try {
      await act(async () => {
        const result = await bridge.importRongjingPresentation!(owner);
        if (!result || ("cancelled" in result && result.cancelled)) return;
        if (token !== importRevision.current || currentProject.current !== owner) return;
        if (!result.files.length) throw new Error("未从所选 PPT 导出可拼图的页面");
        localUrls.current.forEach(url => URL.revokeObjectURL(url)); localUrls.current = [];
        const imported: SelectedImage[] = result.files.map(entry => ({
          source: { sourceId: entry.sourceId },
          previewUrl: `/api/projects/${encodeURIComponent(owner)}/rongjing/sources/${encodeURIComponent(entry.sourceId)}`,
          name: entry.name,
        }));
        const groupName = result.group || "PPT 拼图";
        setImportedPptName(groupName);
        setFolders([{ name: groupName, images: imported }]);
        setFolder(groupName);
        setImages(imported);
        setExcluded([]);
        setPreviewIndex(0);
      });
    } finally {
      setPreparing("");
    }
  }
  async function uploadOffice(files: File[], forCollage = false) {
    if (!projectId) return;
    await act(async () => {
      const extension = forCollage || documentType === "ppt" ? /\.(pptx?|pptm)$/i : /\.(docx?|docm)$/i;
      const selected = files.filter(file => !file.name.startsWith(".") && !file.name.startsWith("~$") && extension.test(file.name));
      if (!selected.length) throw new Error(`请选择 ${forCollage ? "PPT" : documentType.toUpperCase()} 文件`);
      if (forCollage && selected.length > 1) throw new Error('拼图每次导入一个 PPT，多个文件请分别导入。');
      const uploaded: RongjingAsset[] = [];
      for (const file of selected) uploaded.push(await getWorkbenchApi().uploadRongjingAsset(projectId, file, "office"));
      setAssets(uploaded);
      if (forCollage) { const created = await getWorkbenchApi().runRongjingOperation(projectId, { kind: "office", assetIds: uploaded.map(asset => asset.assetId), documentType: "ppt", maxPages: 500, backend: "auto" }, "office-output"); operation.setJob(created); }
    });
  }
  useEffect(() => {
    if (page !== "拼图" || !assets.length || job?.status !== "completed" || !job.results.length) return;
    const imported = job.results.map(result => ({ source: { artifactId: result.artifactId, imageIndex: 0 }, previewUrl: result.previewUrl, name: result.imagePath.split("/").at(-1) ?? "页面" }));
    const groupName = assets[0]?.name.replace(/\.[^.]+$/, "") || "PPT 拼图";
    setImportedPptName(groupName);
    setFolders([{ name: groupName, images: imported }]); setFolder(groupName);
    setImages(imported); setAssets([]); setExcluded([]);
  }, [page, job?.status, job?.id]);
  const hasNativePresentationImport = Boolean(getNativeBridge()?.importRongjingPresentation);
  const imports = <>
    <div className="rj-actions rj-source-actions">
      <WorkbenchFileField compact buttonText="导入图片" ariaLabel={`${page}导入图片`} accept={IMAGE_ACCEPT} multiple disabled={blocked} defaultPath={inputPath} onPickedPath={rememberInput} onFiles={files => { setImportedPptName(""); void uploadImages(files); }} />
      <WorkbenchFileField compact buttonText="导入文件夹" ariaLabel={`${page}导入文件夹`} directory multiple disabled={blocked} defaultPath={inputPath} onPickedPath={rememberInput} onFiles={files => { setImportedPptName(""); void uploadImages(files, true); }} />
      {page === "拼图" && (hasNativePresentationImport
        ? <div className="wb-file wb-file--compact"><div className="wb-file__row"><button type="button" className="wb-file__button" aria-label="导入 PPT" disabled={blocked || !capabilities.office} onClick={() => void importPresentationNative()}>导入 PPT</button>{importedPptName && <span className="wb-file__selection" title={importedPptName}>{importedPptName}</span>}</div></div>
        : <WorkbenchFileField compact ariaLabel="导入 PPT" buttonText="导入 PPT" accept=".ppt,.pptx,.pptm" disabled={blocked || !capabilities.office} defaultPath={inputPath} onPickedPath={rememberInput} onFiles={files => void uploadOffice(files, true)} />)}
    </div>
    
    {(progress || images.length > 0) && <p className="rj-hint" role={progress ? "status" : undefined}>{progress ? `正在导入 ${progress.done} / ${progress.total} 张` : `已选 ${activeImages.length} / ${images.length} 张图片`}</p>}
    {folders.length > 1 && <Choice label="图片分组" value={folder} values={folders.map(group => [group.name, group.name])} disabled={busy || running} onChange={value => { setFolder(value); setImages(folders.find(group => group.name === value)!.images); setExcluded([]); }} />}
  </>;
  const outputSlot = page === "资料导出" ? "office-output" as const : page === "拼图" ? "collage-output" as const : page === "AI 背景" ? "ai-output" as const : "dewatermark-output" as const;
  const status = <JobResults projectId={projectId} projectPath={projectPath} outputSlot={outputSlot} job={job} error={error} onCancel={() => void operation.cancel()} />;
  const notice = <>{!enabled && <p className="rj-notice">当前图片处理资源尚不支持此页，请更新运行资源。</p>}{!projectId && <p className="rj-notice">请先选择项目，结果将保存在该项目。</p>}</>;

  if (page === "资料导出") return <div className="rj-split"><aside className="rj-parameters rj-parameters--office"><div className="rj-parameter-scroll">{notice}
    <h3>资料类型</h3><div className="rj-seg" role="group" aria-label="资料类型">{(["ppt", "word"] as const).map(value => <button type="button" key={value} disabled={busy || running} aria-pressed={documentType === value} onClick={() => { setDocumentType(value); setAssets([]); }}>{value === "ppt" ? "PPT" : "Word"}</button>)}</div>
    <h3>输入</h3><div className="rj-actions rj-actions--fill"><WorkbenchFileField compact ariaLabel="选择文件" buttonText="选择文件…" rongjingScope="office-input" accept={documentType === "ppt" ? ".ppt,.pptx,.pptm" : ".doc,.docx,.docm"} multiple disabled={blocked} defaultPath={inputPath} onPickedPath={rememberInput} onFiles={files => { void uploadOffice(files); }} /><WorkbenchFileField compact ariaLabel="选择文件夹" buttonText="选择文件夹…" rongjingScope="office-input" accept={documentType === "ppt" ? ".ppt,.pptx,.pptm" : ".doc,.docx,.docm"} multiple directory disabled={blocked} defaultPath={inputPath} onPickedPath={rememberInput} onFiles={files => { void uploadOffice(files); }} /></div>
    <h3>输出</h3><NumberField label="最多导出（页/文件）" value={maxPages} min={1} max={500} disabled={blocked} onChange={setMaxPages} /><Choice label="转换方式" value={backend} values={[["auto", "自动选择"], ...backends.filter(value => value === "libreoffice" || value.startsWith(documentType === "ppt" ? "ppt_" : "word_")).map(value => [value, ({ppt_mac:"PowerPoint（macOS）",ppt_com:"PowerPoint（Windows）",word_mac:"Word（macOS）",word_com:"Word（Windows）",libreoffice:"LibreOffice"} as Record<string,string>)[value] ?? value] as [string,string])]} onChange={setBackend} disabled={blocked} />{!backends.length && <p className="rj-hint">尚未检测到可用转换软件，请安装 Office 或 LibreOffice 后重试。</p>}</div>
    <footer className="rj-bottom rj-office-export"><RongjingOutputFolder scope="office" active={active} projectId={projectId} projectPath={projectPath} onDirectoryChange={setOfficeOutput} job={job} disabled={blocked} /><div className="rj-actions rj-actions--fill"><button type="button" disabled={!running} onClick={() => void operation.cancel()}>取消</button><button type="button" className="rj-primary" disabled={blocked || !assets.length || (requiresDesktopOutputFolder() && !officeOutput) || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 500} onClick={() => void start({ kind: "office", outputDirectory: officeOutput || undefined, assetIds: assets.map(asset => asset.assetId), documentType, maxPages, backend: backend as Extract<RongjingOperationInput, { kind: "office" }>["backend"] }, "office-output")}>开始导出</button></div></footer></aside>
    <main className="rj-canvas-main"><header className="rj-canvas-head"><h3>导出进度</h3><span className="rj-canvas-tip">{running ? "正在导出" : "尚未开始"}</span></header>{status}<ul className="rj-office-list">{assets.map(asset => <li key={asset.assetId}><span>{asset.name}</span><small>{running ? "处理中" : "等待处理"}</small></li>)}</ul>{!assets.length && <p className="rj-preview-empty">选择 PPT 或 Word 资料后显示在这里</p>}</main></div>;

  if (page === "拼图") {
    function change<K extends keyof RongjingCollageTemplate>(key: K, value: RongjingCollageTemplate[K]) { setCollage(current => ({ ...current, [key]: value })); }
    const appearance: CollageAppearance = { background: backgroundMode, backgroundUrl: collageBackground?.previewUrl, blur: backgroundBlur, fitMode: collageFitMode, textMode, textAngle, text: collageText, textColor, textSize };
    const ready = activeImages.length > 0 && activeImages.every(image => !('sourceId' in image.source) || image.source.sourceId !== 'pending');
    const previewCount = collageGroups(activeImages, collage).length;
    const savedTextOptions = [
      { value: "", label: savedTexts.length ? `选择常用文字（${savedTexts.length} 条）…` : "暂无已保存常用文字" },
      ...savedTexts.map(value => {
        const single = value.replace(/\s+/g, " / ");
        return { value, label: single.length > 26 ? `${single.slice(0, 26)}…` : single };
      }),
    ];
    async function exportAll(all = true) {
      if (!projectId) return;
      const owner = projectId;
      const inputs = await act(async () => {
        const calls: RongjingOperationInput[] = [];
        try {
          for (const group of all ? folders.map(group => group.name === folder ? { ...group, images: activeImages } : group) : [{ name: '拼图', images: activeImages }]) {
            if (group.images.some(image => 'sourceId' in image.source && image.source.sourceId === 'pending')) throw new Error('图片尚未导入完成，请重新导入后再导出');
            const chunks = collageGroups(group.images, collage), sources: RongjingSource[] = [];
            for (let index = 0; index < chunks.length; index++) {
              if (currentProject.current !== owner) throw new Error('项目已切换，本次导出已停止');
              setPreparing(`正在合成 ${group.name} · ${index + 1} / ${chunks.length}`);
              const result = await renderCollage(group.images, collage, appearance, index);
              const blob = await new Promise<Blob>((resolve, reject) => result.toBlob(value => value ? resolve(value) : reject(new Error('拼图编码失败')), 'image/png'));
              const uploaded = await getWorkbenchApi().uploadRongjingSource(owner, blob, `拼图-${index + 1}.png`);
              sources.push({ sourceId: uploaded.sourceId });
            }
            calls.push({ kind: 'collage', outputDirectory: collageOutput || undefined, sources, template: { ...collage, layout: 'grid', rows: 1, cols: 1, gap: 0, padding: 0, cellAspectRatio: 0, outputCount: 1 }, format: format === 'original' ? 'JPEG' : format, diversify, sourceName: group.name });
          }
          return calls;
        } finally { setPreparing(''); }
      });
      if (inputs && currentProject.current === owner) await operation.sequence(inputs, "collage-output");
    }
    return <div className="rj-split"><aside className="rj-parameters rj-parameters--collage"><div className="rj-parameter-scroll"><h3>输入来源</h3>{imports}<hr /><h3>拼图布局</h3><p className="rj-subhead">快捷预设</p><div className="rj-tags rj-tags--grid">{["2×1", "3×1", "4×1", "2×2", "3×2", "4×2"].map(value => <button type="button" key={value} disabled={blocked} onClick={() => { const [rows, cols] = value.split("×").map(Number); setCollage(current => ({ ...current, rows: rows!, cols: cols! })); }}>{value}</button>)}</div><button type="button" disabled={blocked || !activeImages.length} onClick={() => { const targetAspect = collage.outputHeight ? collage.outputWidth / collage.outputHeight : 3 / 4; const best = autoFitCollageGrid(activeImages.length, collage.outputCount, collage.layout, firstImageAspect, targetAspect); setCollage(current => ({ ...current, rows: best.rows, cols: best.cols })); }}>自动适配</button><div className="rj-row"><span className="rj-row__label">布局类型</span><div className="rj-seg" role="group" aria-label="布局类型"><button type="button" aria-pressed={collage.layout === "grid"} disabled={blocked} onClick={() => change("layout", "grid")}>普通网格</button><button type="button" aria-pressed={collage.layout === "hero"} disabled={blocked} onClick={() => change("layout", "hero")}>上大图</button></div></div><div className="rj-row"><span className="rj-row__label">图片适配</span><div className="rj-seg" role="group" aria-label="图片适配"><button type="button" aria-pressed={collageFitMode === "contain"} disabled={blocked} onClick={() => setCollageFitMode("contain")}>完整显示</button><button type="button" aria-pressed={collageFitMode === "cover"} disabled={blocked} onClick={() => setCollageFitMode("cover")}>铺满格子</button></div></div><div className="rj-field-grid"><NumberField label="下方行数" value={collage.rows} min={1} max={4} onChange={value => change("rows", value)} disabled={blocked} /><NumberField label="下方列数" value={collage.cols} min={1} max={6} onChange={value => change("cols", value)} disabled={blocked} /><NumberField label="间距（px）" value={collage.gap} max={200} onChange={value => { if (Number.isFinite(value)) change("gap", Math.max(0, Math.min(200, Math.round(value)))); }} disabled={blocked} /><NumberField label="边距（px）" value={collage.padding} max={40} onChange={value => change("padding", value)} disabled={blocked} /></div><Choice label="成品比例" value={collage.outputHeight ? String(collage.outputWidth / collage.outputHeight) : '0'} values={[["0.75", "3:4"], ["1", "1:1"], [String(4/3), "4:3"], [String(16/9), "16:9"], ["0", "随拼图内容"]]} onChange={value => change('outputHeight', Number(value) ? Math.round(collage.outputWidth / Number(value)) : 0)} disabled={blocked} /><Choice label="背景方式" value={backgroundMode} values={[["auto", "首张拼图自动模糊"], ["color", "纯色"], ["image", "自选背景图"]]} onChange={value => setBackgroundMode(value as CollageAppearance['background'])} disabled={blocked} /><Choice label="单元格比例" value={String(collage.cellAspectRatio)} values={[["0", "自适应"], [String(16/9), "16:9"], [String(4/3), "4:3"], ["0.75", "3:4"], ["1", "1:1"]]} onChange={value => { const ratio = Number(value); change("cellAspectRatio", ratio); setCollageFitMode(ratio > 0 ? "cover" : "contain"); }} disabled={blocked} /><WorkbenchColorField label="背景色" value={collage.backgroundColor} disabled={blocked} onChange={value => change("backgroundColor", value)} /><label>背景图片</label><input ref={backgroundPicker} aria-label="选择拼图背景图片" type="file" accept={IMAGE_ACCEPT} hidden disabled={blocked || !capabilities.collageBackground} onChange={event => { const file = event.target.files?.[0]; if (file) void uploadCollageBackground(file); event.target.value = ""; }} /><button type="button" disabled={blocked || !capabilities.collageBackground} onClick={() => backgroundPicker.current?.click()}>{collageBackground ? "更换背景图" : "选择背景图"}</button>{collageBackground && <div className="rj-background-sample"><img src={collageBackground.previewUrl} alt="拼图背景预览" /><p className="rj-hint">{collageBackground.name || "已选择背景图"}</p></div>}{!capabilities.collageBackground && <p className="rj-hint">当前图片处理资源不支持拼图背景，请更新运行资源。</p>}{(collageBackground || backgroundUploading) && <button type="button" disabled={busy || running} onClick={() => { backgroundRevision.current++; setCollageBackground(undefined); setBackgroundUploading(false); setBackgroundMode("auto"); setBackgroundBlur(32); }}>取消背景图</button>}<label>背景模糊（{backgroundBlur}）<input aria-label="背景模糊" type="range" style={{ accentColor: "var(--green)" }} min={0} max={50} step={1} value={backgroundBlur} disabled={blocked || backgroundMode === "color"} onChange={event => { const value = Number(event.target.value); if (Number.isFinite(value)) setBackgroundBlur(Math.max(0, Math.min(50, Math.round(value)))); }} /></label>{backgroundUploading && <p role="status">背景图片上传中…</p>}<hr /><h3>拼图文字</h3><div className="rj-seg rj-seg--text-mode" role="group" aria-label="文字样式">{([["none", "不加文字"], ["highlight", "黄底高亮条"], ["plain", "普通文字"]] as const).map(([value, label]) => <button type="button" key={value} aria-pressed={textMode === value} disabled={blocked} onClick={() => { setTextMode(value); if (value === "highlight") { if (textColor.toUpperCase() === "#FFFFFF") setTextColor("#080808"); if (textAngle === 0) setTextAngle(teacherCoverStyle.angle); } else if (value === "plain") { if (textColor.toUpperCase() === "#080808") setTextColor("#FFFFFF"); if (textAngle === teacherCoverStyle.angle) setTextAngle(0); } }}>{label}</button>)}</div>{textMode !== "none" && <><label>文字内容<textarea aria-label="拼图文字" value={collageText} maxLength={200} disabled={blocked} onChange={event => setCollageText(event.target.value)} placeholder="输入要放在拼图上的文字" /></label><div className="rj-field-grid"><NumberField label="文字大小" value={textSize} min={24} max={160} onChange={setTextSize} disabled={blocked} /><NumberField label="旋转角度（°）" value={textAngle} min={-45} max={45} onChange={value => { if (Number.isFinite(value)) setTextAngle(Math.max(-45, Math.min(45, Math.round(value)))); }} disabled={blocked} /></div><div className="rj-angle-row"><input aria-label="文字旋转角度" type="range" min={-45} max={45} step={1} value={textAngle} disabled={blocked} onChange={event => { const value = Number(event.target.value); if (Number.isFinite(value)) setTextAngle(Math.max(-45, Math.min(45, Math.round(value)))); }} /><button type="button" disabled={blocked || textAngle === 0} onClick={() => setTextAngle(0)}>回正</button></div><WorkbenchColorField label="文字颜色" value={textColor} onChange={setTextColor} disabled={blocked} /><label>常用文字<WorkbenchSelect label="常用文字" value={selectedSavedText} options={savedTextOptions} disabled={blocked || !savedTexts.length} onChange={value => { setSelectedSavedText(value); if (value) setCollageText(value); }} /></label><div className="rj-actions"><button type="button" disabled={blocked || !collageText.trim()} onClick={saveText}>保存为常用文字</button>{selectedSavedText && <button type="button" className="rj-danger-link" disabled={blocked} onClick={removeSavedText}>删除所选</button>}</div></>}<NumberField label="自动拆分（张）" value={collage.outputCount} min={1} max={Math.min(100, Math.max(1, activeImages.length))} onChange={value => { change("outputCount", Math.max(1, Math.min(100, Math.round(value) || 1))); setPreviewIndex(0); }} disabled={blocked} /><hr /><h3>拼图模板</h3><div className="rj-template-list">{savedTemplates.map(template => <button type="button" key={template.name} aria-selected={templateName === template.name} onClick={() => { setCollage(template); setTemplateName(template.name); if (template.name === TEACHER_COVER_NAME) { setBackgroundMode("auto"); setBackgroundBlur(teacherCoverStyle.blur); setCollageFitMode("contain"); setTextMode("highlight"); setTextAngle(teacherCoverStyle.angle); setTextColor("#080808"); setCollageText(teacherCoverStyle.defaultText); } }}>{template.name}</button>)}</div><input aria-label="拼图模板名称" placeholder="模板名称" value={templateName} disabled={blocked} onChange={event => setTemplateName(event.target.value)} /><div className="rj-actions"><button type="button" disabled={blocked || !templateName.trim()} onClick={() => void act(async () => { await getWorkbenchApi().saveRongjingCollageTemplate(templateName.trim(), { ...collage, name: templateName.trim() }); setSavedTemplates((await getWorkbenchApi().getRongjingCollageTemplates()).templates); })}>保存模板</button><button type="button" className="rj-danger-link" disabled={blocked || !savedTemplates.some(template => template.name === templateName)} onClick={() => setConfirmTrash(true)}>批量删除</button></div><hr /><Choice label="批次差异化" value={diversify} values={[["none", "关闭"], ["low", "轻"], ["medium", "中"], ["high", "强"]]} onChange={value => setDiversify(value as typeof diversify)} disabled={blocked} /></div></aside><main className="rj-placeholder-main">{notice}<CollagePreview images={activeImages} template={collage} appearance={appearance} index={Math.min(previewIndex, Math.max(0, previewCount - 1))} />{preparing && <p role="status">{preparing}</p>}<div className="rj-actions"><button type="button" disabled={!previewIndex} onClick={() => setPreviewIndex(index => index - 1)}>上一张</button><span>布局预览 {previewIndex + 1}</span><button type="button" disabled={previewIndex + 1 >= previewCount} onClick={() => setPreviewIndex(index => index + 1)}>下一张</button></div><h3 className="rj-strip-title">页面缩略图</h3><div ref={thumbnailStrip} className="rj-sort-thumbnails" aria-label="拼图页面缩略图">{images.map((image, index) => <div className="rj-thumbnail-item" key={image.previewUrl} draggable={!busy && !running} onDragStart={event => event.dataTransfer.setData("text/plain", String(index))} onDragOver={event => event.preventDefault()} onDrop={event => {
      event.preventDefault(); if (busy || running) return;
      const from = Number(event.dataTransfer.getData("text/plain")); if (!Number.isInteger(from) || !images[from]) return;
      const moved = [...images]; moved.splice(index, 0, moved.splice(from, 1)[0]!); setImages(moved);
      setFolders(current => current.map(group => group.name === folder ? { ...group, images: moved } : group));
      const moveIndex = (value: number) => value === from ? index : value > from && value <= index ? value - 1 : value < from && value >= index ? value + 1 : value;
      setExcluded(current => current.map(moveIndex)); setSelectedImageIndex(moveIndex);
    }}><button type="button" disabled={busy || running} aria-label={`查看第 ${index + 1} 张`} aria-pressed={selectedImageIndex === index} data-excluded={excluded.includes(index)} onClick={() => {
      setSelectedImageIndex(index); const activeIndex = activeImages.indexOf(image);
      if (activeIndex >= 0) setPreviewIndex(collageGroups(activeImages, collage).findIndex(group => group.includes(image)));
    }}><img loading="lazy" decoding="async" src={image.previewUrl} alt={image.name} /><small>{index + 1}{excluded.includes(index) ? "（已排除）" : ""}</small></button><label className="rj-check"><input type="checkbox" aria-label={`第 ${index + 1} 张参与拼图`} checked={!excluded.includes(index)} disabled={busy || running} onChange={() => setExcluded(current => current.includes(index) ? current.filter(value => value !== index) : [...current, index])} />参与拼图</label></div>)}</div>{status}<footer className="rj-export-bar"><RongjingOutputFolder scope="collage" active={active} projectId={projectId} projectPath={projectPath} defaultSubdir="visuals/拼图" onDirectoryChange={setCollageOutput} job={job} disabled={blocked} /><span className="rj-export-bar__gap" /><div className="rj-seg rj-seg--format" role="group" aria-label="格式">{([["JPEG", "JPEG"], ["PNG", "PNG"], ["original", "保持原格式"]] as const).map(([value, label]) => <button type="button" key={value} disabled={blocked} aria-pressed={format === value} onClick={() => setFormat(value)}>{label}</button>)}</div><button type="button" className="rj-primary" disabled={blocked || !ready} onClick={() => void exportAll(false)}>开始导出</button><button type="button" disabled={blocked || !ready || folders.length < 2} onClick={() => void exportAll()}>导出全部</button></footer></main>{confirmTrash && <ConfirmDialog open title="确认删除拼图模板" message={`确认删除拼图模板「${templateName}」？已有成品保留。`} variant="danger" busy={busy} confirmLabel="确认删除" onCancel={() => setConfirmTrash(false)} onConfirm={() => void act(async () => { await getWorkbenchApi().trashRongjingCollageTemplate(templateName, { confirm: true, expectedKey: templateName }); setSavedTemplates((await getWorkbenchApi().getRongjingCollageTemplates()).templates); setTemplateName(""); setConfirmTrash(false); })} />}</div>;
  }
  if (page === "AI 背景") {
    const isPaperTarget = ai.target === "文档纸张";
    const angles = isPaperTarget ? ["轻俯拍略左倾", "轻俯拍略右倾", "微仰拍透视", "居中偏上近景"] : ["轻侧拍左倾", "轻侧拍右倾", "近景微俯略偏", "近正面随手微偏"];
    const decors = isPaperTarget ? ["极简无杂物"] : ["转轴前迷你手办", "后方虚化绿萝水杯", "边框小贴纸+桌沿纸盒", "桌面迷你盲盒公仔", "极简素墙无摆件"];
    const groups: { field: "target" | "device" | "scene" | "light" | "angle" | "decor"; label: string; values: string[] }[] = [{ field: "target", label: "背景场景", values: Object.keys(devices) }, { field: "device", label: "主体类型", values: devices[ai.target]! }, { field: "scene", label: "环境位置", values: scenes[ai.target]! }, { field: "light", label: "灯光", values: lights[ai.target]! }, { field: "angle", label: "拍摄角度", values: angles }, { field: "decor", label: "桌面摆件", values: decors }];
    return <div className="rj-split"><aside className="rj-parameters rj-parameters--batch rj-parameters--ai"><div className="rj-parameter-scroll"><h3>AI 背景图</h3>{groups.map(group => <div key={group.field}><p className="rj-subhead">{group.label}</p><div className="rj-tags rj-tags--two">{group.values.map(value => <button type="button" key={value} disabled={blocked} aria-pressed={ai[group.field] === value} onClick={() => setAI(current => group.field === "target" ? { ...current, target: value, device: "", scene: "", light: "", angle: "", decor: value === "文档纸张" ? "极简无杂物" : "", greenscreen: value === "文档纸张" ? false : current.greenscreen, aspectRatio: value === "桌面显示器" || value === "近景平板/笔记本" || value === "文档纸张" ? "3:4" : current.aspectRatio } : { ...current, [group.field]: current[group.field] === value ? "" : value })}>{value}</button>)}</div></div>)}<label>额外描述（可选）<input value={ai.extra} disabled={blocked} placeholder={isPaperTarget ? "如：深灰羊毛毡、傍晚暖台灯、略右倾" : "如：暖色台灯、居家书桌"} onChange={event => setAI({ ...ai, extra: event.target.value })} /></label><div className="rj-field-grid"><NumberField label="生成张数" value={ai.count} min={1} max={8} onChange={value => setAI({ ...ai, count: value })} disabled={blocked} /><Choice label="图片比例" value={ai.aspectRatio} values={["3:4", "4:3", "1:1", "16:9"].map(value => [value, value])} onChange={value => setAI({ ...ai, aspectRatio: value as RongjingAIInput["aspectRatio"] })} disabled={blocked} /></div>{!isPaperTarget && <label className="rj-check"><input type="checkbox" checked={ai.greenscreen} disabled={blocked} onChange={event => setAI({ ...ai, greenscreen: event.target.checked })} />屏幕显示绿幕</label>}<button type="button" disabled={blocked} onClick={() => setAI(current => { const next = { ...current }; for (const group of groups.filter(group => group.field !== "target")) if (!next[group.field]) next[group.field] = group.values[Math.floor(Math.random() * group.values.length)]!; return next; })}>随机未选项</button></div><footer className="rj-bottom"><button type="button" className="rj-primary" disabled={blocked || !Number.isInteger(ai.count) || ai.count < 1 || ai.count > 8} onClick={() => void start({ kind: "ai-background", ...ai, outputDirectory: backgroundOutput || undefined }, "ai-output")}>开始生成</button><button type="button" className="rj-link" onClick={onOpenSettings}>API 配置</button></footer></aside><main className="rj-placeholder-main"><header className="rj-canvas-head"><h3>生成结果</h3></header>{notice}<JobResults projectId={projectId} projectPath={projectPath} outputSlot="ai-output" job={job} error={error} onCancel={() => void operation.cancel()} /><div className="rj-ai-selection">{job?.results.map((result, index) => <label key={result.id ?? result.artifactId} className="rj-check"><input type="checkbox" checked={selectedResults.includes(index)} onChange={event => setSelectedResults(event.target.checked ? [...selectedResults, index] : selectedResults.filter(value => value !== index))} />选择结果 {index + 1}</label>)}</div>{!job && <div className="rj-preview-empty">在左侧选择类型、场景等选项后点「开始生成」</div>}<footer className="rj-export-bar"><RongjingOutputFolder scope="ai" active={active} projectId={projectId} projectPath={projectPath} onDirectoryChange={setBackgroundOutput} job={job} disabled={blocked} /><span className="rj-export-bar__gap" /><button type="button" className="rj-primary" disabled={busy || !job || !selectedResults.length} onClick={() => void act(async () => { let first; for (const index of selectedResults) { const value = await getWorkbenchApi().useRongjingResultAsBackground(projectId!, job!.id, index); first ??= value; } if (first) onBackground({ ...first, category: ai.target }); })}>保存选中 → 跳转标注角点</button></footer></main></div>;
  }
  const result = watermarkPreview.job;
  return <div className="rj-split"><aside className="rj-parameters rj-parameters--watermark"><div className="rj-parameter-scroll"><h3>输入来源</h3>{imports}<hr /><h3>去水印强度</h3><div className="rj-seg" role="group" aria-label="去水印强度">{([['low', '轻'], ['medium', '中'], ['high', '强']] as const).map(([value,label]) => <button type="button" key={value} aria-pressed={strength === value} disabled={blocked} onClick={() => setStrength(value)}>{label}</button>)}</div><hr /><h3>预览图片</h3><div className="rj-template-list rj-template-list--tall">{images.map((image, index) => <button type="button" key={index} aria-selected={previewIndex === index} onClick={() => setPreviewIndex(index)}>{image.name}</button>)}</div></div></aside><main className="rj-placeholder-main">{notice}<header className="rj-canvas-head"><h3>处理预览</h3><div className="rj-seg rj-seg--inline" role="group" aria-label="预览对比"><button type="button" aria-pressed={previewMode === "original"} onClick={() => setPreviewMode("original")}>原图</button><button type="button" aria-pressed={previewMode === "processed"} onClick={() => setPreviewMode("processed")}>处理后</button></div></header><div className="rj-preview-empty">{previewMode === "processed" && result?.status === "completed" && result.previewUrl ? <img src={result.previewUrl} alt="处理后" /> : images[previewIndex] ? <><img src={images[previewIndex]!.previewUrl} alt="原图" />{previewMode === "processed" && <p>{watermarkPreview.pending ? "正在生成预览…" : !capabilities.dewatermarkPreview ? "当前资源未提供处理前预览" : result?.status === "cancelled" ? "预览已取消" : result?.status === "completed" ? "预览未返回图像" : "尚未生成处理预览"}</p>}</> : "选择图片后显示预览"}</div>{watermarkPreview.error && <p role="alert">{watermarkPreview.error}</p>}{result?.status === "failed" && <p role="alert">{result.error || "预览生成失败"}</p>}{status}<footer className="rj-export-bar"><RongjingOutputFolder scope="dewatermark" active={active} projectId={projectId} projectPath={projectPath} onDirectoryChange={setWatermarkOutput} job={job} disabled={blocked} /><span className="rj-export-bar__gap" /><div className="rj-seg rj-seg--format" role="group" aria-label="格式">{(["JPEG", "PNG"] as const).map(value => <button type="button" key={value} disabled={blocked} aria-pressed={format === value} onClick={() => setFormat(value)}>{value}</button>)}</div><button type="button" className="rj-primary" disabled={blocked || !activeImages.length} onClick={() => void start({ kind: "dewatermark", outputDirectory: watermarkOutput || undefined, sources: activeImages.map(image => image.source), strength, format }, "dewatermark-output")}>开始处理</button><button type="button" disabled={!running} onClick={() => void operation.cancel()}>取消</button></footer></main></div>;
}

export function RongjingVideoPage({ projectId, projectPath, capabilities, templates, onModeChange, active = true }: { active?: boolean; projectId: string | null; projectPath?: string; capabilities: Partial<typeof rongjingCapabilities>; templates: RongjingTemplateDTO[]; onModeChange: (mode: string) => void }) {
  const operation = useRongjingOperation(projectId);
  const [videos, setVideos] = useState<{ asset: RongjingAsset; keys: string[] }[]>([]);
  const [groups, setGroups] = useState<{ id: string; name: string; images: SelectedImage[]; keys: string[] }[]>([]);
  const [hold, setHold] = useState(2), [turn, setTurn] = useState(0.7), [fps, setFps] = useState(25), [direction, setDirection] = useState("right_to_left");
  const [musicMode, setMusicMode] = useState("none"), [volume, setVolume] = useState(35), [music, setMusic] = useState<{ id: string; name: string; duration: number; previewUrl?: string }[]>([]), [musicIds, setMusicIds] = useState<string[]>([]), [musicOpen, setMusicOpen] = useState(false);
  const [realism, setRealism] = useState(true), [strength, setStrength] = useState(70), [maxWidth, setMaxWidth] = useState("1920");
  const [videoOutput, setVideoOutput] = useState("");
  const [videoInputPath, setVideoInputPath] = useState(() => rememberedPath("video", "input"));
  function rememberVideoInput(directory: string) { setVideoInputPath(directory); rememberPath("video", "input", directory); }
  const [picker, setPicker] = useState<string | null>(null), [keys, setKeys] = useState<string[]>([]);
  const [previewRequested, setPreviewRequested] = useState<string | null>(null), [previewVersion, setPreviewVersion] = useState(0), [videoPlaybackError, setVideoPlaybackError] = useState("");
  const firstPageGroup = groups[0];
  const firstScreen = firstPageGroup?.keys.find(key => templates.some(template => template.key === key && template.templateType === "screen"));
  const previewInput: RongjingPreviewInput = { kind: "page-video", sources: firstPageGroup?.images.slice(0, 2).map(image => image.source) ?? [], templateKeys: firstScreen ? [firstScreen] : [], direction: direction as "right_to_left" | "left_to_right", realismEnabled: realism, realismStrength: strength, musicMode: musicMode as "none" | "fixed" | "random", musicIds, musicVolume: volume };
  const previewContext = JSON.stringify([projectId, previewInput]);
  const videoPreview = useRongjingPreview(projectId, previewRequested === previewContext ? previewInput : null, active && !!capabilities.pageVideoPreview, 0, previewVersion);
  const previewReady = !!projectId && !!firstScreen && !!firstPageGroup && firstPageGroup.images.length >= 2;
  useEffect(() => { setPreviewRequested(null); setVideoPlaybackError(""); }, [previewContext]);
  useEffect(() => { if (!active) setPreviewRequested(null); }, [active]);
  const busy = operation.busy || operation.running;
  useEffect(() => { setVideos([]); setGroups([]); }, [projectId]);
  async function importFiles(files: File[], directory = false) {
    if (!projectId || !files.length) return;
    await operation.act(async () => {
      const valid = files.filter(file => !file.name.startsWith(".") && !file.name.startsWith("~$"));
      const videoFiles = valid.filter(file => /\.(mp4|mov|m4v|avi|mkv|webm)$/i.test(file.name));
      if (videoFiles.length && valid.some(file => /\.(png|jpe?g|webp|bmp|tiff?)$/i.test(file.name))) throw new Error("真实视频与页面图片不能混合，请分别选择。");
      if (videoFiles.length) {
        if (!capabilities.video) throw new Error("当前资源不支持真实视频");
        const uploaded: typeof videos = [];
        for (const file of videoFiles) uploaded.push({ asset: await getWorkbenchApi().uploadRongjingAsset(projectId, file, "video"), keys: [] });
        setVideos(uploaded); setGroups([]);
      } else {
        if (!capabilities.pageVideo) throw new Error("当前资源不支持页面视频");
        const selected = groupSelectedImages(valid, directory); if (!selected.accepted) throw new Error("未找到可用页面图片");
        const uploaded: typeof groups = [];
        for (const group of selected.groups) { const images: SelectedImage[] = []; for (const file of group.files) { const result = await getWorkbenchApi().uploadRongjingSource(projectId, await readImage(file), file.name); images.push({ source: { sourceId: result.sourceId }, previewUrl: result.previewUrl, name: file.name }); } uploaded.push({ id: crypto.randomUUID(), name: group.name, images, keys: [] }); }
        setGroups(uploaded); setVideos([]);
      }
    });
  }
  async function importMusic(files: File[]) {
    if (!projectId) return;
    await operation.act(async () => {
      const selected = files.filter(file => (file.webkitRelativePath || file.name).split("/").every(part => !part.startsWith(".") && !part.startsWith("~$")) && /\.(mp3|wav|m4a|aac|flac|ogg|mp4|mov|m4v|avi|mkv|webm)$/i.test(file.name));
      if (!selected.length) throw new Error("未找到可导入的音频或视频。");
      for (const file of selected) {
        setMusic((await getWorkbenchApi().importRongjingMusic(projectId, file)).tracks);
      }
    });
  }
  async function start() {
    const options = { realismEnabled: realism, realismStrength: strength, maxWidth: Number(maxWidth) as 0 | 1920 | 2560 | 3840, outputDirectory: videoOutput || undefined };
    if (videos.length) { await operation.sequence(videos.map(row => ({ kind: "video", assetIds: [row.asset.assetId], templateKeys: row.keys, ...options })), "video-output"); return; }
    const selected = groups;
    await operation.start({ kind: "page-video", groups: selected.map(group => ({ id: group.id, name: group.name, sources: group.images.map(image => image.source), templateKeys: group.keys })), holdSeconds: hold, turnSeconds: turn, fps, direction: direction as "right_to_left" | "left_to_right", musicMode: musicMode as "none" | "fixed" | "random", musicIds, musicVolume: volume, ...options }, "video-output");
  }
  const ready = projectId && (videos.length ? videos.every(row => row.keys.length) : groups.length && groups.every(group => group.keys.length));
  return <div className="rj-split"><aside className="rj-parameters rj-parameters--batch"><header className="rj-mode-header"><h3>处理模式</h3><div className="rj-modes">{["图片文件夹", "图片批量", "视频文件"].map(value => <button type="button" key={value} disabled={busy} aria-pressed={value === "视频文件"} onClick={() => onModeChange(value)}>{value}</button>)}</div></header><div className="rj-parameter-scroll"><h3>输入来源</h3>{!projectId && <p className="rj-notice">请先选择项目。</p>}<div className="rj-actions rj-source-actions"><WorkbenchFileField compact ariaLabel="选择视频或页面图片" buttonText="选择视频或图片" accept={`video/*,${IMAGE_ACCEPT}`} multiple disabled={busy || !projectId || !(capabilities.video || capabilities.pageVideo)} defaultPath={videoInputPath} onPickedPath={rememberVideoInput} onFiles={files => { void importFiles(files); }} /><WorkbenchFileField compact ariaLabel="选择页面图片文件夹" buttonText="选择图片文件夹" accept={IMAGE_ACCEPT} multiple directory disabled={busy || !projectId || !capabilities.pageVideo} defaultPath={videoInputPath} onPickedPath={rememberVideoInput} onFiles={files => { void importFiles(files, true); }} /></div>{!videos.length && <><NumberField label="每页停留（秒）" value={hold} min={0.2} max={30} onChange={setHold} disabled={busy} /><NumberField label="翻页时长（秒）" value={turn} min={0.2} max={5} onChange={setTurn} disabled={busy} /><NumberField label="帧率" value={fps} min={12} max={60} onChange={setFps} disabled={busy} /><Choice label="翻页方向" value={direction} values={[["right_to_left", "从右向左（默认）"], ["left_to_right", "从左向右"]]} onChange={setDirection} disabled={busy} /><Choice label="背景音乐" value={musicMode} values={[["none", "不配乐"], ["fixed", "固定曲目"], ["random", "随机曲目"]]} onChange={setMusicMode} disabled={busy || !capabilities.bgm} /><NumberField label="音量（%）" value={volume} max={100} onChange={setVolume} disabled={busy || musicMode === "none"} /><button type="button" disabled={!capabilities.bgm || busy} onClick={() => void operation.act(async () => { setMusic((await getWorkbenchApi().listRongjingMusic()).tracks); setMusicOpen(true); })}>音乐库…</button><p className="rj-hint">已选 {musicIds.length} 首；真实视频保留原声。</p></>}<hr /><h3>输出设置</h3><label>导出到<RongjingOutputFolder scope="video" active={active} projectId={projectId} projectPath={projectPath} onDirectoryChange={setVideoOutput} job={operation.job} disabled={busy} /></label><Choice label="分辨率" value={maxWidth} values={[["0", "原始 / 模板尺寸"], ["1920", "1920 宽"], ["2560", "2560 宽"], ["3840", "3840 宽"]]} onChange={setMaxWidth} disabled={busy || !capabilities.resolution} /><label className="rj-check"><input type="checkbox" checked={realism} disabled={busy} onChange={event => setRealism(event.target.checked)} />实拍质感</label><NumberField label="强度" value={strength} max={100} onChange={setStrength} disabled={busy || !realism} /></div><footer className="rj-bottom"><button type="button" disabled={busy || !previewReady || !!videos.length || !capabilities.pageVideoPreview} onClick={() => { setPreviewRequested(previewContext); setPreviewVersion(value => value + 1); setVideoPlaybackError(""); }}>预览翻页</button><button type="button" className="rj-primary" disabled={busy || !ready} onClick={() => void start()}>开始合成</button>{operation.running && <button type="button" onClick={() => void operation.cancel()}>停止</button>}</footer></aside><main className="rj-batch-main"><h3>视频 / 页面序列与模板</h3><button type="button" disabled={busy || !(videos.length || groups.length)} onClick={() => { setPicker("all"); setKeys([]); }}>统一选模板…</button><table><thead><tr><th>输入（视频或页面序列）</th><th>大小 / 页面数</th><th>场景模板</th></tr></thead><tbody>{videos.map(row => <tr key={row.asset.assetId}><td>{row.asset.name}</td><td>{(row.asset.bytes / 1024 / 1024).toFixed(1)} MB</td><td><button type="button" disabled={busy} onClick={() => { setPicker(row.asset.assetId); setKeys(row.keys); }}>{row.keys.map(key => templates.find(template => template.key === key)?.name ?? key).join("、") || "选择模板…"}</button></td></tr>)}{groups.map(group => <tr key={group.id}><td>{group.name}</td><td>{group.images.length} 页</td><td><button type="button" disabled={busy} onClick={() => { setPicker(group.id); setKeys(group.keys); }}>{group.keys.map(key => templates.find(template => template.key === key)?.name ?? key).join("、") || "选择模板…"}</button></td></tr>)}</tbody></table><section aria-label="960 宽翻页预览">{videoPreview.pending && <><p role="status">正在生成翻页预览…{videoPreview.job?.progress ? `${videoPreview.job.progress.done} / ${videoPreview.job.progress.total}` : ""}</p><button type="button" onClick={() => void videoPreview.cancel()}>停止预览</button></>}{videoPreview.error && <p role="alert">{videoPreview.error}</p>}{videoPreview.job?.status === "cancelled" && <p role="status">翻页预览已取消。</p>}{videoPreview.job?.status === "failed" && <p role="alert">{videoPreview.job.error || "翻页预览失败"}</p>}{videoPreview.job?.status === "completed" && (videoPreview.job.previewUrl ? <video key={videoPreview.job.previewId} aria-label="翻页预览视频" controls src={videoPreview.job.previewUrl} onPlay={() => videoPreview.playing(true)} onPause={() => videoPreview.playing(false)} onEnded={() => videoPreview.playing(false)} onError={() => { videoPreview.playing(false); setVideoPlaybackError("未能播放预览，请重新生成。"); }} /> : <p role="alert">预览没有返回视频，请重新生成。</p>)}{videoPlaybackError && <p role="alert">{videoPlaybackError}</p>}{previewRequested && <button type="button" onClick={() => setPreviewRequested(null)}>关闭预览</button>}</section><JobResults projectId={projectId} projectPath={projectPath} outputSlot="video-output" job={operation.job} error={operation.error} onCancel={() => void operation.cancel()} /></main>{picker && <WorkbenchModal label="选择视频场景模板" onClose={() => setPicker(null)}><div className="rj-picker"><div className="rj-actions"><button type="button" onClick={() => setKeys(templates.filter(template => template.templateType === "screen").map(template => template.key))}>全选</button><button type="button" onClick={() => setKeys([])}>全不选</button></div>{templates.filter(template => template.templateType === "screen").map(template => <label className="rj-check" key={template.key}><input type="checkbox" checked={keys.includes(template.key)} onChange={event => setKeys(event.target.checked ? [...keys, template.key] : keys.filter(key => key !== template.key))} />{template.category} · {template.name}</label>)}<button type="button" onClick={() => { setVideos(videos.map(row => picker === "all" || picker === row.asset.assetId ? { ...row, keys } : row)); setGroups(groups.map(group => picker === "all" || picker === group.id ? { ...group, keys } : group)); setPicker(null); }}>确定</button></div></WorkbenchModal>}{musicOpen && <WorkbenchModal label="音乐库" onClose={() => setMusicOpen(false)}><div className="rj-picker"><WorkbenchFileField label="导入音频 / 视频" buttonText="选择文件" accept="audio/*,video/*" multiple disabled={busy || !projectId} defaultPath={videoInputPath} onPickedPath={rememberVideoInput} onFiles={files => { void importMusic(files); }} /><WorkbenchFileField label="导入文件夹" buttonText="选择文件夹" multiple directory disabled={busy || !projectId} defaultPath={videoInputPath} onPickedPath={rememberVideoInput} onFiles={files => { void importMusic(files); }} />{music.map(track => <label className="rj-check" key={track.id}><input type="checkbox" checked={musicIds.includes(track.id)} onChange={event => setMusicIds(event.target.checked ? [...musicIds, track.id] : musicIds.filter(id => id !== track.id))} />{track.name} · {Math.round(track.duration)} 秒{track.previewUrl && <audio controls preload="none" src={track.previewUrl} />}</label>)}{!music.length && <p>暂无音乐，可导入音频或视频的音轨。</p>}<button type="button" onClick={() => setMusicOpen(false)}>确定</button></div></WorkbenchModal>}</div>;
}
