import type { ReactNode } from "react";
import type { EnvironmentFile } from "../lib/workspace-environment-api.js";
import { contextLabel, type Usage } from "../lib/conversation-controls.js";

export type InspectorTab = "files" | "tasks" | "preview" | "usage";
const TABS: Array<[InspectorTab, string]> = [["files", "文件"], ["tasks", "任务"], ["preview", "预览"], ["usage", "用量"]];

export function InspectorTabs({ tab, onTab }: { tab: InspectorTab; onTab(tab: InspectorTab): void }) {
  return <div role="tablist" aria-label="检查器" className="conversation-inspector__tabs">{TABS.map(([id, label]) =>
    <button type="button" key={id} role="tab" aria-selected={tab === id} onClick={() => onTab(id)}>{label}</button>)}</div>;
}

export function ConversationInspector({ tab, onTab, onClose, files, onOpenFile, task, usage, usageError, busy }: {
  tab: Exclude<InspectorTab, "preview">; onTab(tab: InspectorTab): void; onClose(): void;
  files: EnvironmentFile[]; onOpenFile(path: string): void; task: ReactNode;
  usage: Usage | null; usageError?: string; busy: boolean;
}) {
  return <aside className="conversation__preview conversation-inspector">
    <header><InspectorTabs tab={tab} onTab={onTab} /><button type="button" onClick={onClose}>关闭</button></header>
    {tab === "files" && <section aria-label="工作区差异">{files.length === 0 ? <p>当前工作区没有可显示的未提交差异。</p> : files.map((file) =>
      <button type="button" key={`${file.status}:${file.path}`} onClick={() => onOpenFile(file.path)}><span>{file.status}</span>{file.path}</button>)}</section>}
    {tab === "tasks" && <section aria-label="当前任务">{task || <p>{busy ? "当前回合进行中" : "当前没有进行中的任务。"}</p>}</section>}
    {tab === "usage" && <section aria-label="用量"><p>{contextLabel(usage)}</p>{usageError && <p role="alert">{usageError}</p>}{usage && <>
      <p>最近一轮 {usage.last.totalTokens} token</p>
      {typeof usage.total?.totalTokens === "number" && <p>本会话累计 {usage.total.totalTokens} token</p>}
    </>}</section>}
  </aside>;
}
