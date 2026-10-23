import { useEffect, useMemo, useState } from "react";
import type { BootstrapState } from "../../shared/contracts.js";
import type { VisualArtifactGroup } from "@core/artifact-store.js";
import type { ProjectArtifactEntry } from "../../lib/workbench-api.js";
import { toFileUrl } from "../../lib/helpers.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";
import { projectContentApi, type ProjectContentItem } from "../../lib/project-content-api.js";
import { CONTENT_CREATION_TOOLS } from "./ContentCreationModule.js";
import { TEXT_TOOLS } from "./TextToolsModule.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import { RongjingComposePanel } from "../RongjingComposePanel.js";
import { ZhifaDraftPanel } from "../ZhifaDraftPanel.js";

const TEXT_TOOL_DIR_KIND: Record<string, (typeof TEXT_TOOLS)[number]["kind"]> = {
  translate: "translate", format: "format", html: "html", "url-to-markdown": "url2md", youtube: "youtube", images: "compress"
};

function toolName(item: ProjectContentItem): string {
  const visual = CONTENT_CREATION_TOOLS.find((tool) => tool.skillName === item.tool);
  if (visual) return visual.name;
  const text = TEXT_TOOLS.find((tool) => tool.kind === TEXT_TOOL_DIR_KIND[item.tool]);
  return text?.name ?? item.tool;
}

function formatTime(timestamp: number) {
  return new Date(timestamp).toLocaleString("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"
  });
}

export interface HistoryModuleProps {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  onShowToast: (msg: string) => void;
  onError: (msg: string) => void;
  onContinueEditing?: (item: VisualArtifactGroup) => void;
  onMobileDouyin?: (name:string,imagePaths:string[])=>void;
  onContinueContentEditing?: (item: ProjectContentItem) => void;
}

export function HistoryModule(props: HistoryModuleProps) {
  const [items, setItems] = useState<ProjectContentItem[]>([]);
  const [artifacts, setArtifacts] = useState<ProjectArtifactEntry[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [selectedText, setSelectedText] = useState("");
  const [filter, setFilter] = useState("all");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ProjectContentItem | null>(null);
  const [composeTarget, setComposeTarget] = useState<{ artifactId: string; images: string[] } | null>(null);
  const [draftTarget, setDraftTarget] = useState<string | null>(null);
  const selected = items.find((item) => item.id === selectedId) ?? items[0];
  const projectName = props.bootstrap?.projects.find((project) => project.id === props.selectedProjectId)?.name ?? "";
  const filters = useMemo(() => ["all", ...Array.from(new Set(items.map((item) => item.tool)))], [items]);
  const visible = filter === "all" ? items : items.filter((item) => item.tool === filter);

  useEffect(() => {
    let active = true;
    if (!props.selectedProjectId) { setItems([]); setArtifacts([]); setLoading(false); return; }
    setLoading(true);
    void Promise.all([
      projectContentApi.list(props.selectedProjectId),
      getWorkbenchApi().listProjectArtifacts(props.selectedProjectId)
    ]).then(([contents, artifactList]) => {
      if (!active) return;
      setItems(contents);
      setArtifacts(artifactList);
      setSelectedId(contents[0]?.id ?? "");
      setFilter("all");
    }).catch((error) => { if (active) props.onError(error instanceof Error ? error.message : String(error)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [props.selectedProjectId]);

  useEffect(() => {
    let active = true;
    setSelectedText("");
    if (!selected || selected.kind !== "text") return () => { active = false; };
    void projectContentApi.get(props.selectedProjectId, selected.id)
      .then((result) => { if (active) setSelectedText(result.text ?? ""); })
      .catch((error) => { if (active) props.onError(error instanceof Error ? error.message : String(error)); });
    return () => { active = false; };
  }, [props.selectedProjectId, selected?.id]);

  async function confirmItem() {
    if (!selected) return;
    setBusy(true);
    try {
      const item = await projectContentApi.confirm(props.selectedProjectId, selected.id);
      setItems((current) => current.map((entry) => entry.id === item.id ? item : entry));
      props.onShowToast("已确认成品");
    } catch (error) {
      props.onError(error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); }
  }

  async function deleteArtifact() {
    if (!pendingDelete) return;
    setBusy(true);
    try {
      const target = artifacts.find((entry) => entry.id === pendingDelete.artifactId);
      let result: { trashed: string[]; failed: { path: string; message: string }[] };
      if (target) {
        const paths = target.kind === "visual"
          ? [...target.imagePaths, ...target.promptPaths, ...target.pptxPaths, ...(target.editPath ? [target.editPath] : [])]
          : [target.path];
        result = await getWorkbenchApi().trashProjectArtifact({ projectId: props.selectedProjectId, paths });
      } else {
        result = await projectContentApi.trash(props.selectedProjectId, pendingDelete.id);
      }
      if (result.failed.length) {
        props.onError(`部分文件删除失败：${result.failed.map((entry) => entry.message).join("；")}`);
      } else {
        props.onShowToast("已删除，文件已移到废纸篓");
      }
      const [contents, artifactList] = await Promise.all([
        projectContentApi.list(props.selectedProjectId), getWorkbenchApi().listProjectArtifacts(props.selectedProjectId)
      ]);
      setItems(contents);
      setArtifacts(artifactList);
      if (!contents.some((entry) => entry.id === selectedId)) setSelectedId(contents[0]?.id ?? "");
    } catch (error) {
      props.onError(error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); setPendingDelete(null); }
  }

  if (!props.selectedProjectId) return <div className="history-shell"><div className="history-empty">请先选择一个项目</div></div>;
  const artifact = artifacts.find((entry) => entry.id === selected?.artifactId);
  const visual = artifact?.kind === "visual" ? artifact : undefined;
  const canDelete = Boolean(artifact) || selected?.tool === "创作会话";

  return <div className="history-shell history-workspace">
    <header className="history-header"><h2>创作记录</h2><p>「{projectName}」的内容与生成产物</p></header>
    {loading ? <div className="history-empty">正在加载…</div> : items.length === 0 ? <div className="history-empty">还没有内容记录</div> : <div className="history-workspace__panes">
      <section className="history-workspace__list" aria-label="历史列表">
        <div className="history-workspace__filters" role="group" aria-label="按工具筛选">
          {filters.map((tool) => <button key={tool} type="button" className={filter === tool ? "is-active" : ""} onClick={() => setFilter(tool)}>{tool === "all" ? "全部" : toolName({ tool } as ProjectContentItem)}</button>)}
        </div>
        <ul className="history-list">{visible.map((item) => <li key={item.id} className={`history-row${selected?.id === item.id ? " is-selected" : ""}`}>
          <button type="button" className="history-row__select" onClick={() => setSelectedId(item.id)} aria-label={`查看 ${item.title}`}>
            <span className="history-row__thumb">{item.preview ? <img src={toFileUrl(item.preview)} alt="" /> : <span className="history-row__thumb-icon">{item.kind === "pptx" ? "📊" : item.kind === "image" ? "🖼" : "📄"}</span>}</span>
            <span className="history-row__body"><span className="history-row__tool">{toolName(item)} · {item.title}</span><span className="history-row__time">{formatTime(item.timestamp)}</span></span>
            <span className="history-row__status">{item.status === "confirmed" ? "已确认" : "草稿"}</span>
          </button>
        </li>)}</ul>
      </section>
      {selected && <aside className="history-workspace__preview" aria-label="内容预览">
        <div className="history-workspace__preview-head"><h3>{selected.title}</h3><span>{selected.status === "confirmed" ? "已确认成品" : "草稿"}</span></div>
        <p className="history-workspace__meta">{toolName(selected)} · {formatTime(selected.timestamp)}</p>
        <div className="history-workspace__preview-body">
          {selected.kind === "text" ? <pre>{selectedText || "正在读取正文…"}</pre>
            : selected.preview ? <img src={toFileUrl(selected.preview)} alt={selected.title} />
              : <div className="history-workspace__file">{selected.kind === "pptx" ? "PPT 文件已保存，暂无页图预览" : "图片文件已保存"}<small>{selected.path}</small></div>}
        </div>
        <div className="history-workspace__actions">
          {artifact && selected.kind === "image" && <button type="button" className="studio-btn-ghost-sm" onClick={() => setDraftTarget(artifact.id)}>整理草稿</button>}
          {artifact && selected.kind === "image" && <button type="button" className="studio-btn-ghost-sm" onClick={() => setComposeTarget({ artifactId: artifact.id, images: artifact.kind === "visual" ? artifact.imagePaths : [artifact.path] })}>融景合成</button>}
          {selected.status !== "confirmed" && <button type="button" className="studio-btn-ghost-sm" disabled={busy} onClick={() => void confirmItem()}>确认成品</button>}
          {selected.kind==='image'&&props.onMobileDouyin&&<button type="button" className="studio-btn-ghost-sm" onClick={()=>props.onMobileDouyin?.(selected.title,visual?.imagePaths??[selected.path])}>存入抖音草稿</button>}
          {visual && CONTENT_CREATION_TOOLS.some((tool) => tool.skillName === visual.skillName) && <button type="button" className="studio-btn-ghost-sm" onClick={() => props.onContinueEditing?.(visual)}>继续编辑</button>}
          {!visual && props.onContinueContentEditing && <button type="button" className="studio-btn-ghost-sm" onClick={() => props.onContinueContentEditing?.(selected)}>继续编辑</button>}
          {canDelete && <button type="button" className="studio-btn-ghost-sm history-row__delete" onClick={() => setPendingDelete(selected)}>删除</button>}
        </div>
      </aside>}
    </div>}
    {composeTarget && <RongjingComposePanel projectId={props.selectedProjectId} artifactId={composeTarget.artifactId} images={composeTarget.images} onClose={() => setComposeTarget(null)} onCreated={() => { void Promise.all([projectContentApi.list(props.selectedProjectId), getWorkbenchApi().listProjectArtifacts(props.selectedProjectId)]).then(([contents, entries]) => { setItems(contents); setArtifacts(entries); }).catch((error) => props.onError(String(error.message ?? error))); }} />}
    {draftTarget && <ZhifaDraftPanel key={props.selectedProjectId + draftTarget} projectId={props.selectedProjectId} artifactId={draftTarget} onClose={() => setDraftTarget(null)} />}
    <ConfirmDialog open={pendingDelete !== null} title="确认删除这条生成记录" message="产物文件会移到废纸篓（可在废纸篓手动恢复），继续吗？" confirmLabel={busy ? "删除中…" : "移到废纸篓"} variant="danger" onCancel={() => setPendingDelete(null)} onConfirm={() => void deleteArtifact()} />
  </div>;
}
