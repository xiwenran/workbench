import { useEffect, useMemo, useState } from "react";
import type { BootstrapState } from "../../shared/contracts.js";
import type { VisualArtifactGroup } from "@core/artifact-store.js";
import type { ProjectArtifactEntry } from "../../lib/workbench-api.js";
import { toFileUrl } from "../../lib/helpers.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";
import { projectContentApi, type OwnedProjectContent, type ProjectContentItem } from "../../lib/project-content-api.js";
import { isTauriRuntime } from "../../lib/tauri-bridge.js";
import { CONTENT_CREATION_TOOLS } from "./ContentCreationModule.js";
import { TEXT_TOOLS } from "./TextToolsModule.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import { ZhifaDraftPanel } from "../ZhifaDraftPanel.js";
import { WorkbenchSelect } from "../WorkbenchSelect.js";

const TEXT_TOOL_DIR_KIND: Record<string, (typeof TEXT_TOOLS)[number]["kind"]> = {
  translate: "translate", format: "format", html: "html", "url-to-markdown": "url2md", youtube: "youtube", images: "compress"
};

type OwnedContent = OwnedProjectContent;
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
  onContinueContentEditing?: (item: OwnedContent) => void | Promise<void>;
}

export function HistoryModule(props: HistoryModuleProps) {
  const [items, setItems] = useState<OwnedContent[]>([]);
  const [artifacts, setArtifacts] = useState<OwnedArtifact[]>([]);
  const [loadErrors, setLoadErrors] = useState<string[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [selectedText, setSelectedText] = useState("");
  const [filter, setFilter] = useState("all");
  const [range, setRange] = useState<"all" | "today" | "week">("all");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<OwnedContent | null>(null);
  const [draftTarget, setDraftTarget] = useState<{ projectId: string; artifactId: string } | null>(null);
  const sources = useMemo(() => {
    const seen = new Set<string>();
    const workspaces = props.bootstrap?.businessWorkspaces;
    const normalizePath = (path?: string) => path?.replace(/\\/g, "/").replace(/\/$/, "");
    const rongjingPath = normalizePath(workspaces?.rongjing?.path);
    return [...Object.values(workspaces ?? {}), ...(props.bootstrap?.projects ?? [])].filter(project => {
      if (project.status === "missing") return false;
      const projectPath = normalizePath(project.path);
      if (project.id === workspaces?.rongjing?.id || (rongjingPath && projectPath === rongjingPath)) return false;
      const path = projectPath || project.id;
      if (seen.has(path)) return false;
      seen.add(path);
      return true;
    });
  }, [props.bootstrap?.businessWorkspaces, props.bootstrap?.projects]);
  const filters = useMemo(() => ["all", ...Array.from(new Set(items.map((item) => item.tool)))], [items]);
  const since = range === "all" ? 0 : (() => { const day = new Date(); day.setHours(0, 0, 0, 0); return range === "today" ? day.getTime() : day.getTime() - ((day.getDay() + 6) % 7) * 86400_000; })();
  const visible = items.filter((item) => (filter === "all" || item.tool === filter) && item.timestamp >= since);
  const selected = visible.find((item) => contentKey(item) === selectedId) ?? visible[0];

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadErrors([]);
    if (isTauriRuntime()) {
      void projectContentApi.listAll().then(({ items: contents, errors }) => {
        if (!active) return;
        const sorted = [...contents].sort((a, b) => b.timestamp - a.timestamp);
        setItems(sorted);
        setArtifacts([]);
        setLoadErrors(errors);
        setSelectedId(current => sorted.some(item => contentKey(item) === current) ? current : sorted[0] ? contentKey(sorted[0]) : "");
        setFilter("all");
      }).catch((error) => { if (active) props.onError(error instanceof Error ? error.message : String(error)); })
        .finally(() => { if (active) setLoading(false); });
      return () => { active = false; };
    }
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
    if (!visible.some(item => contentKey(item) === contentKey(pendingDelete))) {
      setPendingDelete(null);
      return;
    }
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
      if (isTauriRuntime()) {
        const { items: nextItems } = await projectContentApi.listAll();
        setItems([...nextItems].sort((a, b) => b.timestamp - a.timestamp));
      } else {
        const [contents, artifactList] = await Promise.all([
          projectContentApi.list(sourceProjectId), getWorkbenchApi().listProjectArtifacts(sourceProjectId)
        ]);
        setItems(current => [...current.filter(entry => entry.projectId !== sourceProjectId), ...contents.map(item => ({ ...item, projectId: sourceProjectId }))].sort((a, b) => b.timestamp - a.timestamp));
        setArtifacts(current => [...current.filter(entry => entry.projectId !== sourceProjectId), ...artifactList.map(item => ({ ...item, projectId: sourceProjectId }))]);
      }
    } catch (error) {
      props.onError(error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); setPendingDelete(null); }
  }

  const artifact = artifacts.find((entry) => entry.projectId === selected?.projectId && entry.id === selected?.artifactId);
  const visual = artifact?.kind === "visual" ? artifact : undefined;
  const images = visual?.imagePaths.map(path => toFileUrl(path)) ?? selected?.imageUrls ?? [];
  const draftArtifactId = selected?.kind === "image" ? artifact?.id ?? (isTauriRuntime() ? selected.artifactId : undefined) : undefined;
  const canDelete = isTauriRuntime() ? Boolean(selected) : (Boolean(artifact) || selected?.tool === "创作会话");
  const previewSrc = (p?: string) => !p ? "" : p.startsWith("/api/") ? p : toFileUrl(p);

  return <div className="history-shell history-workspace">
    {loadErrors.map(error => <p key={error} role="alert">读取记录失败：{error}</p>)}
    {loading ? <div className="history-empty">正在加载…</div> : <div className="history-workspace__panes">
      <section className="history-workspace__list" aria-label="历史列表">
        <h2 className="history-workspace__title">创作记录</h2>
        <div className="history-workspace__filters">
          <div className="history-range" role="group" aria-label="按时间筛选">{([["all", "全部"], ["today", "今天"], ["week", "本周"]] as const).map(([value, label]) => <button key={value} type="button" aria-pressed={range === value} className={range === value ? "is-active" : ""} onClick={() => setRange(value)}>{label}</button>)}</div>
          <WorkbenchSelect label="按工具筛选" value={filter} options={filters.map((tool) => ({ value: tool, label: tool === "all" ? "全部工具" : toolName({ tool } as ProjectContentItem) }))} onChange={setFilter} />
        </div>
        <ul className="history-list">{visible.map((item) => <li key={contentKey(item)} className={`history-row${selected && contentKey(selected) === contentKey(item) ? " is-selected" : ""}`}>
          <button type="button" className="history-row__select" onClick={() => setSelectedId(contentKey(item))} aria-label={`查看 ${item.title}`}>
            <span className="history-row__thumb">{item.preview ? <img src={previewSrc(item.preview)} alt="" /> : <span className="history-row__thumb-icon">{item.kind === "pptx" ? "📊" : item.kind === "image" ? "🖼" : "📄"}</span>}</span>
            <span className="history-row__body"><span className="history-row__tool">{toolName(item)} · {item.title}</span><span className="history-row__time">{formatTime(item.timestamp)}</span></span>
            <span className="history-row__status">{item.status === "confirmed" ? "已确认" : "草稿"}</span>
          </button>
        </li>)}{!visible.length && <li className="history-empty">{items.length ? "没有符合筛选的记录" : "还没有内容记录"}</li>}</ul>
      </section>
      {!selected && <aside className="history-workspace__preview" aria-label="内容预览"><h2 className="history-workspace__title">内容预览</h2><div className="history-empty">暂无选中的记录</div></aside>}
      {selected && <aside className="history-workspace__preview" aria-label="内容预览">
        <h2 className="history-workspace__title">内容预览</h2>
        <div className="history-preview-grid">
        <div className={`history-workspace__preview-body${selected.kind === "text" ? " is-text" : selected.preview ? "" : " is-file"}`}>
          {selected.kind === "text" ? <pre>{selectedText || "正在读取正文…"}</pre>
            : selected.preview ? <img src={previewSrc(selected.preview)} alt={selected.title} />
              : <div className="history-workspace__file">{selected.kind === "pptx" ? "PPT 文件已保存，暂无页图预览" : "图片文件已保存"}<small>{selected.path}</small></div>}
        </div>
          <section className="history-info">
            <div className="history-info__head">
              <div><h3>{selected.title}</h3><p className="history-workspace__meta">{toolName(selected)} · {formatTime(selected.timestamp)} · {selected.status === "confirmed" ? "已确认成品" : "草稿"}</p></div>
              <div className="history-workspace__actions">
                {visual && CONTENT_CREATION_TOOLS.some((tool) => tool.skillName === visual.skillName) && <button type="button" className="history-action--primary" onClick={() => props.onContinueEditing?.(visual)}>继续编辑</button>}
                {!visual && props.onContinueContentEditing && <button type="button" className="history-action--primary" disabled={busy} onClick={() => {
                  setBusy(true);
                  void Promise.resolve(props.onContinueContentEditing?.(selected)).catch(error => props.onError(String(error))).finally(() => setBusy(false));
                }}>继续编辑</button>}
                {canDelete && <button type="button" className="history-row__delete" onClick={() => setPendingDelete(selected)}>删除</button>}
              </div>
            </div>
            <section className="history-facts-card">
              <h4>生成说明</h4>
              <dl className="history-facts"><div><dt>工具</dt><dd>{toolName(selected)}</dd></div><div><dt>时间</dt><dd>{formatTime(selected.timestamp)}</dd></div>{images.length > 0 && <div><dt>张数</dt><dd>{images.length} 张</dd></div>}<div><dt>保存位置</dt><dd title={selected.path}>{selected.path}</dd></div></dl>
              {(draftArtifactId || selected.status !== "confirmed") && <div className="history-workspace__actions history-facts-card__actions">
                {selected.status !== "confirmed" && <button type="button" disabled={busy} onClick={() => void confirmItem()}>确认成品</button>}
                {draftArtifactId && <button type="button" onClick={() => setDraftTarget({ projectId: selected.projectId, artifactId: draftArtifactId })}>整理草稿</button>}
              </div>}
            </section>
          </section>
        </div>
        {images.length > 1 && <section className="history-batch"><h4>同批产物</h4><div>{images.map((url) => <img key={url} src={url} alt="" />)}</div></section>}
      </aside>}
    </div>}
    {draftTarget && <ZhifaDraftPanel key={contentKey({ projectId: draftTarget.projectId, id: draftTarget.artifactId })} projectId={draftTarget.projectId} artifactId={draftTarget.artifactId} onClose={() => setDraftTarget(null)} />}
    <ConfirmDialog open={pendingDelete !== null} title="确认删除这条生成记录" message="产物文件会移到废纸篓（可在废纸篓手动恢复），继续吗？" confirmLabel={busy ? "删除中…" : "移到废纸篓"} variant="danger" onCancel={() => setPendingDelete(null)} onConfirm={() => void deleteArtifact()} />
  </div>;
}
