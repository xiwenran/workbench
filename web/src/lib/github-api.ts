export interface GitHubStatus { available: boolean; version: string | null; authentication: "unknown" }
export interface GitHubRepository { id: number; name: string; fullName: string; description: string | null; url: string; visibility: "public" | "private" }
export interface GitHubRepositories { repositories: GitHubRepository[]; page: number; nextPage: number | null }
export interface GitHubMapping { localProjectId: string; repositoryId: number; fullName: string; url: string; updatedAt: string }
export interface GitHubMappings { mappings: GitHubMapping[]; localProjects: { id: string; name: string; path: string; kind: "content" | "directory" }[] }

const errorMessages: Record<string, string> = {
  CLI_NOT_FOUND: "未找到 GitHub 命令工具，暂时无法查看仓库。",
  AUTH_REQUIRED: "GitHub 尚未登录。请先在本机登录，再点击刷新重试。",
  PERMISSION_DENIED: "当前 GitHub 账户没有访问该仓库的权限。",
  GITHUB_NETWORK_ERROR: "无法连接 GitHub，请检查网络后重试。",
  GITHUB_INVALID_RESPONSE: "GitHub 返回的数据无法读取，请重试。",
  INVALID_PAGE: "仓库页码有误，请刷新仓库列表。",
  INVALID_MAPPING: "关联信息有误，请重新选择本地项目和仓库。",
  UNREGISTERED_PROJECT: "本地项目已不在登记列表中，请重新打开此页面。",
  GITHUB_STORAGE_ERROR: "本地关联记录无法读取或保存，请检查保存位置。"
};
export class GitHubApiError extends Error {
  constructor(message: string, public readonly code?: string) { super(message); }
}
async function request<T>(method: string, action: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api/github/${action}`, {
    method, credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }).catch(() => { throw new GitHubApiError("无法连接本地服务，请检查图言是否正在运行后重试。"); });
  if (!response.ok) {
    const result = await response.json().catch(() => null) as { error?: string; code?: string } | null;
    const code = result?.code;
    const message = response.status === 401 && code !== "AUTH_REQUIRED"
      ? "本地图言连接已失效，请重新打开图言后重试。"
      : (code && errorMessages[code]) || result?.error || "GitHub 操作失败，请重试。";
    throw new GitHubApiError(message, code);
  }
  return response.json() as Promise<T>;
}
export const githubApi = {
  status: () => request<GitHubStatus>("GET", "status"),
  repositories: (page = 1) => request<GitHubRepositories>("GET", `repositories?page=${page}`),
  mappings: () => request<GitHubMappings>("GET", "mappings"),
  saveMapping: (mapping: Pick<GitHubMapping, "localProjectId" | "repositoryId" | "fullName">) => request<GitHubMappings>("PUT", "mappings", mapping)
};
