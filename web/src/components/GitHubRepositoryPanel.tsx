import { ProjectBackupPanel } from "./ProjectBackupPanel.js";
import { useEffect, useRef, useState } from "react";
import { GitHubApiError, githubApi, type GitHubMappings, type GitHubRepository, type GitHubStatus } from "../lib/github-api.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";
import { ConnectionGuide } from "./ConnectionGuide.js";

const errorText = (cause: unknown) => cause instanceof GitHubApiError ? cause.message : "GitHub 操作失败，请刷新状态后重试。";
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
    if (busy) return false;
    const id = ++sequence.current;
    setBusy(true); setError(""); setNotice("");
    try { await operation(); return true; }
    catch (cause) { if (id === sequence.current) setError(errorText(cause)); return false; }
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
  return <section className="github-repository-panel studio-settings-ai-block settings-service-card" aria-label="GitHub 仓库设置">
    <div className="studio-settings-ai-block__head"><h4>GitHub</h4><p className="muted">关联本地项目，审阅文件后备份或恢复独立快照。</p></div>
    <p role="status">{status ? status.available ? page > 0 ? "已连接，可选择仓库。" : "准备就绪，点击「查看仓库」继续。" : "GitHub 连接尚未准备，请先完成电脑上的连接准备。" : busy ? "正在读取连接状态…" : "连接状态暂不可用。"}</p>
    <div className="github-repository-panel__actions">
      <ConnectionGuide service="GitHub" available={Boolean(status?.available)} onCheck={() => run(() => loadRepositories(1))} />
      <button className="ghost-button" disabled={busy || status?.available === false} onClick={() => void run(() => loadRepositories(1))}>{page ? "刷新仓库" : "查看仓库"}</button>
      <button className="ghost-button" disabled={busy} onClick={() => void run(async () => { const [nextStatus, nextData] = await Promise.all([githubApi.status(), githubApi.mappings()]); setStatus(nextStatus); setData(nextData); })}>刷新状态</button>
    </div>
    {busy && <p role="status">正在读取或保存…</p>}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {page > 0 && <section aria-label="GitHub 仓库列表" className="github-repository-panel__list">
      <p className="muted">已显示 {repositories.length} 个仓库。</p>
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
      setNotice("项目与仓库已关联。");
    }); }}>
      <div className="settings-service-field"><span>本地项目</span><WorkbenchSelect label="本地项目" disabled={busy || !data} value={localProjectId} onChange={setLocalProjectId} options={[{ value: "", label: "选择项目" }, ...(data?.localProjects ?? []).map(project => ({ value: project.id, label: project.name }))]} /></div>
      <div className="settings-service-field"><span>GitHub 仓库</span><WorkbenchSelect label="GitHub 仓库" disabled={busy || !repositories.length} value={repositoryId} onChange={setRepositoryId} options={[{ value: "", label: "选择仓库" }, ...repositories.map(repository => ({ value: String(repository.id), label: repository.fullName }))]} /></div>
      <button className="primary-button" disabled={busy || !selectedProject || !selectedRepository}>保存关联</button>
      {data && !data.localProjects.length && <p className="muted">尚未登记本地项目，请先在项目管理中添加。</p>}
    </form>
    <section aria-label="本地项目仓库关联" className="github-repository-panel__list"><h4>已保存的关联</h4>
      {data?.mappings.map((mapping) => <div key={mapping.localProjectId} className="github-repository-panel__card"><strong>{data.localProjects.find(project => project.id === mapping.localProjectId)?.name || "未登记项目"}</strong><span>{mapping.fullName}</span>{repositoryUrl(mapping.url) && <a href={repositoryUrl(mapping.url)} target="_blank" rel="noopener noreferrer">查看仓库</a>}</div>)}
      {data && !data.mappings.length && <p className="muted">尚未关联仓库。</p>}
    </section>
    {data && <ProjectBackupPanel data={data} />}
  </section>;
}
