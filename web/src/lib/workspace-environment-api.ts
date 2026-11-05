export interface EnvironmentFile { path: string; status: string }
export interface EnvironmentWorktree { path: string; branch: string; detached: boolean; current: boolean }
export interface EnvironmentSnapshot {
  cwd: string; git: boolean; changedFiles: number; insertions: number; deletions: number;
  files: EnvironmentFile[]; branch: string; detached: boolean; upstream: string;
  ahead: number; behind: number; branches: string[]; worktrees: EnvironmentWorktree[]; primaryWorktree: string;
}

async function request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  const value = text ? JSON.parse(text) as { error?: string } : {};
  if (!response.ok) throw new Error(value.error || "环境信息暂时读不到");
  return value as T;
}

export const workspaceEnvironmentApi = {
  read: (cwd: string) => request<EnvironmentSnapshot>("GET", `/api/workspace/environment?cwd=${encodeURIComponent(cwd)}`),
  open: (cwd: string, target: "cursor" | "vscode" | "terminal" | "finder") => request("POST", "/api/workspace/environment/open", { cwd, target }),
  commit: (cwd: string, message: string) => request<{ message: string }>("POST", "/api/workspace/environment/commit", { cwd, message }),
  push: (cwd: string) => request<{ message: string }>("POST", "/api/workspace/environment/push", { cwd }),
  switchBranch: (cwd: string, branch: string) => request("POST", "/api/workspace/environment/switch", { cwd, branch }),
  addWorktree: (cwd: string, name: string) => request<{ path: string }>("POST", "/api/workspace/environment/worktree", { cwd, name }),
  removeWorktree: (cwd: string, path: string, force = false) => request("POST", "/api/workspace/environment/worktree/remove", { cwd, path, force }),
  registerDirectory: (cwd: string) => request("POST", "/api/conversations/directories", { cwd })
};
