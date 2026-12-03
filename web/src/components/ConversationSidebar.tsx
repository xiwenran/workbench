import type { KeyboardEvent, MouseEvent } from "react";
import type { CodexThread } from "@core/conversation-types.js";
import type { WorkspaceDirectory } from "../shared/contracts.js";

export interface SidebarDirectoryPage {
  threads: CodexThread[];
  nextCursor: string | null;
  loading: boolean;
  error: string;
}

export interface SidebarRelatedTask {
  taskId: string;
  cwd: string;
  executorThreadId?: string;
  contract: { name: string };
}

export interface ConversationSidebarProps {
  searchInput: string;
  onSearchInputChange: (value: string) => void;
  onSearchSubmit: () => void;
  onNewChat: () => void;
  preferencesError: string;
  preferencesLoaded: boolean;
  onRetryPreferences: () => void;
  pinnedThreads: Record<string, { cwd: string; title: string }>;
  allKnownThreads: CodexThread[];
  executorThreadIds: Set<string>;
  isHiddenInternalThread: (id: string, title: string) => boolean;
  originalThreadTitle: (thread: { id?: string; name?: string | null; preview?: string | null }) => string;
  threadTitle: (thread: { id?: string; name?: string | null; preview?: string | null }) => string;
  threadId: string;
  cwd: string;
  onSelectThread: (directory: string, id: string) => void;
  onOpenMenu: (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, id: string, directory: string, title: string) => void;
  onRowMenuKey: (event: KeyboardEvent<HTMLElement>, id: string, directory: string, title: string) => void;
  relatedTasks: (controllerId: string) => SidebarRelatedTask[];
  threadsLoading: boolean;
  threadsError: string;
  onRetryThreads: () => void;
  directories: string[];
  workspaceDirectories: WorkspaceDirectory[];
  directoryPages: Record<string, SidebarDirectoryPage>;
  openDirectories: Record<string, boolean>;
  directoryLabel: (directory: string) => string;
  visibleThreadsForDirectory: (directory: string) => CodexThread[];
  onToggleDirectory: (directory: string) => void;
  onOpenDirectoryMenu?: (event: MouseEvent<HTMLElement>, directory: string) => void;
  onLoadDirectory: (directory: string, cursor?: string) => void;
  recentCursor: string | null;
  onLoadMoreRecent: () => void;
}

export function ConversationSidebar({
  searchInput,
  onSearchInputChange,
  onSearchSubmit,
  onNewChat,
  preferencesError,
  preferencesLoaded,
  onRetryPreferences,
  pinnedThreads,
  allKnownThreads,
  executorThreadIds,
  isHiddenInternalThread,
  originalThreadTitle,
  threadTitle,
  threadId,
  cwd,
  onSelectThread,
  onOpenMenu,
  onRowMenuKey,
  relatedTasks,
  threadsLoading,
  threadsError,
  onRetryThreads,
  directories,
  workspaceDirectories,
  directoryPages,
  openDirectories,
  directoryLabel,
  visibleThreadsForDirectory,
  onToggleDirectory,
  onOpenDirectoryMenu,
  onLoadDirectory,
  recentCursor,
  onLoadMoreRecent,
}: ConversationSidebarProps) {
  return <aside className="conversation__nav conversation__nav--sample" aria-label="项目与会话">
    <form className="conversation__search" onSubmit={(event) => { event.preventDefault(); onSearchSubmit(); }}>
      <input aria-label="搜索会话" placeholder="搜索会话…" value={searchInput} onChange={(event) => onSearchInputChange(event.target.value)} />
      <button type="submit" aria-label="搜索">⌕</button>
    </form>
    <button className="conversation__new-chat" type="button" aria-label="新聊天" onClick={onNewChat}>
      <span aria-hidden="true">＋</span><span>新聊天</span>
    </button>
    {preferencesError && <p className="conversation__load-state conversation__load-state--error" role="alert">
      {preferencesError}<button onClick={onRetryPreferences}>重试</button>
    </p>}
    <div className="conversation__nav-heading"><span>置顶</span></div>
    {Object.entries(pinnedThreads).filter(([id, pinned]) => {
      if (executorThreadIds.has(id)) return false;
      const entry = allKnownThreads.find((thread) => thread.id === id) ?? { id, preview: pinned.title };
      return !isHiddenInternalThread(id, originalThreadTitle(entry));
    }).map(([id, pinned]) => {
      const entry = allKnownThreads.find((thread) => thread.id === id) ?? { id, preview: pinned.title };
      const displayTitle = threadTitle(entry);
      return <div className="conversation__nav-thread" key={id} onContextMenu={(event) => onOpenMenu(event, id, pinned.cwd, originalThreadTitle(entry))} onKeyDown={(event) => onRowMenuKey(event, id, pinned.cwd, originalThreadTitle(entry))}>
        <button className={`conversation__nav-thread-main${threadId === id ? " is-active" : ""}`} title={originalThreadTitle(entry)} onClick={() => onSelectThread(pinned.cwd, id)}>{displayTitle}</button>
        <button type="button" className="conversation__nav-thread-options" aria-label={`更多操作 ${displayTitle}`} title="会话操作"
          onClick={event => onOpenMenu(event, id, pinned.cwd, originalThreadTitle(entry))}>⋯</button>
        {relatedTasks(id).map(task => <button key={task.taskId} className="conversation__collaboration-related" aria-label={`打开协作任务：${task.contract.name}`} onClick={() => onSelectThread(task.cwd, task.executorThreadId!)}>↳ {task.contract.name}</button>)}
        <span className="conversation__pinned-indicator" aria-label="已置顶">◆</span>
      </div>;
    })}
    <div className="conversation__nav-heading"><span>项目</span></div>
    {threadsLoading && <p className="conversation__load-state" role="status">正在读取最近会话…</p>}
    {threadsError && <p className="conversation__load-state conversation__load-state--error" role="alert">
      会话读取失败：{threadsError}<button onClick={onRetryThreads}>重试</button>
    </p>}
    {directories.map((directory) => {
      const unavailable = workspaceDirectories.find((entry) => entry.cwd === directory && entry.status !== "available");
      const page = directoryPages[directory];
      const visible = visibleThreadsForDirectory(directory);
      return <div className="conversation__nav-project" key={directory}>
        <div className="conversation__nav-project-head" onContextMenu={(event) => onOpenDirectoryMenu?.(event, directory)}>
          <button className={`conversation__nav-project-toggle${cwd === directory ? " is-current" : ""}`} disabled={!preferencesLoaded || Boolean(unavailable)} title={directory} aria-expanded={openDirectories[directory] !== false} onClick={() => onToggleDirectory(directory)}>
            <span className="conversation__chevron" aria-hidden="true">{openDirectories[directory] !== false ? "⌄" : "›"}</span>
            <span className="conversation__project-name">{directoryLabel(directory)}{unavailable ? " · 目录不可用" : ""}</span>
          </button>
          {onOpenDirectoryMenu && <button type="button" className="conversation__nav-project-options" aria-label={`更多操作 ${directoryLabel(directory)}`} title="文件夹操作" onClick={(event) => onOpenDirectoryMenu(event, directory)}>⋯</button>}
        </div>
        {unavailable && <p className="conversation__load-state conversation__load-state--error">{unavailable.error || "目录不可用，请检查文件夹位置"}</p>}
        {!unavailable && openDirectories[directory] !== false && <div className="conversation__nav-project-threads">
          {visible.map((entry) => {
            const title = threadTitle(entry);
            const originalCwd = entry.cwd ?? directory;
            return <div className="conversation__nav-thread" key={entry.id} onContextMenu={(event) => onOpenMenu(event, entry.id, originalCwd, originalThreadTitle(entry))} onKeyDown={(event) => onRowMenuKey(event, entry.id, originalCwd, originalThreadTitle(entry))}>
              <button className={`conversation__nav-thread-main${threadId === entry.id ? " is-active" : ""}`} title={originalThreadTitle(entry)} onClick={() => onSelectThread(originalCwd, entry.id)}>{title}</button>
              <button type="button" className="conversation__nav-thread-options" aria-label={`更多操作 ${title}`} title="会话操作"
                onClick={event => onOpenMenu(event, entry.id, originalCwd, originalThreadTitle(entry))}>⋯</button>
              {relatedTasks(entry.id).map(task => <button key={task.taskId} className="conversation__collaboration-related" aria-label={`打开协作任务：${task.contract.name}`} onClick={() => onSelectThread(task.cwd, task.executorThreadId!)}>↳ {task.contract.name}</button>)}
            </div>;
          })}
          {page?.loading && <p className="conversation__load-state" role="status">正在读取…</p>}
          {page?.error && <p className="conversation__load-state conversation__load-state--error" role="alert">{page.error}<button onClick={() => onLoadDirectory(directory)}>重试</button></p>}
          {!page?.loading && !page?.error && visible.length === 0 && <p className="conversation__load-state">此目录暂无会话。</p>}
          {page?.nextCursor && <button className="conversation__more" onClick={() => onLoadDirectory(directory, page.nextCursor!)}>加载更多</button>}
        </div>}
      </div>;
    })}
    {recentCursor && <button className="conversation__more" onClick={onLoadMoreRecent}>加载更多最近会话</button>}
  </aside>;
}
