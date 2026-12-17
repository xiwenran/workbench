import { useEffect, useState } from "react";
import type { EnvironmentSnapshot } from "../lib/workspace-environment-api.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";

export function WorkspaceEnvironment({ snapshot, loading, error, notice, busy, records, sessionBusy, sources, onClose, onRefresh, onOpen, onCommit, onPush, onSwitch, onCreateWorktree, onUseWorktree, onRemoveWorktree, onAddFiles }: {
  snapshot: EnvironmentSnapshot | null; loading: boolean; error: string; notice: string; busy: string;
  records: number; sessionBusy: boolean; sources: string[];
  onClose(): void; onRefresh(): void;
  onOpen(target: "cursor" | "vscode" | "terminal" | "finder"): void;
  onCommit(message: string): void; onPush(): void; onSwitch(branch: string): void;
  onCreateWorktree(name: string): void; onUseWorktree(path: string): void; onRemoveWorktree(path: string, force: boolean): Promise<void>;
  onAddFiles(files: File[]): void;
}) {
  const [message, setMessage] = useState("");
  const [name, setName] = useState("");
  const [pendingRemove, setPendingRemove] = useState("");
  useEffect(() => {
    const close = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [onClose]);
  const git = snapshot?.git ? snapshot : null;
  const fileManagerName = typeof navigator !== "undefined" && /win/i.test(navigator.platform || navigator.userAgent) ? "资源管理器" : "访达";
  return <section className="workspace-env" aria-label="环境信息">
    <header><span>环境信息</span><button type="button" onClick={onRefresh} aria-label="刷新环境信息">刷新</button></header>
    {loading && <p role="status">正在读取…</p>}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <div className="workspace-env__row"><span>变更</span><strong>{git ? `${git.changedFiles} +${git.insertions} -${git.deletions}` : "—"}</strong></div>
    <div className="workspace-env__row"><span>本地</span><strong title={snapshot?.cwd}>{snapshot?.cwd.split(/[\\/]/).at(-1) || "未选择"}</strong><button type="button" onClick={() => onOpen("finder")} aria-label={`在${fileManagerName}中显示`}>显示</button></div>
    <div className="workspace-env__row"><span>会话记录</span><strong>{records ? `${records} 条` : "尚未开始"}</strong></div>
    <div className="workspace-env__row"><span>Agent 运行时</span><strong>{sessionBusy ? "当前回合进行中" : "当前没有进行中的回合"}</strong></div>
    <div className="workspace-env__apps">
      {([["cursor", "Cursor"], ["vscode", "VS Code"], ["terminal", "终端"], ["finder", "目录"]] as const).map(([target, label]) =>
        <button type="button" key={target} disabled={!snapshot || !!busy} onClick={() => onOpen(target)}>{label}</button>)}
    </div>
    {git && <>
      <div className="workspace-env__row"><span>分支</span>
        <WorkbenchSelect
          label="切换分支"
          value={git.detached ? "" : git.branch}
          disabled={!!busy}
          options={[
            ...(git.detached ? [{ value: "", label: "DETACHED" }] : []),
            ...git.branches.map((branch) => ({ value: branch, label: branch })),
          ]}
          onChange={(value) => { if (value) onSwitch(value); }}
        />
        <strong>↑{git.ahead} ↓{git.behind}</strong></div>
      <label>提交说明<input aria-label="提交说明" value={message} maxLength={200} placeholder="说明这次提交" onChange={(event) => setMessage(event.target.value)} /></label>
      <p className="workspace-env__note">提交会纳入这个仓库里全部未提交的改动。</p>
      <div className="workspace-env__apps">
        <button type="button" disabled={!!busy || !message.trim()} onClick={() => onCommit(message)}>{busy === "commit" ? "提交中…" : "提交全部"}</button>
        <button type="button" disabled={!!busy} onClick={onPush}>{busy === "push" ? "推送中…" : "推送"}</button>
      </div>
      <div className="workspace-env__row"><span>比较分支</span><strong>{git.upstream || "无上游"} ← {git.detached ? "DETACHED" : git.branch}</strong></div>
      <p className="workspace-env__label">WORKTREES</p>
      {git.worktrees.length === 0 && <p>暂无附加工作树</p>}
      {git.worktrees.map((tree) => <div className="workspace-env__tree" key={tree.path}>
        <span title={tree.path}>{tree.branch || "DETACHED"}</span>
        <button type="button" disabled={tree.current || !!busy} onClick={() => onUseWorktree(tree.path)}>打开</button>
        <button type="button" disabled={tree.current || tree.path === git.primaryWorktree || !!busy} onClick={() => onRemoveWorktree(tree.path, pendingRemove === tree.path).then(() => setPendingRemove(""), (cause: unknown) => { if (pendingRemove !== tree.path && cause instanceof Error && cause.message.includes("未提交变更")) setPendingRemove(tree.path); })}>{pendingRemove === tree.path ? "确认删除" : "删除"}</button>
      </div>)}
      {pendingRemove && <p className="workspace-env__note">未提交的改动会在确认后丢失。再点一次「确认删除」。</p>}
      <div className="workspace-env__apps">
        <input aria-label="新工作树名称" value={name} placeholder="名称，如 fix-auth" onChange={(event) => setName(event.target.value)} />
        <button type="button" disabled={!!busy || !name.trim()} onClick={() => onCreateWorktree(name)}>{busy === "worktree" ? "…" : "新建"}</button>
      </div>
    </>}
    {!git && snapshot && <p>这个目录不是 Git 仓库。</p>}
    <div className="workspace-env__row"><span>来源</span><label className="workspace-env__add">添加<input type="file" multiple aria-label="添加来源到当前消息" onChange={(event) => { const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ""; if (files.length) onAddFiles(files); }} /></label></div>
    {sources.length === 0 ? <p>当前消息还没有附件</p> : sources.map((source) => <p key={source}>{source}</p>)}
    <button type="button" onClick={onClose}>关闭</button>
  </section>;
}
