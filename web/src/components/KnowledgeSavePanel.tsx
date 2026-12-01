import { useEffect, useRef, useState } from "react";
import { WorkbenchSelect } from "./WorkbenchSelect.js";
import { KnowledgeApiError, knowledgeApi, type KnowledgeSavePreview, type KnowledgeSaveResult, type KnowledgeMocPreview, type EchoSyncRoutes, type EchoSyncPreview } from "../lib/knowledge-api.js";
import { projectContentApi, type ProjectContentItem } from "../lib/project-content-api.js";
import { isTauriRuntime } from "../lib/tauri-bridge.js";
import type { KnowledgePreparationHandoff } from "../lib/conversation-api.js";

export interface KnowledgeSaveHandoff { requestId: string; projectId: string; contentId: string; createdAt: number; suggestedDirectory?: string; suggestedName?: string; directorySuggestion?: string; hostSyncRouteId?: string }
export function KnowledgeSavePanel({ projectId, handoff, onHandoffConsumed, onPreparation }: { projectId: string; handoff?: KnowledgeSaveHandoff | null; onHandoffConsumed?: (requestId: string) => void; onPreparation?: (value: KnowledgePreparationHandoff) => void }) {
  const [contents, setContents] = useState<ProjectContentItem[]>([]);
  const [pipelineConstraint, setPipelineConstraint] = useState<{ targetPath: string; layer: string } | null>(null);
  const [pipelineChecking, setPipelineChecking] = useState(false);
  const [contentId, setContentId] = useState("");
  const [directories, setDirectories] = useState<string[]>([]);
  const [directory, setDirectory] = useState("");
  const [children, setChildren] = useState<string[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [existingPath, setExistingPath] = useState("");
  const [operation, setOperation] = useState<"create_only" | "append" | "replace_zone" | "pitfall" | "standard" | "sync">("create_only");
  const [syncRoutes, setSyncRoutes] = useState<EchoSyncRoutes | null>(null);
  const [routeId, setRouteId] = useState("");
  const [syncPreview, setSyncPreview] = useState<EchoSyncPreview | null>(null);
  const [relationshipChecked, setRelationshipChecked] = useState(false);
  const [anchors, setAnchors] = useState<string[]>([]); const [anchor, setAnchor] = useState("");
  const [name, setName] = useState("");
  const [preview, setPreview] = useState<KnowledgeSavePreview | null>(null);
  const [result, setResult] = useState<(KnowledgeSaveResult & { backupPath?: string; receiptPath?: string }) | null>(null);
  const [mocPaths, setMocPaths] = useState<string[] | null>(null);
  const [mocPath, setMocPath] = useState("");
  const [mocPreview, setMocPreview] = useState<Extract<KnowledgeMocPreview, { status: "preview" }> | null>(null);
  const [mocResult, setMocResult] = useState<KnowledgeSaveResult | null>(null);
  const [mocNotice, setMocNotice] = useState("");
  const [mocFailure, setMocFailure] = useState<KnowledgeApiError | null>(null);
  const [error, setError] = useState("");
  const [connectionNotice, setConnectionNotice] = useState("");
  const [partial, setPartial] = useState<string[]>([]);
  const [saveFailure, setSaveFailure] = useState<KnowledgeApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true); const lock = useRef(false); const revision = useRef(0);
  // 父组件消费交接后清空参数，保持请求身份，避免重新加载把已选草稿清空。
  const lastHandoffId = useRef("");
  if (handoff) lastHandoffId.current = handoff.requestId;
  function clearMoc() { setMocPaths(null); setMocPath(""); setMocPreview(null); setMocResult(null); setMocNotice(""); setMocFailure(null); }
  function clear() { ++revision.current; setPreview(null); setSyncPreview(null); setRelationshipChecked(false); setResult(null); setError(""); setPartial([]); setSaveFailure(null); clearMoc(); }
  async function runMoc(action: (id: number) => Promise<void>) {
    if (lock.current) return;
    lock.current = true; const id = ++revision.current; setBusy(true); setMocNotice(""); setMocFailure(null);
    try { await action(id); }
    catch (cause) { if (current(id)) { setMocPreview(null); setMocNotice(cause instanceof Error ? cause.message : String(cause)); setMocFailure(cause instanceof KnowledgeApiError ? cause : null); } }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  }
  async function run(action: (id: number) => Promise<void>) {
    if (lock.current) return;
    lock.current = true; const id = ++revision.current; setBusy(true); setError(""); setPartial([]); setSaveFailure(null);
    try { await action(id); }
    catch (cause) { if (mounted.current && id === revision.current) { setPreview(null); setSyncPreview(null); setRelationshipChecked(false); setResult(null); setError(cause instanceof Error ? cause.message : String(cause)); setPartial(cause instanceof KnowledgeApiError ? cause.partialCreatedPaths : []); setSaveFailure(cause instanceof KnowledgeApiError ? cause : null); } }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  }
  const current = (id: number) => mounted.current && id === revision.current;
  const sectionMode = operation === "pitfall" || operation === "standard";
  const boundRoute = contents.find(item => item.id === contentId)?.source?.hostSyncContext?.routeId;
  const allowedSyncRoutes = syncRoutes?.routes.filter(route => !boundRoute || route.routeId === boundRoute) ?? [];
  async function readSections(target: string, type: "pitfall" | "standard", id: number) {
    setAnchors([]); setAnchor("");
    if (!directories.some(dir => dir === "." || target.startsWith(dir + "/"))) throw new Error(`目标 ${target} 不在已授权目录内，本次不会读取或写入；请先在设置中明确授权对应目录。`);
    const value = await knowledgeApi.saveSections({ targetPath: target, captureType: type });
    if (current(id)) { setAnchors(value.anchors); if (!value.anchors.length) throw new Error("目标页没有可唯一定位的真实章节，请核对页面结构。"); }
  }
  async function folder(target: string, id: number) {
    const listed = await knowledgeApi.list(target);
    if (!current(id)) return;
    if (listed.truncated) throw new Error("目录清单已截断，请在设置中授权更具体的目录后重新读取。");
    setDirectory(target); setChildren(listed.entries.filter((entry) => entry.type === "directory").map((entry) => entry.path));
    setFiles(listed.entries.filter((entry) => entry.type === "file").map((entry) => entry.path)); setExistingPath(""); setAnchors([]); setAnchor("");
  }
  async function refresh(id: number, incoming?: KnowledgeSaveHandoff | null) {
    clearMoc();
    setSyncPreview(null); setRelationshipChecked(false); setRouteId(""); setSyncRoutes(null);
    if (incoming) { setName(""); setOperation("create_only"); }
    setPreview(null); setResult(null); setContents([]); setDirectories([]); setDirectory(""); setChildren([]); setFiles([]); setExistingPath(""); setAnchors([]); setAnchor(""); setContentId(""); setConnectionNotice("");
    if (incoming && incoming.projectId !== projectId) throw new Error("项目已切换，请回到原项目重新选择草稿。");
    if (incoming && (Date.now() - incoming.createdAt > 10 * 60 * 1000 || incoming.createdAt > Date.now())) throw new Error("草稿交接已过期，请重新选择项目草稿。");
    const status = await knowledgeApi.status();
    if (!current(id)) return;
    if ((!status.configured && status.connection === null) || (status.connection && !status.connection.enabled)) {
      setConnectionNotice("请先在设置中连接并启用知识库，再选择保存目录。");
      return;
    }
    if (!status.connection?.enabled || !status.health.ok) throw new Error(status.health.error || "请先在设置中连接知识库并选择允许目录。");
    const items = await projectContentApi.list(projectId);
    if (!current(id)) return;
    setContents(items.filter((item) => item.kind === "text" && item.tool === "创作会话"));
    if (incoming && !items.some((item) => item.id === incoming.contentId && item.kind === "text" && item.tool === "创作会话")) throw new Error("交接草稿已不存在或不再是会话文字，请重新选择草稿。");
    setDirectories(status.connection.allowedDirectories);
    await folder(status.connection.allowedDirectories[0]!, id);
    if (incoming && current(id)) {
      if (Date.now() - incoming.createdAt > 10 * 60 * 1000) throw new Error("草稿交接已过期，请重新选择项目草稿。");
      setContentId(incoming.contentId);
      if (incoming.hostSyncRouteId) {
        const source = items.find(item => item.id === incoming.contentId)?.source?.hostSyncContext;
        if (!source || source.routeId !== incoming.hostSyncRouteId) throw new Error("同步稿件缺少真实宿主来源，请返回会话重新保存。");
        const routes = await knowledgeApi.syncRoutes();
        if (!routes.routes.some(route => route.routeId === source.routeId)) throw new Error("原同步关系当前不可用，请返回会话重新核对。");
        if (current(id)) { setOperation("sync"); setSyncRoutes(routes); setRouteId(source.routeId); }
      }
      if (incoming.suggestedName && /^[^\x00-\x1f\x7f/\\<>:"|?*]+\.md$/.test(incoming.suggestedName) && !/^\s|[.\s]$/.test(incoming.suggestedName) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(incoming.suggestedName)) setName(incoming.suggestedName);
      if (incoming.suggestedDirectory && !incoming.suggestedDirectory.split("/").some(part => part === ".." || part === "") && status.connection.allowedDirectories.some(dir => dir === "." || incoming.suggestedDirectory === dir || incoming.suggestedDirectory!.startsWith(`${dir}/`))) await folder(incoming.suggestedDirectory, id);
      else if (incoming.directorySuggestion) setConnectionNotice(`计划建议目录：${incoming.directorySuggestion}。请在已授权目录中选择保存位置。`);
    }
    if (operation === "sync" && !incoming) { const routes = await knowledgeApi.syncRoutes(); if (current(id)) setSyncRoutes(routes); }
  }
  useEffect(() => {
    mounted.current = true;
    const incoming = handoff;
    const id = ++revision.current;
    if (projectId) {
      setBusy(true); setError("");
      void refresh(id, incoming).catch((cause) => { if (current(id)) setError(cause instanceof Error ? cause.message : String(cause)); })
        .finally(() => { if (current(id)) { setBusy(false); if (incoming) onHandoffConsumed?.(incoming.requestId); } });
    }
    return () => { mounted.current = false; ++revision.current; };
  }, [projectId, handoff?.requestId ?? lastHandoffId.current]);
  useEffect(() => {
    let cancelled = false; setPipelineConstraint(null);
    if (!projectId || !contentId) { setPipelineChecking(false); return; }
    setPipelineChecking(true); setPreview(null); setSyncPreview(null);
    void knowledgeApi.pipelineConstraint(projectId, contentId).then(value => {
      if (cancelled) return;
      setPipelineConstraint(value);
      if (value) { setOperation('create_only'); const split = value.targetPath.lastIndexOf('/'); setDirectory(split < 0 ? '.' : value.targetPath.slice(0, split)); setName(value.targetPath.slice(split + 1)); setChildren([]); }
    }).catch(cause => { if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause)); }).finally(() => { if (!cancelled) setPipelineChecking(false); });
    return () => { cancelled = true; };
  }, [projectId, contentId]);
  const targetPath = operation !== "create_only" ? existingPath : directory === "." ? name : `${directory}/${name}`;
  const authorizedRoot = directories.filter((allowed) => allowed === "." || directory === allowed || directory.startsWith(allowed + "/"))
    .sort((a, b) => b.length - a.length)[0] ?? "";
  const parent = directory.includes("/") ? directory.slice(0, directory.lastIndexOf("/")) : ".";
  const canGoUp = directory && parent !== directory && directories.some((allowed) => allowed === "." || parent === allowed || parent.startsWith(allowed + "/"));
  return <section className="knowledge-library-panel" aria-label="草稿确认入库">
    <h4>把项目草稿存为知识页</h4>
    
    <p className="muted">{operation === "sync" ? "核对原规则、完整草稿和固定同步区后确认写入。来源规则、映射、稿件或知识页变化后需要重新预览。" : sectionMode ? "本次在已有知识页的选定章节末尾补充。原记录流程可能统一行尾格式，请核对完整原文、新增内容、最终正文与差异；原文变化后需要重新预览。" : operation === "replace_zone" ? "本次只更新选中页面已有的当前状态区，区外内容保持。原文变化后需要重新预览；页面缺少当前状态区时无法更新。" : operation === "append" ? "本次只在选中的已有知识页末尾追加，原文保留。其他程序修改页面后需要重新预览；若写入期间出现变化，会提示核对文件。" : "本次新建这一篇，不改变知识库只读连接。"}{operation !== "sync" && " 保存成功后可另行确认加入已有项目导航页。此处用于手动保存草稿；收件箱条目可通过沉淀入口逐条审阅确认。"}</p>
    {pipelineConstraint && <p role="status">此管线稿件用于新建记录，允许目标：{pipelineConstraint.targetPath}。</p>}
    {connectionNotice && <p className="muted" role="status">{connectionNotice}</p>}
    {!projectId ? <p>请先选择一个工作台项目，再读取已保存的草稿。</p> : <>
      <button className="ghost-button" disabled={busy} onClick={() => void run(refresh)}>刷新项目草稿与目录</button>
      <label className="field-label">保存方式<WorkbenchSelect label="知识页保存方式" value={operation} disabled={busy || pipelineChecking || !!pipelineConstraint} onChange={(value) => { clear(); setOperation(value as typeof operation); setExistingPath(""); setAnchors([]); setAnchor(""); setRouteId(""); setSyncRoutes(null); if (value === "sync") void run(async id => { const routes = await knowledgeApi.syncRoutes(); if (current(id)) setSyncRoutes(routes); }); if (value === "standard") { setExistingPath("规范/内容系统总规范.md"); void run(id => readSections("规范/内容系统总规范.md", "standard", id)); } }} options={[{ value: "create_only", label: "新建一篇知识页" }, { value: "append", label: "追加到已有知识页" }, { value: "replace_zone", label: "更新当前状态区" }, { value: "pitfall", label: "记录项目踩坑" }, { value: "standard", label: "补充内容规范" }, { value: "sync", label: "同步规则对应的知识区" }]} /></label>
      <label className="field-label">项目草稿<WorkbenchSelect label="入库项目草稿" value={contentId} disabled={busy} onChange={(value) => { clear(); setContentId(value); const bound = contents.find(item => item.id === value)?.source?.hostSyncContext?.routeId; if (bound) { setOperation("sync"); setRouteId(bound); void run(async id => { const routes = await knowledgeApi.syncRoutes(); if (current(id)) setSyncRoutes(routes); }); } }} options={[{ value: "", label: "选择已保存的文字草稿" }, ...contents.map(item => ({ value: item.id, label: item.title }))]} /></label>
      {!busy && !connectionNotice && !contents.length && <p>当前项目没有已保存的会话文字草稿。</p>}
      {operation === "sync" ? <>
        
        {syncRoutes && <p role="status">{syncRoutes.reason}</p>}
        {isTauriRuntime() && syncRoutes?.sourceConfigured === false && <button className="ghost-button" disabled={busy} onClick={() => void run(async id => {
          if (!await knowledgeApi.pickSyncSource() || !current(id)) return;
          setRouteId(""); setPreview(null); setSyncPreview(null); setResult(null);
          const routes = await knowledgeApi.syncRoutes();
          if (current(id)) setSyncRoutes(routes);
        })}>选择规则维护项目目录</button>}
        <label className="field-label">固定同步关系<WorkbenchSelect label="固定同步关系" value={routeId} disabled={busy || !allowedSyncRoutes.length} onChange={value => { clear(); setRouteId(value); }} options={[{ value: "", label: "选择已授权的规则来源与知识区" }, ...allowedSyncRoutes.map(route => ({ value: route.routeId, label: `${route.sourceFile} · ${route.section} → ${route.article} · ${route.zone}` }))]} /></label>
        {isTauriRuntime() && onPreparation && <button className="ghost-button" disabled={busy || !allowedSyncRoutes.some(route => route.routeId === routeId)} onClick={() => void run(async id => {
          const value = await knowledgeApi.startSyncDraft({ projectId, routeId });
          if (current(id)) onPreparation(value);
        })}>打开会话整理同步稿</button>}
        <button className="ghost-button" disabled={busy || !contentId || !allowedSyncRoutes.some(route => route.routeId === routeId)} onClick={() => void run(async id => {
          setPreview(null); setSyncPreview(null); setResult(null); setRelationshipChecked(false); clearMoc();
          const value = await knowledgeApi.syncPreview({ projectId, contentId, routeId });
          if (current(id)) { setSyncPreview(value); setPreview(value); }
        })}>预览固定同步区</button>
      </> : <>
      <label className="field-label">授权目录<WorkbenchSelect label="新页授权目录" value={authorizedRoot} disabled={busy || pipelineChecking || !!pipelineConstraint} onChange={(value) => { clear(); setDirectory(""); setChildren([]); void run((id) => folder(value, id)); }} options={[{ value: "", label: "选择授权目录", disabled: true }, ...directories.map(entry => ({ value: entry, label: entry === "." ? "知识库根目录" : entry }))]} /></label>
      {directory && <div aria-label="新页现存父目录"><p>现存父目录：{directory === "." ? "知识库根目录" : directory}</p>
        {canGoUp && !pipelineConstraint && <button className="ghost-button" disabled={busy} onClick={() => { clear(); void run((id) => folder(parent, id)); }}>返回上级目录</button>}
        {!pipelineConstraint && children.map((child) => <button className="ghost-button" key={child} disabled={busy} onClick={() => { clear(); void run((id) => folder(child, id)); }}>进入目录 {child.split("/").at(-1)}</button>)}
      </div>}
      {operation === "standard" ? <p>固定目标：规范/内容系统总规范.md</p> : operation !== "create_only" ? <label className="field-label">已有知识页<WorkbenchSelect label="已有知识页" value={existingPath} disabled={busy} onChange={(value) => { clear(); setExistingPath(value); setAnchors([]); setAnchor(""); if (operation === "pitfall" && value) void run(id => readSections(value, "pitfall", id)); }} options={[{ value: "", label: "选择当前目录中的知识页" }, ...files.filter(entry => operation !== "pitfall" || /^项目\/[^/\\]+\/踩坑记录\.md$/.test(entry)).map(entry => ({ value: entry, label: entry.split("/").at(-1) ?? entry }))]} /></label> : <label className="field-label">新知识页文件名<input aria-label="新知识页文件名" value={name} disabled={busy || pipelineChecking || !!pipelineConstraint} placeholder="例如：整理后的知识.md" onChange={(event) => { clear(); setName(event.target.value); }} /></label>}
      {sectionMode && <label className="field-label">目标章节<WorkbenchSelect label="目标章节" value={anchor} disabled={busy} onChange={value => { clear(); setAnchor(value); }} options={[{ value: "", label: "选择目标页已有的唯一章节" }, ...anchors.map(value => ({ value, label: value }))]} /></label>}
      <button className="ghost-button" disabled={busy || pipelineChecking || !contentId || !directory || (sectionMode && !anchor) || (operation !== "create_only" ? !existingPath : !name.endsWith(".md") || /[/\\]/.test(name))} onClick={() => void run(async (id) => {
        clearMoc();
        setPreview(null); setResult(null);
        const value = await knowledgeApi.previewSave(sectionMode ? { projectId, contentId, targetPath, operation: "section_append", captureType: operation as "pitfall" | "standard", anchor } : { projectId, contentId, targetPath, operation: operation as "create_only" | "append" | "replace_zone" });
        if (current(id)) setPreview(value);
      })}>预览这篇知识页</button>
      </>}
    </>}
    {busy && <p role="status">正在处理知识页…</p>}
    {error && <p role="alert">{saveFailure?.stage === "update_unverified" ? "知识页更新结果待核对：" : "知识页保存未完成："}{error}</p>}
    {saveFailure?.stage === "update_unverified" && <p role="alert">更新结果尚未核实，请核对文件，本次不会自动重试。</p>}
    {saveFailure?.backupPath && <p>原文恢复副本：{saveFailure.backupPath}</p>}
    {saveFailure?.receiptPath && <p>写入回执：{saveFailure.receiptPath}</p>}
    {saveFailure?.target && <div role="alert"><p>本次目标：{saveFailure.target}</p>{saveFailure.stage !== "update_unverified" && <p>{saveFailure.stage === "not_written" ? "本次未写入，请重新预览。" : saveFailure.stage === "append_partial" ? "可能已追加部分内容，请核对文件后再决定后续处理。" : saveFailure.stage === "appended_unverified" ? "追加已经执行，最终结果尚未核实，请核对文件。" : "保存结果尚未核实，请核对文件。"}</p>}</div>}
    {!!partial.length && <div role="alert"><p>本次创建曾到达以下目标；文件可能未完整写入或路径已变化，请核对后再决定后续处理：</p><ul>{partial.map((entry) => <li key={entry}>{entry}</li>)}</ul></div>}
    {preview && <section className="knowledge-library-panel__preview" aria-label="单篇知识页保存预览">
      {syncPreview && <div aria-label="同步来源与草稿关系">
        <p>固定来源：{syncPreview.route.sourceFile}；精确章节：{syncPreview.route.section}</p>
        <pre aria-label="规则来源正文"><code>{syncPreview.sourceContent}</code></pre>
        <p>已保存的会话稿件：{syncPreview.title}；项目：{syncPreview.draftProjectId}；草稿：{syncPreview.draftContentId}</p>
        <p>会话来源：{syncPreview.draftSource?.threadId ?? "未记录会话标识"}；回合：{syncPreview.draftSource?.turnId ?? "未记录回合标识"}</p>
        <pre aria-label="同步稿件完整正文"><code>{syncPreview.draftContent}</code></pre>
        <p>目标知识页：{syncPreview.route.article}；固定同步区：{syncPreview.route.zone}</p>
        <label className="field-label checkbox-field"><input type="checkbox" checked={relationshipChecked} disabled={busy} onChange={event => setRelationshipChecked(event.target.checked)} />我已核对稿件与这段来源规则的关系，并确认面向本人阅读的内容适合这个知识区。</label>
      </div>}
      <p>本次仅{syncPreview ? "更新上述固定同步区" : preview.operation === "section_append" ? "补充选定章节" : preview.operation === "replace_zone" ? "更新当前状态区" : preview.operation === "append" ? "追加到" : "新建"}：{preview.target}</p>
      {preview.operation === "section_append" && <><p>目标章节：{preview.anchor}</p><p>更新前完整原文：</p><pre aria-label="章节追加前原文"><code>{preview.originalContent}</code></pre><p>本次新增内容：</p><pre aria-label="本次新增内容"><code>{preview.addedContent}</code></pre><p>最终完整正文（{preview.bytes} 字节）：</p><pre aria-label="保存后完整正文"><code>{preview.content}</code></pre><details><summary>查看章节追加差异</summary><pre aria-label="章节追加差异"><code>{preview.diff}</code></pre></details></>}
      {preview.operation === "replace_zone" && <><p>更新前完整原文：</p><pre aria-label="更新前完整原文"><code>{preview.originalContent}</code></pre><p>更新后完整正文（{preview.bytes} 字节）：</p><pre aria-label="保存后完整正文"><code>{preview.content}</code></pre><details><summary>{syncPreview ? "查看固定同步区差异" : "查看当前状态区更新差异"}</summary><pre aria-label={syncPreview ? "固定同步区差异" : "当前状态区更新差异"}><code>{preview.diff}</code></pre></details></>}
      {preview.operation === "append" && <><p>已有原文（完整保留）：</p><pre aria-label="追加前原文"><code>{preview.originalContent}</code></pre><p>本次新增内容：</p><pre aria-label="本次新增内容"><code>{preview.addedContent}</code></pre></>}
      {preview.operation === "append" ? <><details><summary>查看保存后完整正文（{preview.bytes} 字节）</summary><pre aria-label="保存后完整正文"><code>{preview.content}</code></pre></details><details><summary>查看追加差异</summary><pre aria-label="追加差异"><code>{preview.diff}</code></pre></details></> : preview.operation === "create_only" && <><p>完整正文（{preview.bytes} 字节）：</p><pre aria-label="保存后完整正文"><code>{preview.content}</code></pre><details><summary>查看新建差异</summary><pre><code>{preview.diff}</code></pre><p>正文摘要：{preview.sha256}</p></details></>}
      <button className="ghost-button" disabled={busy || (!!syncPreview && !relationshipChecked)} onClick={() => void run(async (id) => {
        setPreview(null);
        const synced = syncPreview; setSyncPreview(null); setRelationshipChecked(false);
        const saved = await (synced ? knowledgeApi.syncConfirm : knowledgeApi.confirmSave)({ previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true });
        if (current(id)) setResult(saved);
      })}>{syncPreview ? "确认只写入这个固定同步区" : preview.operation === "section_append" ? "确认补充这一章节" : preview.operation === "replace_zone" ? "确认只更新当前状态区" : preview.operation === "append" ? "确认只追加这一篇知识页" : "确认新建这一篇知识页"}</button>
      <button className="ghost-button" disabled={busy} onClick={clear}>取消本次入库</button>
    </section>}
    {result && <section className="knowledge-library-panel__preview" aria-label="单篇知识页读回结果"><p role="status">知识页已{result.backupPath || operation === "sync" ? "更新固定同步区" : result.operation === "section_append" ? "补充选定章节" : result.operation === "replace_zone" ? "更新当前状态区" : result.operation === "append" ? "追加" : "新建"}并读回核对：{result.target}</p><pre><code>{result.content}</code></pre><p className="muted">{result.bytes} 字节 · SHA-256：{result.sha256}</p>{result.backupPath && <p>原文恢复副本：{result.backupPath}</p>}{result.receiptPath && <p>写入回执：{result.receiptPath}</p>}</section>}
    {result && operation !== "sync" && <section className="knowledge-library-panel__preview" aria-label="可选项目导航补链">
      <h4>加入已有项目导航页（可跳过）</h4>
      <p>知识页已保存。本步仅在同项目已有 MOC.md 的末尾补一条链接，预览后再确认。</p>
      <p className="muted">来源：{result.path}</p>
      {!mocPaths && !mocResult && <button className="ghost-button" disabled={busy} onClick={() => void runMoc(async (id) => {
        const project = result.path.match(/^(项目\/[^/]+)\//);
        if (!project) throw new Error("这篇知识页不在项目目录内，可跳过导航补链。");
        const listed = await knowledgeApi.list(project[1]!);
        if (!current(id)) return;
        if (listed.truncated) throw new Error("项目目录清单已截断，请手动核对导航页。");
        const paths = listed.entries.filter((entry) => entry.type === "file" && entry.path === `${project[1]}/MOC.md`).map((entry) => entry.path);
        setMocPaths(paths); if (!paths.length) setMocNotice("该项目没有已存在的导航页，可跳过；本次不会创建 MOC.md。");
      })}>查看同项目已有导航页</button>}
      {!!mocPaths?.length && !mocResult && <>
        <label className="field-label">项目导航页<WorkbenchSelect label="项目导航页" value={mocPath} disabled={busy} onChange={(value) => { ++revision.current; setMocPath(value); setMocPreview(null); setMocNotice(""); setMocFailure(null); }} options={[{ value: "", label: "选择已有项目导航页" }, ...mocPaths.map(entry => ({ value: entry, label: entry }))]} /></label>
        <button className="ghost-button" disabled={busy || !mocPath} onClick={() => void runMoc(async (id) => {
          setMocPreview(null);
          const value = await knowledgeApi.previewMoc({ sourcePath: result.path, expectedSourceSha: result.sha256, mocPath });
          if (!current(id)) return;
          if (value.status === "already_linked") setMocNotice("导航页已包含这篇知识页的链接，本次没有写入。");
          else setMocPreview(value);
        })}>预览导航页新增链接</button>
      </>}
      {mocPreview && <div aria-label="导航补链预览"><p>来源：{mocPreview.sourcePath}</p><p>本次仅追加：{mocPreview.target}</p><pre><code>{mocPreview.addedContent}</code></pre><details><summary>查看完整导航页与差异</summary><pre><code>{mocPreview.content}</code></pre><pre><code>{mocPreview.diff}</code></pre></details>
        <button className="ghost-button" disabled={busy} onClick={() => void runMoc(async (id) => {
          const value = mocPreview; setMocPreview(null);
          const saved = await knowledgeApi.confirmMoc({ previewId: value.previewId, expectedPreviewHash: value.previewHash, confirmed: true });
          if (current(id)) setMocResult(saved);
        })}>确认只追加这一条导航链接</button>
      </div>}
      {!mocResult && <button className="ghost-button" disabled={busy} onClick={() => { ++revision.current; clearMoc(); setMocPaths([]); setMocNotice("已跳过导航补链，知识页保存结果保留。"); }}>跳过本次导航补链</button>}
      {mocNotice && <p role={mocFailure ? "alert" : "status"}>导航补链：{mocNotice} 知识页保存结果保留。</p>}
      {mocFailure?.target && <p role="alert">导航页：{mocFailure.target}。{mocFailure.stage === "append_partial" ? "可能已追加部分内容，请核对文件。" : mocFailure.stage === "appended_unverified" ? "追加已执行，最终结果尚未核实，请核对文件。" : "本次未确认补链完成。"}</p>}
      {mocResult && <div aria-label="导航页读回结果"><p role="status">项目导航页已追加并读回核对：{mocResult.target}</p><p className="muted">{mocResult.bytes} 字节 · SHA-256：{mocResult.sha256}</p><details><summary>查看导航页读回正文</summary><pre><code>{mocResult.content}</code></pre></details></div>}
    </section>}
  </section>;
}
