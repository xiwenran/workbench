import { useEffect, useRef, useState } from "react";
import type { RongjingJob } from "@core/rongjing-workspace.js";
import { getNativeBridge } from "../../lib/native-bridge.js";
import { isTauriRuntime } from "../../lib/tauri-bridge.js";
import { WorkbenchSelect } from "../WorkbenchSelect.js";
import { rememberPath } from "./path-memory.js";

const RECENT_KEY = "tuyan.rongjing.outputRecent";
const PROJECT = "", PICK = "__pick__";
const read = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* 浏览器存储不可用时只影响记忆 */ } };
const recentFolders = (): string[] => { try { const value = JSON.parse(read(RECENT_KEY) ?? "[]"); return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(0, 5) : []; } catch { return []; } };
const folderName = (folder: string) => folder.split(/[\\/]/).filter(Boolean).pop() ?? folder;

type OutputProps = { scope: string; job?: RongjingJob; disabled?: boolean; active?: boolean; onDirectoryChange: (directory: string) => void };

export function requiresDesktopOutputFolder() {
  return !!getNativeBridge()?.selectDirectory;
}

export function RongjingOutputFolder(props: OutputProps) {
  if (requiresDesktopOutputFolder() && (props.scope === "batch" || props.scope === "office")) {
    return <DesktopOutputFolder key={props.scope} {...props} slot={props.scope === "batch" ? "batch-output" : "office-output"} />;
  }
  return <ProjectOutputFolder {...props} />;
}

function DesktopOutputFolder({ scope, slot, job, disabled, active = true, onDirectoryChange }: OutputProps & { slot: "batch-output" | "office-output" }) {
  const [folder, setFolder] = useState("");
  const [error, setError] = useState("");
  const [picking, setPicking] = useState(false);
  const picked = useRef(false);
  const lastKey = `tuyan.rongjing.output.${scope}`;
  const nativeBatch = slot === "batch-output" && isTauriRuntime();

  useEffect(() => {
    if (!active || picked.current) return;
    let current = true;
    onDirectoryChange("");
    setFolder("");
    setError("");
    const bridge = getNativeBridge();
    async function restore() {
      try {
        const last = (await bridge?.rongjingExportDirectory?.(slot)) || (nativeBatch ? null : read(lastKey));
        if (!last) return;
        const available = bridge?.pathExists ? await bridge.pathExists(last, true) : true;
        if (!current || picked.current) return;
        if (!available) {
          setError("上次使用的文件夹暂不可用，请重新选择。");
          return;
        }
        setFolder(last);
        onDirectoryChange(last);
      } catch {
        if (current && !picked.current) setError("无法读取上次的导出文件夹，请重新选择。");
      }
    }
    void restore();
    return () => { current = false; };
  }, [active, lastKey, nativeBatch, onDirectoryChange, slot]);

  async function pick() {
    setPicking(true);
    try {
      const value = await getNativeBridge()?.selectDirectory("选择导出文件夹", folder || undefined, slot);
      if (!value) return;
      picked.current = true;
      setFolder(value);
      setError("");
      if (!nativeBatch) write(lastKey, value);
      onDirectoryChange(value);
    } catch {
      setError("无法选择或记住导出文件夹，请重试。");
    } finally {
      setPicking(false);
    }
  }

  const saved = job?.status === "completed" && job.outputDirectory === folder && folder
    ? `已保存 ${job.results.length} 个到「${folderName(folder)}」` : "";
  return <span className="rj-output-folder rj-output-folder--desktop">
    <button type="button" disabled={disabled || picking} onClick={() => void pick()}>选择导出文件夹…</button>
    {(error || folder) && <small role={error ? "alert" : "status"} title={folder || undefined}>{error || saved || folder}</small>}
  </span>;
}

function ProjectOutputFolder({ scope, job, disabled, onDirectoryChange }: OutputProps) {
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
