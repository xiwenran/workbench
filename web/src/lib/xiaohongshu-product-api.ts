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
export const xiaohongshuProductApi = {
  workspace: (projectId: string, signal?: AbortSignal) => request<ProductWorkspace>("GET", `workspace?projectId=${encodeURIComponent(projectId)}`, undefined, signal),
  settings: () => request<ProductSettings>("GET", "settings"),
  updateSettings: (value: ProductPublicSettings) => request<ProductSettings>("PATCH", "settings", value),
  setSecret: (name: ProductSecretName, value: string | null) => request<unknown>("PUT", "settings/secret", { name, value }),
  check: (target: "mcp" | "upload" | "qianfan") => request<{ status: string; message: string }>("POST", "settings/check", { target }),
  addTemplate: (value: { projectId: string; name: string; referencePath: string }) => request<ProductTemplate>("POST", "templates", value),
  trashTemplate: (id: string) => request<{ trashed: boolean }>("POST", `templates/${encodeURIComponent(id)}/trash`)
};
