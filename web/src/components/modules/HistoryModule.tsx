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

type OwnedContent = ProjectContentItem & { projectId: string };
type OwnedArtifact = ProjectArtifactEntry & { projectId: string };
function contentKey(item: { projectId: string; id: string }): string {
  return JSON.stringify([item.projectId, item.id]);
}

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
  onContinueEditing?: (item: VisualArtifactGroup & { projectId: string }) => void;
  onMobileDouyin?: (name: string, imagePaths: string[], sourceProjectId: string) => void;
  onContinueContentEditing?: (item: OwnedContent) => void;
}

export function HistoryModule(props: HistoryModuleProps) {
  const [items, setItems] = useState<OwnedContent[]>([]);
  const [artifacts, setArtifacts] = useState<OwnedArtifact[]>([]);
  const [loadErrors, setLoadErrors] = useState<string[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [selectedText, setSelectedText] = useState("");
  const [filter, setFilter] = useState("all");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<OwnedContent | null>(null);
  const [composeTarget, setComposeTarget] = useState<{ projectId: string; artifactId: string; images: string[] } | null>(null);
  const [draftTarget, setDraftTarget] = useState<{ projectId: string; artifactId: string } | null>(null);
  const selected = items.find((item) => contentKey(item) === selectedId) ?? items[0];
  const sources = useMemo(() => {
    const seen = new Set<string>();
    return [...Object.values(props.bootstrap?.businessWorkspaces ?? {}), ...(props.bootstrap?.projects ?? [])].filter(project => {
      if (project.status === "missing") return false;
      const path = project.path?.replace(/\\/g, "/").replace(/\/$/, "") || project.id;
      if (seen.has(path)) return false;
      seen.add(path);
      return true;
    });
  }, [props.bootstrap?.businessWorkspaces, props.bootstrap?.projects]);
  const filters = useMemo(() => ["all", ...Array.from(new Set(items.map((item) => item.tool)))], [items]);
  const visible = filter === "all" ? items : items.filter((item) => item.tool === filter);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadErrors([]);
    void Promise.all(sources.map(async project => {
      try {
        const [contents, artifactList] = await Promise.all([projectContentApi.list(project.id), getWorkbenchApi().listProjectArtifacts(project.id)]);
        return { contents: contents.map(item => ({ ...item, projectId: project.id })), artifacts: artifactList.map(item => ({ ...item, projectId: project.id })), error: "" };
      } catch (error) {
        return { contents: [], artifacts: [], error: `${project.name}：${error instanceof Error ? error.message : String(error)}` };
      }
    })).then(results => {
      if (!active) return;
      const contents = results.flatMap(result => result.contents).sort((a, b) => b.timestamp - a.timestamp);
      setItems(contents);
      setArtifacts(results.flatMap(result => result.artifacts));
      setLoadErrors(results.flatMap(result => result.error ? [result.error] : []));
      setSelectedId(current => contents.some(item => contentKey(item) === current) ? current : contents[0] ? contentKey(contents[0]) : "");
      setFilter("all");
    }).catch((error) => { if (active) props.onError(error instanceof Error ? error.message : String(error)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [sources]);

  useEffect(() => {
    let active = true;
    setSelectedText("");
    if (!selected || selected.kind !== "text") return () => { active = false; };
    void projectContentApi.get(selected.projectId, selected.id)
      .then((result) => { if (active) setSelectedText(result.text ?? ""); })
      .catch((error) => { if (active) props.onError(error instanceof Error ? error.message : String(error)); });
    return () => { active = false; };
  }, [selected?.projectId, selected?.id]);

  async function confirmItem() {
    if (!selected) return;
    setBusy(true);
    try {
      const item = await projectContentApi.confirm(selected.projectId, selected.id);
      setItems((current) => current.map((entry) => contentKey(entry) === contentKey(selected) ? { ...item, projectId: selected.projectId } : entry));
      props.onShowToast("已确认成品");
    } catch (error) {
      props.onError(error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); }
  }

  async function deleteArtifact() {
    if (!pendingDelete) return;
    setBusy(true);
    try {
      const sourceProjectId = pendingDelete.projectId;
      const target = artifacts.find((entry) => entry.projectId === sourceProjectId && entry.id === pendingDelete.artifactId);
      let result: { trashed: string[]; failed: { path: string; message: string }[] };
      if (target) {
        const paths = target.kind === "visual"
          ? [...target.imagePaths, ...target.promptPaths, ...target.pptxPaths, ...(target.editPath ? [target.editPath] : [])]
          : [target.path];
        result = await getWorkbenchApi().trashProjectArtifact({ projectId: sourceProjectId, paths });
      } else {
        result = await projectContentApi.trash(sourceProjectId, pendingDelete.id);
      }
      if (result.failed.length) {
        props.onError(`部分文件删除失败：${result.failed.map((entry) => entry.message).join("；")}`);
      } else {
        props.onShowToast("已删除，文件已移到废纸篓");
      }
      const [contents, artifactList] = await Promise.all([
        projectContentApi.list(sourceProjectId), getWorkbenchApi().listProjectArtifacts(sourceProjectId)
      ]);
      setItems(current => [...current.filter(entry => entry.projectId !== sourceProjectId), ...contents.map(item => ({ ...item, projectId: sourceProjectId }))].sort((a, b) => b.timestamp - a.timestamp));
      setArtifacts(current => [...current.filter(entry => entry.projectId !== sourceProjectId), ...artifactList.map(item => ({ ...item, projectId: sourceProjectId }))]);
    } catch (error) {
      props.onError(error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); setPendingDelete(null); }
  }

  const artifact = artifacts.find((entry) => entry.projectId === selected?.projectId && entry.id === selected?.artifactId);
  const visual = artifact?.kind === "visual" ? artifact : undefined;
  const canDelete = Boolean(artifact) || selected?.tool === "创作会话";

  return <div className="history-shell history-workspace">
    <header className="history-header"><h2>创作记录</h2><p>全部内容与生成产物</p></header>
    {loadErrors.map(error => <p key={error} role="alert">读取记录失败：{error}</p>)}
    {loading ? <div className="history-empty">正在加载…</div> : items.length === 0 ? <div className="history-empty">还没有内容记录</div> : <div className="history-workspace__panes">
      <section className="history-workspace__list" aria-label="历史列表">
        <div className="history-workspace__filters" role="group" aria-label="按工具筛选">
          {filters.map((tool) => <button key={tool} type="button" className={filter === tool ? "is-active" : ""} onClick={() => setFilter(tool)}>{tool === "all" ? "全部" : toolName({ tool } as ProjectContentItem)}</button>)}
        </div>
        <ul className="history-list">{visible.map((item) => <li key={contentKey(item)} className={`history-row${selected && contentKey(selected) === contentKey(item) ? " is-selected" : ""}`}>
          <button type="button" className="history-row__select" onClick={() => setSelectedId(contentKey(item))} aria-label={`查看 ${item.title}`}>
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
          {artifact && selected.kind === "image" && <button type="button" className="studio-btn-ghost-sm" onClick={() => setDraftTarget({ projectId: selected.projectId, artifactId: artifact.id })}>整理草稿</button>}
          {artifact && selected.kind === "image" && <button type="button" className="studio-btn-ghost-sm" onClick={() => setComposeTarget({ projectId: selected.projectId, artifactId: artifact.id, images: artifact.kind === "visual" ? artifact.imagePaths : [artifact.path] })}>融景合成</button>}
          {selected.status !== "confirmed" && <button type="button" className="studio-btn-ghost-sm" disabled={busy} onClick={() => void confirmItem()}>确认成品</button>}
          {selected.kind==='image'&&props.onMobileDouyin&&<button type="button" className="studio-btn-ghost-sm" onClick={()=>props.onMobileDouyin?.(selected.title,visual?.imagePaths??[selected.path],selected.projectId)}>存入抖音草稿</button>}
          {visual && CONTENT_CREATION_TOOLS.some((tool) => tool.skillName === visual.skillName) && <button type="button" className="studio-btn-ghost-sm" onClick={() => props.onContinueEditing?.(visual)}>继续编辑</button>}
          {!visual && props.onContinueContentEditing && <button type="button" className="studio-btn-ghost-sm" onClick={() => props.onContinueContentEditing?.(selected)}>继续编辑</button>}
          {canDelete && <button type="button" className="studio-btn-ghost-sm history-row__delete" onClick={() => setPendingDelete(selected)}>删除</button>}
        </div>
      </aside>}
    </div>}
    {composeTarget && <RongjingComposePanel projectId={composeTarget.projectId} artifactId={composeTarget.artifactId} images={composeTarget.images} onClose={() => setComposeTarget(null)} onCreated={() => {
      const sourceProjectId = composeTarget.projectId;
      void Promise.all([projectContentApi.list(sourceProjectId), getWorkbenchApi().listProjectArtifacts(sourceProjectId)]).then(([contents, entries]) => {
        setItems(current => [...current.filter(item => item.projectId !== sourceProjectId), ...contents.map(item => ({ ...item, projectId: sourceProjectId }))].sort((a, b) => b.timestamp - a.timestamp));
        setArtifacts(current => [...current.filter(item => item.projectId !== sourceProjectId), ...entries.map(item => ({ ...item, projectId: sourceProjectId }))]);
      }).catch(error => props.onError(error instanceof Error ? error.message : String(error)));
    }} />}
    {draftTarget && <ZhifaDraftPanel key={contentKey({ projectId: draftTarget.projectId, id: draftTarget.artifactId })} projectId={draftTarget.projectId} artifactId={draftTarget.artifactId} onClose={() => setDraftTarget(null)} />}
    <ConfirmDialog open={pendingDelete !== null} title="确认删除这条生成记录" message="产物文件会移到废纸篓（可在废纸篓手动恢复），继续吗？" confirmLabel={busy ? "删除中…" : "移到废纸篓"} variant="danger" onCancel={() => setPendingDelete(null)} onConfirm={() => void deleteArtifact()} />
  </div>;
}
