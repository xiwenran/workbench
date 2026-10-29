import { ProjectBackupPanel } from "./ProjectBackupPanel.js";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { GitHubApiError, githubApi, type GitHubMappings, type GitHubRepository, type GitHubStatus } from "../lib/github-api.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";
import { ConnectionGuide } from "./ConnectionGuide.js";
import { WorkbenchModal } from "./WorkbenchModal.js";
import { SettingsActions, SettingsCard, SettingsRow } from "./SettingsKit.js";

const errorText = (cause: unknown) => cause instanceof GitHubApiError ? cause.message : "GitHub 操作失败，请刷新状态后重试。";
function repositoryUrl(value: string): string | undefined {
  try { const url = new URL(value); return url.protocol === "https:" && url.hostname === "github.com" && !url.username && !url.password ? url.href : undefined; }
  catch { return undefined; }
}

export function GitHubRepositoryPanel({ extraActions }: { extraActions?: ReactNode } = {}) {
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
  const [picking, setPicking] = useState(false);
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
  const connected = Boolean(status?.available);
  return <><SettingsCard title="GitHub" label="GitHub 仓库设置">
    <SettingsRow label="连接状态"><span className={`zf-tag ${connected ? "is-ok" : status ? "is-warn" : ""}`} role="status">{status ? connected ? "已连接" : "未连接" : busy ? "读取中" : "状态不可用"}</span></SettingsRow>
    {data?.mappings.map((mapping) => <SettingsRow key={mapping.localProjectId} label={data.localProjects.find(project => project.id === mapping.localProjectId)?.name || "未登记项目"}><span className="sc-row__value">{mapping.fullName}</span>{repositoryUrl(mapping.url) && <a href={repositoryUrl(mapping.url)} target="_blank" rel="noopener noreferrer">打开</a>}</SettingsRow>)}
    {data && !data.mappings.length && <SettingsRow label="项目关联"><span className="sc-row__value">未关联</span></SettingsRow>}
    {error && <p className="sc__alert" role="alert">{error}</p>}
    {notice && <p className="sc__hint" role="status">{notice}</p>}
    <SettingsActions>
      {!connected && <ConnectionGuide service="GitHub" available={connected} onCheck={() => run(() => loadRepositories(1))} />}
      <button className="ghost-button" disabled={busy || status?.available === false} onClick={() => { setPicking(true); void run(() => loadRepositories(1)); }}>关联仓库</button>
      <button className="ghost-button" disabled={busy} onClick={() => void run(async () => { const [nextStatus, nextData] = await Promise.all([githubApi.status(), githubApi.mappings()]); setStatus(nextStatus); setData(nextData); })}>刷新状态</button>{extraActions}
    </SettingsActions>
    {picking && <WorkbenchModal label="关联仓库" onClose={() => setPicking(false)}>
      <form className="github-repository-panel__form" aria-label="GitHub 仓库列表" onSubmit={(event) => { event.preventDefault(); if (!selectedProject || !selectedRepository) return; void run(async () => {
        setData(await githubApi.saveMapping({ localProjectId: selectedProject.id, repositoryId: selectedRepository.id, fullName: selectedRepository.fullName }));
        setNotice("项目与仓库已关联。"); setPicking(false);
      }); }}>
        <SettingsRow label="本地项目"><WorkbenchSelect label="本地项目" disabled={busy || !data} value={localProjectId} onChange={setLocalProjectId} options={[{ value: "", label: data && !data.localProjects.length ? "尚未登记项目" : "选择项目" }, ...(data?.localProjects ?? []).map(project => ({ value: project.id, label: project.name }))]} /></SettingsRow>
        <SettingsRow label="GitHub 仓库"><WorkbenchSelect label="GitHub 仓库" disabled={busy || !repositories.length} value={repositoryId} onChange={setRepositoryId} options={[{ value: "", label: busy ? "正在读取…" : repositories.length ? "选择仓库" : "没有可显示的仓库" }, ...repositories.map(repository => ({ value: String(repository.id), label: `${repository.fullName}${repository.visibility === "private" ? " · 私有" : ""}` }))]} /></SettingsRow>
        {nextPage !== null && <button type="button" className="ghost-button" disabled={busy} onClick={() => void run(() => loadRepositories(nextPage))}>加载更多仓库</button>}
        {error && <p className="sc__alert" role="alert">{error}</p>}
        <div className="zf-foot"><button type="button" onClick={() => setPicking(false)}>取消</button><button className="zf-primary" disabled={busy || !selectedProject || !selectedRepository}>保存关联</button></div>
      </form>
    </WorkbenchModal>}
  </SettingsCard>
    {data && <ProjectBackupPanel data={data} />}
  </>;
}
