import { useEffect, useState } from "react";
import type { RongjingJob } from "@core/rongjing-workspace.js";
import { getNativeBridge } from "../../lib/native-bridge.js";
import { WorkbenchSelect } from "../WorkbenchSelect.js";
import { rememberPath } from "./path-memory.js";

const RECENT_KEY = "tuyan.rongjing.outputRecent";
const PROJECT = "", PICK = "__pick__";
const read = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* 浏览器存储不可用时只影响记忆 */ } };
const recentFolders = (): string[] => { try { const value = JSON.parse(read(RECENT_KEY) ?? "[]"); return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(0, 5) : []; } catch { return []; } };
const folderName = (folder: string) => folder.split(/[\\/]/).filter(Boolean).pop() ?? folder;

export function RongjingOutputFolder({ scope, job, disabled, onDirectoryChange }: { scope: string; job?: RongjingJob; disabled?: boolean; onDirectoryChange: (directory: string) => void }) {
  const lastKey = `tuyan.rongjing.output.${scope}`;
  const [folder, setFolder] = useState(() => read(lastKey) ?? PROJECT), [recent, setRecent] = useState(recentFolders);
  const [error, setError] = useState("");
  useEffect(() => { onDirectoryChange(folder); }, [folder, onDirectoryChange]);
  useEffect(() => {
    if (!folder) return;
    const bridge = getNativeBridge();
    if (!bridge?.pathExists) return;
    let active = true;
    void bridge.pathExists(folder).then(exists => {
      if (!active || exists) return;
      setError("所选文件夹暂不可用，请连接磁盘或重新选择");
    }).catch(() => { if (active) setError("无法检查导出文件夹，请重新选择"); });
    return () => { active = false; };
  }, [folder]);
  function choose(value: string) {
    setFolder(value); setError(""); write(lastKey, value);
    if (value) { rememberPath(scope, "output", value); const next = [value, ...recentFolders().filter(item => item !== value)].slice(0, 5); write(RECENT_KEY, JSON.stringify(next)); setRecent(next); }
  }
  async function pick() {
    const bridge = getNativeBridge();
    if (!bridge) { setError("请在桌面版工作台中选择导出文件夹"); return; }
    const value = await bridge.selectDirectory("选择导出文件夹", folder || undefined);
    if (value) choose(value);
  }
  const directStatus = job?.outputDirectory && job.status === "completed" ? `已保存 ${job.results.length} 个到「${folderName(job.outputDirectory)}」` : "";
  const options = [{ value: PROJECT, label: "当前项目" }, ...recent.map(item => ({ value: item, label: folderName(item) })), { value: PICK, label: "选择其他文件夹…" }];
  return <span className="rj-output-folder">
    <WorkbenchSelect label="导出位置" value={folder} displayLabel={folder ? folderName(folder) : "当前项目"} options={options} disabled={disabled} onChange={value => value === PICK ? void pick() : choose(value)} />
    {(error || directStatus) && <small role={error ? "alert" : "status"} title={job?.outputDirectory || folder || undefined}>{error || directStatus}</small>}
  </span>;
}
