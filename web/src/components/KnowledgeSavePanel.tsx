import { useEffect, useRef, useState } from "react";
import { KnowledgeApiError, knowledgeApi, type KnowledgeSavePreview, type KnowledgeSaveResult } from "../lib/knowledge-api.js";
import { projectContentApi, type ProjectContentItem } from "../lib/project-content-api.js";

export function KnowledgeSavePanel({ projectId }: { projectId: string }) {
  const [contents, setContents] = useState<ProjectContentItem[]>([]);
  const [contentId, setContentId] = useState("");
  const [directories, setDirectories] = useState<string[]>([]);
  const [directory, setDirectory] = useState("");
  const [children, setChildren] = useState<string[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [existingPath, setExistingPath] = useState("");
  const [operation, setOperation] = useState<"create_only" | "append">("create_only");
  const [name, setName] = useState("");
  const [preview, setPreview] = useState<KnowledgeSavePreview | null>(null);
  const [result, setResult] = useState<KnowledgeSaveResult | null>(null);
  const [error, setError] = useState("");
  const [connectionNotice, setConnectionNotice] = useState("");
  const [partial, setPartial] = useState<string[]>([]);
  const [saveFailure, setSaveFailure] = useState<KnowledgeApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true); const lock = useRef(false); const revision = useRef(0);
  function clear() { ++revision.current; setPreview(null); setResult(null); setError(""); setPartial([]); setSaveFailure(null); }
  async function run(action: (id: number) => Promise<void>) {
    if (lock.current) return;
    lock.current = true; const id = ++revision.current; setBusy(true); setError(""); setPartial([]); setSaveFailure(null);
    try { await action(id); }
    catch (cause) { if (mounted.current && id === revision.current) { setPreview(null); setResult(null); setError(cause instanceof Error ? cause.message : String(cause)); setPartial(cause instanceof KnowledgeApiError ? cause.partialCreatedPaths : []); setSaveFailure(cause instanceof KnowledgeApiError ? cause : null); } }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  }
  const current = (id: number) => mounted.current && id === revision.current;
  async function folder(target: string, id: number) {
    const listed = await knowledgeApi.list(target);
    if (!current(id)) return;
    if (listed.truncated) throw new Error("目录清单已截断，请在设置中授权更具体的目录后重新读取。");
    setDirectory(target); setChildren(listed.entries.filter((entry) => entry.type === "directory").map((entry) => entry.path));
    setFiles(listed.entries.filter((entry) => entry.type === "file").map((entry) => entry.path)); setExistingPath("");
  }
  async function refresh(id: number) {
    setPreview(null); setResult(null); setContents([]); setDirectories([]); setDirectory(""); setChildren([]); setFiles([]); setExistingPath(""); setContentId(""); setConnectionNotice("");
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
    setDirectories(status.connection.allowedDirectories);
    await folder(status.connection.allowedDirectories[0]!, id);
  }
  useEffect(() => {
    mounted.current = true;
    const id = ++revision.current;
    if (projectId) {
      setBusy(true); setError("");
      void refresh(id).catch((cause) => { if (current(id)) setError(cause instanceof Error ? cause.message : String(cause)); })
        .finally(() => { if (current(id)) setBusy(false); });
    }
    return () => { mounted.current = false; ++revision.current; };
  }, [projectId]);
  const targetPath = operation === "append" ? existingPath : directory === "." ? name : `${directory}/${name}`;
  const authorizedRoot = directories.filter((allowed) => allowed === "." || directory === allowed || directory.startsWith(allowed + "/"))
    .sort((a, b) => b.length - a.length)[0] ?? "";
  const parent = directory.includes("/") ? directory.slice(0, directory.lastIndexOf("/")) : ".";
  const canGoUp = directory && parent !== directory && directories.some((allowed) => allowed === "." || parent === allowed || parent.startsWith(allowed + "/"));
  return <section className="knowledge-library-panel" aria-label="草稿确认入库">
    <h4>把项目草稿存为知识页</h4>
    <p>先在创作会话手动保存草稿，再选择保存位置，预览完整正文后确认这一篇。</p>
    <p className="muted">{operation === "append" ? "本次只在选中的已有知识页末尾追加，原文保留。其他程序修改页面后需要重新预览；若写入期间出现变化，会提示核对文件。" : "本次新建这一篇，不改变知识库只读连接。"} 目录和索引保持原样；完整沉淀流程仍待接入。</p>
    {connectionNotice && <p className="muted" role="status">{connectionNotice}</p>}
    {!projectId ? <p>请先选择一个图言项目，再读取已保存的草稿。</p> : <>
      <button className="ghost-button" disabled={busy} onClick={() => void run(refresh)}>刷新项目草稿与目录</button>
      <label className="field-label">保存方式<select aria-label="知识页保存方式" value={operation} disabled={busy} onChange={(event) => { clear(); setOperation(event.target.value as "create_only" | "append"); setExistingPath(""); }}><option value="create_only">新建一篇知识页</option><option value="append">追加到已有知识页</option></select></label>
      <label className="field-label">项目草稿<select aria-label="入库项目草稿" value={contentId} disabled={busy} onChange={(event) => { clear(); setContentId(event.target.value); }}>
        <option value="">选择已保存的文字草稿</option>{contents.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select></label>
      {!busy && !connectionNotice && !contents.length && <p>当前项目没有已保存的会话文字草稿。</p>}
      <label className="field-label">授权目录<select aria-label="新页授权目录" value={authorizedRoot} disabled={busy} onChange={(event) => { clear(); setDirectory(""); setChildren([]); void run((id) => folder(event.target.value, id)); }}>
        <option value="" disabled>选择授权目录</option>{directories.map((entry) => <option key={entry} value={entry}>{entry === "." ? "知识库根目录" : entry}</option>)}
      </select></label>
      {directory && <div aria-label="新页现存父目录"><p>现存父目录：{directory === "." ? "知识库根目录" : directory}</p>
        {canGoUp && <button className="ghost-button" disabled={busy} onClick={() => { clear(); void run((id) => folder(parent, id)); }}>返回上级目录</button>}
        {children.map((child) => <button className="ghost-button" key={child} disabled={busy} onClick={() => { clear(); void run((id) => folder(child, id)); }}>进入目录 {child.split("/").at(-1)}</button>)}
      </div>}
      {operation === "append" ? <label className="field-label">已有知识页<select aria-label="已有知识页" value={existingPath} disabled={busy} onChange={(event) => { clear(); setExistingPath(event.target.value); }}><option value="">选择当前目录中的知识页</option>{files.map((entry) => <option key={entry} value={entry}>{entry.split("/").at(-1)}</option>)}</select></label> : <label className="field-label">新知识页文件名<input aria-label="新知识页文件名" value={name} disabled={busy} placeholder="例如：整理后的知识.md" onChange={(event) => { clear(); setName(event.target.value); }} /></label>}
      <button className="ghost-button" disabled={busy || !contentId || !directory || (operation === "append" ? !existingPath : !name.endsWith(".md") || /[/\\]/.test(name))} onClick={() => void run(async (id) => {
        setPreview(null); setResult(null);
        const value = await knowledgeApi.previewSave({ projectId, contentId, targetPath, operation });
        if (current(id)) setPreview(value);
      })}>预览这篇知识页</button>
    </>}
    {busy && <p role="status">正在处理知识页…</p>}
    {error && <p role="alert">知识页保存未完成：{error}</p>}
    {saveFailure?.target && <div role="alert"><p>本次目标：{saveFailure.target}</p><p>{saveFailure.stage === "not_written" ? "本次未写入，请重新预览。" : saveFailure.stage === "append_partial" ? "可能已追加部分内容，请核对文件后再决定后续处理。" : saveFailure.stage === "appended_unverified" ? "追加已经执行，最终结果尚未核实，请核对文件。" : "保存结果尚未核实，请核对文件。"}</p></div>}
    {!!partial.length && <div role="alert"><p>本次创建曾到达以下目标；文件可能未完整写入或路径已变化，请核对后再决定后续处理：</p><ul>{partial.map((entry) => <li key={entry}>{entry}</li>)}</ul></div>}
    {preview && <section className="knowledge-library-panel__preview" aria-label="单篇知识页保存预览">
      <p>本次仅{preview.operation === "append" ? "追加到" : "新建"}：{preview.target}</p>
      {preview.operation === "append" && <><p>已有原文（完整保留）：</p><pre aria-label="追加前原文"><code>{preview.originalContent}</code></pre><p>本次新增内容：</p><pre aria-label="本次新增内容"><code>{preview.addedContent}</code></pre></>}
      {preview.operation === "append" ? <><details><summary>查看保存后完整正文（{preview.bytes} 字节）</summary><pre aria-label="保存后完整正文"><code>{preview.content}</code></pre></details><details><summary>查看追加差异</summary><pre aria-label="追加差异"><code>{preview.diff}</code></pre></details></> : <><p>完整正文（{preview.bytes} 字节）：</p><pre aria-label="保存后完整正文"><code>{preview.content}</code></pre><details><summary>查看新建差异</summary><pre><code>{preview.diff}</code></pre><p>正文摘要：{preview.sha256}</p></details></>}
      <button className="ghost-button" disabled={busy} onClick={() => void run(async (id) => {
        setPreview(null);
        const saved = await knowledgeApi.confirmSave({ previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true });
        if (current(id)) setResult(saved);
      })}>{preview.operation === "append" ? "确认只追加这一篇知识页" : "确认新建这一篇知识页"}</button>
      <button className="ghost-button" disabled={busy} onClick={clear}>取消本次入库</button>
    </section>}
    {result && <section className="knowledge-library-panel__preview" aria-label="单篇知识页读回结果"><p role="status">知识页已{result.operation === "append" ? "追加" : "新建"}并读回核对：{result.target}</p><pre><code>{result.content}</code></pre><p className="muted">{result.bytes} 字节 · SHA-256：{result.sha256}</p></section>}
  </section>;
}
