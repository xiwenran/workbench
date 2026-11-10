import { useEffect, useRef, useState } from "react";
import type { RongjingJob } from "@core/rongjing-workspace.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";
import { getNativeBridge } from "../../lib/native-bridge.js";
import { WorkbenchSelect } from "../WorkbenchSelect.js";
import { rememberPath } from "./path-memory.js";

const RECENT_KEY = "tuyan.rongjing.outputRecent";
const PROJECT = "", PICK = "__pick__";
const read = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* 浏览器存储不可用时只影响记忆 */ } };
const recentFolders = (): string[] => { try { const value = JSON.parse(read(RECENT_KEY) ?? "[]"); return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(0, 5) : []; } catch { return []; } };
const folderName = (folder: string) => folder.split(/[\\/]/).filter(Boolean).pop() ?? folder;

/** 成品先保存在当前项目；选了导出文件夹时，任务完成后再复制一份过去。每页记住上次选择。 */
export function RongjingOutputFolder({ scope, projectId, job, disabled }: { scope: string; projectId: string | null; job?: RongjingJob; disabled?: boolean }) {
  const lastKey = `tuyan.rongjing.output.${scope}`;
  const [folder, setFolder] = useState(() => read(lastKey) ?? PROJECT), [recent, setRecent] = useState(recentFolders);
  const [status, setStatus] = useState(""), [error, setError] = useState("");
  const copied = useRef(new Set<string>());
  useEffect(() => {
    const remembered = read(lastKey);
    if (!remembered) return;
    const bridge = getNativeBridge();
    if (!bridge?.pathExists) return;
    void bridge.pathExists(remembered).then(exists => { if (!exists) setFolder(current => current === remembered ? PROJECT : current); });
  }, [lastKey]);
  function choose(value: string) {
    setFolder(value); write(lastKey, value);
    if (value) { rememberPath(scope, "output", value); const next = [value, ...recentFolders().filter(item => item !== value)].slice(0, 5); write(RECENT_KEY, JSON.stringify(next)); setRecent(next); }
  }
  async function pick() {
    const bridge = getNativeBridge();
    if (!bridge) { setError("请在桌面版工作台中选择导出文件夹"); return; }
    const value = await bridge.selectDirectory("选择导出文件夹", folder || undefined);
    if (value) choose(value);
  }
  useEffect(() => {
    if (!job || !projectId || job.status !== "completed" || !job.results.length || !folder || copied.current.has(job.id)) return;
    copied.current.add(job.id); setStatus("正在导出…"); setError("");
    getWorkbenchApi().copyRongjingResults(projectId, job.id, folder)
      .then(result => setStatus(`已导出 ${result.files.length} 个到「${folderName(result.directory)}」`))
      .catch(reason => { setStatus(""); setError(`导出到文件夹失败：${reason instanceof Error ? reason.message : String(reason)}，成品仍在当前项目`); });
  }, [job, projectId, folder]);
  const options = [{ value: PROJECT, label: "当前项目" }, ...recent.map(item => ({ value: item, label: folderName(item) })), { value: PICK, label: "选择其他文件夹…" }];
  return <span className="rj-output-folder">
    <WorkbenchSelect label="导出位置" value={folder} displayLabel={folder ? folderName(folder) : "当前项目"} options={options} disabled={disabled} onChange={value => value === PICK ? void pick() : choose(value)} />
    {(status || error) && <small role={error ? "alert" : "status"} title={folder || undefined}>{error || status}</small>}
  </span>;
}
