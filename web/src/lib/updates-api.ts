export type UpdateChannel = "release" | "main";
export type UpdateLevel = "up_to_date" | "l1_overlay" | "l2_host" | "l3_full";

export interface ActiveOverlayInfo {
  version: string;
  commit: string;
  channel: string;
  installedAt: string;
}

export interface UpdateStatus {
  hostVersion: string;
  bundledCommit: string | null;
  bundledCodex: string | null;
  channel: UpdateChannel;
  activeOverlay: ActiveOverlayInfo | null;
  pendingRestart: ActiveOverlayInfo | null;
  canRestartNow: boolean;
  blockingTasks: string[];
}

export interface UpdateManifestAsset {
  fileName: string;
  sha256: string;
  size: number;
}

export interface UpdateManifestView {
  schemaVersion: number;
  version: string;
  commit: string;
  channel: string;
  publishedAt: string;
  notes: string;
  minHostVersion: string;
  minRuntimeCodex?: string | null;
  requiresHostUpdate?: boolean;
  requiresFullInstaller?: boolean;
  overlay?: UpdateManifestAsset | null;
  hostPackage?: UpdateManifestAsset | null;
  fullInstaller?: UpdateManifestAsset | null;
}

export interface UpdateCheckResult {
  channel: UpdateChannel;
  releaseTag: string;
  releaseUrl: string;
  level: UpdateLevel;
  canPullOverlay: boolean;
  manifest: UpdateManifestView;
  currentHostVersion: string;
  currentCommit: string | null;
}

export interface UpdatePullResult {
  installed: ActiveOverlayInfo;
  restartRequired: boolean;
  canRestartNow: boolean;
  blockingTasks: string[];
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    cache: "no-store",
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {})
    }
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      (payload && typeof payload === "object" && "error" in payload && payload.error && typeof payload.error === "object" && "message" in payload.error && typeof payload.error.message === "string")
        ? payload.error.message
        : (payload && typeof payload === "object" && "message" in payload && typeof payload.message === "string")
          ? payload.message
          : `请求失败（${response.status}）`;
    throw new Error(message);
  }
  return payload as T;
}

export function fetchUpdateStatus(): Promise<UpdateStatus> {
  return requestJson<UpdateStatus>("/api/updates/status");
}

export function saveUpdateConfig(patch: { channel: UpdateChannel }): Promise<UpdateStatus> {
  return requestJson<UpdateStatus>("/api/updates/config", {
    method: "PUT",
    body: JSON.stringify(patch)
  });
}

export function checkForUpdates(channel?: UpdateChannel): Promise<UpdateCheckResult> {
  return requestJson<UpdateCheckResult>("/api/updates/check", {
    method: "POST",
    body: channel ? JSON.stringify({ channel }) : undefined
  });
}

export function pullOverlayUpdate(channel?: UpdateChannel): Promise<UpdatePullResult> {
  return requestJson<UpdatePullResult>("/api/updates/pull", {
    method: "POST",
    body: channel ? JSON.stringify({ channel }) : undefined
  });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function describeUpdateLevel(level: UpdateLevel): { label: string; tone: "ok" | "warn" | "neutral" } {
  switch (level) {
    case "up_to_date":
      return { label: "已是最新", tone: "ok" };
    case "l1_overlay":
      return { label: "轻量界面更新 · 重启生效", tone: "ok" };
    case "l2_host":
      return { label: "含底层程序改动 · 需换宿主包", tone: "warn" };
    case "l3_full":
      return { label: "含运行环境升级 · 需完整安装包", tone: "warn" };
  }
}
