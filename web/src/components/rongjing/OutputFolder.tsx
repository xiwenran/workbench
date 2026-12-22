import { useEffect, useRef, useState } from "react";
import type { RongjingJob } from "@core/rongjing-workspace.js";
import { getNativeBridge, type RongjingOutputScope } from "../../lib/native-bridge.js";
import { isTauriRuntime } from "../../lib/tauri-bridge.js";
import { WorkbenchSelect } from "../WorkbenchSelect.js";
import { rememberPath } from "./path-memory.js";
import { openRongjingOutputFolder, resolveJobOutputDirectory } from "./JobResults.js";

const RECENT_KEY = "tuyan.rongjing.outputRecent";
const PROJECT = "", PICK = "__pick__";
const read = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* 浏览器存储不可用时只影响记忆 */ } };
const recentFolders = (): string[] => { try { const value = JSON.parse(read(RECENT_KEY) ?? "[]"); return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(0, 5) : []; } catch { return []; } };
const folderName = (folder: string) => folder.split(/[\\/]/).filter(Boolean).pop() ?? folder;

export function scopeToOutputSlot(scope: string): RongjingOutputScope | undefined {
  switch (scope) {
    case "batch": return "batch-output";
    case "office": return "office-output";
    case "collage": return "collage-output";
    case "ai": return "ai-output";
    case "dewatermark": return "dewatermark-output";
    case "video": return "video-output";
    default: return undefined;
  }
}

type OutputProps = {
  scope: string;
  job?: RongjingJob;
  disabled?: boolean;
  active?: boolean;
  projectId?: string | null;
  projectPath?: string;
  defaultSubdir?: string;
  onDirectoryChange: (directory: string) => void;
};

export function requiresDesktopOutputFolder() {
  return !!getNativeBridge()?.selectDirectory;
}

export function RongjingOutputFolder(props: OutputProps) {
  if (requiresDesktopOutputFolder() && (props.scope === "batch" || props.scope === "office")) {
    return <DesktopOutputFolder key={props.scope} {...props} slot={props.scope === "batch" ? "batch-output" : "office-output"} />;
  }
  return <ProjectOutputFolder {...props} />;
}

function DesktopOutputFolder({ scope, slot, job, disabled, active = true, projectId, onDirectoryChange }: OutputProps & { slot: "batch-output" | "office-output" }) {
  const [folder, setFolder] = useState("");
  const [error, setError] = useState("");
  const [picking, setPicking] = useState(false);
  const picked = useRef(false);
  const lastKey = `tuyan.rongjing.output.${scope}`;
  const nativeManaged = isTauriRuntime();

  useEffect(() => {
    if (!active || picked.current) return;
    let current = true;
    onDirectoryChange("");
    setFolder("");
    setError("");
    const bridge = getNativeBridge();
    async function restore() {
      try {
        const last = (await bridge?.rongjingExportDirectory?.(slot)) || (nativeManaged ? null : read(lastKey));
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
  }, [active, lastKey, nativeManaged, onDirectoryChange, slot]);

  async function pick() {
    setPicking(true);
    try {
      const value = await getNativeBridge()?.selectDirectory("选择导出文件夹", folder || undefined, slot);
      if (!value) return;
      picked.current = true;
      setFolder(value);
      setError("");
      if (!nativeManaged) write(lastKey, value);
      onDirectoryChange(value);
    } catch {
      setError("无法选择或记住导出文件夹，请重试。");
    } finally {
      setPicking(false);
    }
  }

  const savedDir = job?.status === "completed" ? (job.outputDirectory || "") : "";
  const saved = savedDir && job?.results.length
    ? `已保存 ${job.results.length} 个到「${folderName(savedDir)}」` : "";
  const targetToOpen = savedDir || folder;
  return <span className="rj-output-folder rj-output-folder--desktop">
    <button type="button" disabled={disabled || picking} onClick={() => void pick()}>选择导出文件夹…</button>
    {(error || folder) && <small role={error ? "alert" : "status"} title={targetToOpen || undefined}>{error || saved || folder}</small>}
    {targetToOpen && !error && <button type="button" className="rj-output-open" onClick={() => { setError(""); void openRongjingOutputFolder(targetToOpen, projectId, slot).catch(reason => setError(reason instanceof Error ? reason.message : "未能打开导出文件夹")); }}>打开</button>}
  </span>;
}

function ProjectOutputFolder({ scope, job, disabled, active = true, projectId, projectPath, defaultSubdir = "visuals", onDirectoryChange }: OutputProps) {
  const slot = scopeToOutputSlot(scope);
  const lastKey = `tuyan.rongjing.output.${scope}`;
  const nativeManaged = isTauriRuntime();
  const [folder, setFolder] = useState(() => (nativeManaged ? PROJECT : (read(lastKey) ?? PROJECT)));
  const [authorizedFolder, setAuthorizedFolder] = useState<string>("");
  const [recent, setRecent] = useState(recentFolders);
  const [error, setError] = useState("");
  const picked = useRef(false);

  useEffect(() => { onDirectoryChange(folder); }, [folder, onDirectoryChange]);

  useEffect(() => {
    if (!nativeManaged || !slot || !active || picked.current) return;
    let current = true;
    const bridge = getNativeBridge();
    void bridge?.rongjingExportDirectory?.(slot).then(async last => {
      if (!current || picked.current || !last) return;
      const available = bridge.pathExists ? await bridge.pathExists(last, true) : true;
      if (!current || picked.current) return;
      if (available) {
        setAuthorizedFolder(last);
        if (read(lastKey) === last) setFolder(last);
      }
    }).catch(() => undefined);
    return () => { current = false; };
  }, [active, lastKey, nativeManaged, slot]);

  useEffect(() => {
    if (!folder) return;
    const bridge = getNativeBridge();
    if (!bridge?.pathExists) return;
    let current = true;
    void bridge.pathExists(folder, true).then(exists => {
      if (!current || exists) return;
      setError("所选文件夹暂不可用，请连接磁盘或重新选择");
    }).catch(() => { if (current) setError("无法检查导出文件夹，请重新选择"); });
    return () => { current = false; };
  }, [folder]);

  function choose(value: string) {
    picked.current = true;
    setFolder(value); setError(""); write(lastKey, value);
    if (value) {
      rememberPath(scope, "output", value);
      const next = [value, ...recentFolders().filter(item => item !== value)].slice(0, 5);
      write(RECENT_KEY, JSON.stringify(next)); setRecent(next);
    }
  }

  async function pick() {
    const bridge = getNativeBridge();
    if (!bridge) { setError("请在桌面版工作台中选择导出文件夹"); return; }
    try {
      const value = await bridge.selectDirectory("选择导出文件夹", folder || undefined, slot);
      if (value) {
        setAuthorizedFolder(value);
        choose(value);
      }
    } catch {
      setError("无法选择导出文件夹，请重试");
    }
  }

  const projectDefaultPath = projectPath ? `${projectPath.replace(/[\\/]+$/, "")}/${defaultSubdir}` : "";
  const completedDir = resolveJobOutputDirectory(job, projectPath);
  const displayTarget = completedDir || folder || projectDefaultPath;
  const directStatus = completedDir && job?.status === "completed"
    ? `已保存 ${job.results.length} 个到「${folderName(completedDir)}」`
    : folder
      ? folder
      : projectDefaultPath
        ? `${folderName(projectPath ?? "")}/${defaultSubdir}`
        : "";
  const extraOptions = nativeManaged
    ? (authorizedFolder ? [{ value: authorizedFolder, label: folderName(authorizedFolder) }] : [])
    : recent.map(item => ({ value: item, label: folderName(item) }));
  const options = [
    { value: PROJECT, label: "当前项目" },
    ...extraOptions,
    { value: PICK, label: "选择其他文件夹…" },
  ];
  const canOpen = Boolean(displayTarget && (getNativeBridge()?.revealRongjingOutput || getNativeBridge()?.revealPath));
  return <span className="rj-output-folder">
    <WorkbenchSelect label="导出位置" value={folder} displayLabel={folder ? folderName(folder) : "当前项目"} options={options} disabled={disabled} onChange={value => value === PICK ? void pick() : choose(value)} />
    {(error || directStatus) && <small role={error ? "alert" : "status"} title={displayTarget || undefined}>{error || directStatus}</small>}
    {canOpen && !error && <button type="button" className="rj-output-open" title={displayTarget} onClick={() => { setError(""); void openRongjingOutputFolder(displayTarget, projectId, slot).catch(reason => setError(reason instanceof Error ? reason.message : "文件夹尚未生成或无法打开")); }}>打开文件夹</button>}
  </span>;
}
