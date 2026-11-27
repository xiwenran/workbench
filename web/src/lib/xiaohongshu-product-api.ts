import { isTauriRuntime, tauriInvoke } from "./tauri-bridge.js";

export type ProductEntry = "templates" | "drive" | "upload";
export interface ProductTemplate { id: string; name: string; previewUrl: string; referencePath: string; custom: boolean; images?: Omit<ProductTemplate, "images">[] }
export interface ProductWorkspace {
  templates: ProductTemplate[];
  bindings: Record<ProductEntry, { name: string; path: string }>;
  outputDirectory: string;
  configPath: string;
}
export interface ProductSettings {
  mcp: { url: string; tokenConfigured: boolean };
  upload: { clientId: string; accessTokenConfigured: boolean };
  qianfan: { bitBrowserUrl: string; windowId: string; shopName: string };
  feishu: { appId: string; appToken: string; productTableId: string; skuTableId: string };
  capabilities: { secretStorage: boolean };
}
export type ProductPublicSettings = {
  mcp?: { url: string }; upload?: { clientId: string };
  qianfan?: ProductSettings["qianfan"]; feishu?: ProductSettings["feishu"];
};
export type ProductSecretName = "mcpToken" | "baiduAccessToken" | "feishuAppSecret";

let activeProductProjectId = "";
let activeProductSettingsRevision = "";

async function request<T>(method: string, action: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/xiaohongshu-products/${action}`, {
    method, credentials: "same-origin", cache: "no-store", signal,
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const value = await response.json().catch(() => null);
  if (!response.ok) throw new Error(typeof value?.error === "string" ? value.error : "商品服务请求失败，请重试。");
  if (!value || typeof value !== "object") throw new Error("商品服务返回的数据无法读取，请重试。");
  return value as T;
}

async function resolveProductProjectId(): Promise<string> {
  if (activeProductProjectId) return activeProductProjectId;
  const boot = await fetch("/api/bootstrap", { credentials: "same-origin", cache: "no-store" }).then(r => r.json()).catch(() => null);
  const id = boot?.businessWorkspaces?.products?.id ?? "";
  if (typeof id === "string" && id) activeProductProjectId = id;
  return activeProductProjectId;
}

async function tauriProductSettings(action: Record<string, unknown>): Promise<Record<string, unknown>> {
  const project = await resolveProductProjectId();
  if (!project) throw new Error("商品工作区尚未就绪，请先打开商品管理。");
  const result = await tauriInvoke<Record<string, unknown>>("workbench_product_settings", { project, action });
  if (typeof result?.revision === "string") activeProductSettingsRevision = result.revision;
  return result;
}

export const xiaohongshuProductApi = {
  workspace: (projectId: string, signal?: AbortSignal) => {
    activeProductProjectId = projectId;
    return request<ProductWorkspace>("GET", `workspace?projectId=${encodeURIComponent(projectId)}`, undefined, signal);
  },
  settings: async () => {
    if (isTauriRuntime()) {
      const res = await tauriProductSettings({ type: "read" });
      return (res.settings ?? res) as ProductSettings;
    }
    return request<ProductSettings>("GET", "settings");
  },
  updateSettings: async (value: ProductPublicSettings) => {
    if (isTauriRuntime()) {
      if (!activeProductSettingsRevision) await tauriProductSettings({ type: "read" });
      const res = await tauriProductSettings({ type: "save", patch: value, revision: activeProductSettingsRevision });
      return (res.settings ?? res) as ProductSettings;
    }
    return request<ProductSettings>("PATCH", "settings", value);
  },
  setSecret: async (name: ProductSecretName, value: string | null) => {
    if (isTauriRuntime()) {
      return tauriProductSettings({ type: "setSecret", slot: name, value });
    }
    return request<unknown>("PUT", "settings/secret", { name, value });
  },
  check: async (target: "mcp" | "upload" | "qianfan") => {
    if (isTauriRuntime()) {
      if (!activeProductSettingsRevision) await tauriProductSettings({ type: "read" });
      const type = target === "qianfan" ? "checkBrowser" : "checkDrive";
      return tauriProductSettings({ type, revision: activeProductSettingsRevision }) as Promise<{ status: string; message: string }>;
    }
    return request<{ status: string; message: string }>("POST", "settings/check", { target });
  },
  addTemplate: (value: { projectId: string; name: string; referencePath: string }) => request<ProductTemplate>("POST", "templates", value),
  trashTemplate: (id: string) => request<{ trashed: boolean }>("POST", `templates/${encodeURIComponent(id)}/trash`)
};
