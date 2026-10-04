import { useEffect, useRef, useState } from "react";
import { githubApi, type GitHubMappings, type GitHubRepository, type GitHubStatus } from "../lib/github-api.js";

const errorText = (cause: unknown) => cause instanceof Error ? cause.message : "GitHub 操作失败，请重试。";
function repositoryUrl(value: string): string | undefined {
  try { const url = new URL(value); return url.protocol === "https:" && url.hostname === "github.com" && !url.username && !url.password ? url.href : undefined; }
  catch { return undefined; }
}

export function GitHubRepositoryPanel() {
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  const [data, setData] = useState<GitHubMappings | null>(null);
  const [repositories, setRepositories] = useState<GitHubRepository[]>([]);
  const [page, setPage] = useState(0);
  const [nextPage, setNextPage] = useState<number | null>(null);
  const [localProjectId, setLocalProjectId] = useState("");
  const [repositoryId, setRepositoryId] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const sequence = useRef(0);
  useEffect(() => {
    const id = ++sequence.current;
    void Promise.allSettled([githubApi.status(), githubApi.mappings()]).then(([statusResult, mappingResult]) => {
      if (id !== sequence.current) return;
      if (statusResult.status === "fulfilled") setStatus(statusResult.value);
      if (mappingResult.status === "fulfilled") setData(mappingResult.value);
      const failed = [statusResult, mappingResult].find((result) => result.status === "rejected");
      if (failed?.status === "rejected") setError(errorText(failed.reason));
      setBusy(false);
    });
    return () => { ++sequence.current; };
  }, []);

  async function run(operation: () => Promise<void>) {
    if (busy) return;
    const id = ++sequence.current;
    setBusy(true); setError(""); setNotice("");
    try { await operation(); }
    catch (cause) { if (id === sequence.current) setError(errorText(cause)); }
    finally { if (id === sequence.current) setBusy(false); }
  }
  async function loadRepositories(requestedPage: number) {
    if (requestedPage === 1) { setRepositories([]); setRepositoryId(""); setPage(0); setNextPage(null); }
    const result = await githubApi.repositories(requestedPage);
    setRepositories((previous) => requestedPage === 1 ? result.repositories : [...previous, ...result.repositories.filter((entry) => !previous.some((old) => old.id === entry.id))]);
    setPage(result.page); setNextPage(result.nextPage);
  }
  const selectedRepository = repositories.find((entry) => String(entry.id) === repositoryId);
  const selectedProject = data?.localProjects.find((entry) => entry.id === localProjectId);
  return <section className="github-repository-panel" aria-label="GitHub 仓库设置">
    <p>查看 GitHub 仓库，为已登记的本地项目保存仓库关联。</p>
    <p className="muted">点击查看后才会连接 GitHub。关联仅保存对应关系，不上传项目文件。</p>
    <p role="status">{status ? status.available ? `GitHub 工具已就绪${status.version ? `（${status.version}）` : ""}，登录状态尚未核验。` : "未找到 GitHub 命令工具。" : busy ? "正在读取本地状态…" : "工具状态未读取。"}</p>
    <div className="github-repository-panel__actions">
      <button className="ghost-button" disabled={busy || status?.available === false} onClick={() => void run(() => loadRepositories(1))}>{page ? "刷新仓库" : "查看仓库"}</button>
      <button className="ghost-button" disabled={busy} onClick={() => void run(async () => { const [nextStatus, nextData] = await Promise.all([githubApi.status(), githubApi.mappings()]); setStatus(nextStatus); setData(nextData); })}>刷新本地状态</button>
    </div>
    {busy && <p role="status">正在读取或保存…</p>}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {page > 0 && <section aria-label="GitHub 仓库列表" className="github-repository-panel__list">
      <p className="muted">每页最多 30 个仓库，已读取至第 {page} 页，当前显示 {repositories.length} 个。{nextPage !== null ? "还有下一页。" : "已读完本次列表。"}</p>
      {repositories.map((repository) => <article className="github-repository-panel__card" key={repository.id}>
        <strong>{repository.fullName}</strong><span className="muted">{repository.visibility === "private" ? "私有仓库" : "公开仓库"}</span>
        <p>{repository.description || "未填写描述"}</p>
        {repositoryUrl(repository.url) && <a href={repositoryUrl(repository.url)} target="_blank" rel="noopener noreferrer">打开仓库</a>}
      </article>)}
      {!repositories.length && <p className="muted">当前账户没有可显示的仓库。</p>}
      {nextPage !== null && <button className="ghost-button" disabled={busy} onClick={() => void run(() => loadRepositories(nextPage))}>继续加载</button>}
    </section>}
    <form className="github-repository-panel__form" onSubmit={(event) => { event.preventDefault(); if (!selectedProject || !selectedRepository) return; void run(async () => {
      setData(await githubApi.saveMapping({ localProjectId: selectedProject.id, repositoryId: selectedRepository.id, fullName: selectedRepository.fullName }));
      setNotice("已保存仓库关联，本次未执行上传。");
    }); }}>
      <label className="field-label">本地项目<select aria-label="选择本地项目" disabled={busy || !data} value={localProjectId} onChange={(event) => setLocalProjectId(event.target.value)}><option value="">选择已登记项目</option>{data?.localProjects.map((project) => <option key={project.id} value={project.id}>{project.name} · {project.path}</option>)}</select></label>
      <label className="field-label">GitHub 仓库<select aria-label="选择 GitHub 仓库" disabled={busy || !repositories.length} value={repositoryId} onChange={(event) => setRepositoryId(event.target.value)}><option value="">先查看仓库，再选择</option>{repositories.map((repository) => <option key={repository.id} value={String(repository.id)}>{repository.fullName}</option>)}</select></label>
      <button className="ghost-button" disabled={busy || !selectedProject || !selectedRepository}>保存关联</button>
      {data && !data.localProjects.length && <p className="muted">尚未登记本地项目，请先在项目管理中添加。</p>}
    </form>
    <section aria-label="本地项目仓库关联" className="github-repository-panel__list"><h4>已保存的关联</h4>
      {data?.mappings.map((mapping) => <div key={mapping.localProjectId} className="github-repository-panel__card"><span>{data.localProjects.find((project) => project.id === mapping.localProjectId)?.path || "本地项目已移出登记列表"}</span><strong>→ {mapping.fullName}</strong>{repositoryUrl(mapping.url) && <a href={repositoryUrl(mapping.url)} target="_blank" rel="noopener noreferrer">打开关联仓库</a>}</div>)}
      {data && !data.mappings.length && <p className="muted">尚未关联仓库。</p>}
      <p className="muted">备份状态尚未核验；关联仓库不代表已完成备份。</p>
    </section>
  </section>;
}
