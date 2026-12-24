import { isTauriRuntime, tauriInvoke } from "./tauri-bridge.js";
import type { CodexThread, ConversationLink, ConversationTurnInput } from "@core/conversation-types.js";

export type ProductEntry = "templates" | "drive" | "upload" | "ops";
export interface ProductTemplate { id: string; name: string; previewUrl: string; referencePath: string; custom: boolean; images?: Omit<ProductTemplate, "images">[] }
export interface ProductWorkspace {
  templates: ProductTemplate[];
  bindings: Partial<Record<ProductEntry, { name: string; path: string }>>;
  outputDirectory?: string;
  configPath?: string;
  nativeConversations?: boolean;
}
export type ProductAttachment = NonNullable<ConversationTurnInput["attachments"]>[number] | { type: "skill"; name: string; path: string };
type ProductConversation = { thread: CodexThread; link: ConversationLink; draftState: { attachments: ProductAttachment[] }; notice?: string };

const skillNames = {
  templates: "xiaohongshu-product-upload",
  drive: "baidu-netdisk",
  upload: "xiaohongshu-product-upload",
  ops: "xiaohongshu-shop-ops"
} as const;
const object = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const pathIsAbsolute = (value: unknown): value is string => typeof value === "string" && /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(value) && !value.includes("\0");

function readTemplate(value: unknown): Omit<ProductTemplate, "images"> {
  const item = object(value);
  if (!item || typeof item.id !== "string" || !item.id || typeof item.name !== "string" || !item.name.trim()
    || typeof item.custom !== "boolean" || !pathIsAbsolute(item.referencePath)
    || item.previewUrl !== `/api/xiaohongshu-products/templates/${encodeURIComponent(item.id)}/preview`) {
    throw new Error("商品模板资料不完整，请重新读取。");
  }
  return { id: item.id, name: item.name, custom: item.custom, referencePath: item.referencePath, previewUrl: item.previewUrl };
}

function readWorkspace(value: unknown, projectId: string): ProductWorkspace {
  const data = object(value);
  if (!data || !Array.isArray(data.templates) || ("projectId" in data && data.projectId !== projectId)) {
    throw new Error("商品工作区资料不完整，请重新读取。");
  }
  const templates = data.templates.map((group) => {
    const template = readTemplate(group);
    if (!("images" in group)) return template;
    if (!Array.isArray(group.images) || !group.images.length) throw new Error("商品模板组没有可核对的图片，请重新读取。");
    return { ...template, images: group.images.map(readTemplate) };
  });
  const supplied = object(data.bindings);
  const bindings: ProductWorkspace["bindings"] = {};
  for (const entry of ["templates", "drive", "upload", "ops"] as const) {
    const binding = object(supplied?.[entry]);
    if (binding?.name === skillNames[entry] && pathIsAbsolute(binding.path) && /[\\/]SKILL\.md$/.test(binding.path)) {
      bindings[entry] = { name: skillNames[entry], path: binding.path };
    }
  }
  return {
    templates, bindings,
    ...(pathIsAbsolute(data.outputDirectory) ? { outputDirectory: data.outputDirectory } : {}),
    ...(pathIsAbsolute(data.configPath) ? { configPath: data.configPath } : {}),
    nativeConversations: isTauriRuntime() && data.projectId === projectId && pathIsAbsolute(data.outputDirectory)
  };
}

export function productConversationTask(link: unknown, projectId: string): ProductEntry | undefined {
  const record = object(link);
  const source = object(record?.historySource);
  const task = object(source?.productWorkspace)?.task;
  if (record?.projectId === projectId && source?.projectId === projectId
    && (task === "templates" || task === "drive" || task === "upload" || task === "ops")) return task;
}

export function ownsProductConversation(link: unknown, projectId: string, task: ProductEntry): boolean {
  return productConversationTask(link, projectId) === task;
}

export function nativeProductTurn(input: ConversationTurnInput, supplied: ProductAttachment[] = [], steering = false) {
  const files: ProductAttachment[] = [...supplied, ...(input.attachments ?? []), ...(input.skillPaths ?? []).map((skill) => ({ ...skill, type: "skill" as const }))];
  const source = input.composerSource;
  const direct = source?.text === input.text && source.userRanges.length === 1 && source.userRanges[0]?.start === 0 && source.userRanges[0]?.end === input.text.length;
  const hasExecution = !steering && Boolean(input.model || input.effort);
  return {
    text: input.text,
    ...(direct ? { composerText: input.text } : {}),
    ...(hasExecution ? { execution: { ...(input.model ? { model: input.model } : {}), ...(input.effort ? { effort: input.effort } : {}) } } : {}),
    ...(!steering && input.permissionMode ? { permissionMode: input.permissionMode } : {}),
    ...(!steering && input.mode ? { workingMode: input.mode } : {}),
    ...(!steering && input.desktopApprovalMode ? { approvalPreset: input.desktopApprovalMode } : {}),
    attachments: [...new Map(files.map(file => [`${file.type}:${file.path}`, file])).values()]
  };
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

export interface ShopOrderSkuItem {
  label: string;
  orders: number;
  qty: number;
  amount: number;
}

export interface ShopOrderSummary {
  source_files?: string[];
  date_range?: [string, string];
  total_unique_orders: number;
  gross_paid_orders: number;
  gross_paid_amount: number;
  net_orders: number;
  net_amount: number;
  cancelled_orders: number;
  refund_orders: number;
  refund_amount: number;
  multi_sku_orders?: number;
  recent_7d_range?: [string, string];
  recent_7d_net_orders: number;
  recent_7d_net_amount: number;
  top_skus?: ShopOrderSkuItem[];
}

export interface ShopProductCardReport {
  period?: string;
  exposure_users: number;
  click_users: number;
  ctr: number;
  pay_rate: number;
  pay_amount: number;
  pay_users: number;
  exposures: number;
  clicks: number;
}

export interface ShopSearchOverviewReport {
  pay_amount: number;
  pay_amount_share: number;
  pay_orders: number;
  pay_buyers: number;
  click_users: number;
  click_rate: number;
  pay_rate: number;
}

export interface ShopSearchWordItem {
  word: string;
  pay_amount: number;
  pay_orders: number;
  pay_buyers: number;
  exposure_users: number;
  click_users: number;
  click_rate: number;
  pay_rate: number;
}

export interface ShopDatacenterSummary {
  date_tag?: string;
  collected_at?: string;
  range_preset?: string;
  cards?: [string, string][];
  product_card?: ShopProductCardReport | null;
  search_overview?: ShopSearchOverviewReport | null;
  search_words?: ShopSearchWordItem[];
  note_rows?: number;
  note_reads?: number;
  note_clicks?: number;
  note_pay_orders?: number;
  note_pay_amount?: number;
}

export interface ShopOpsDigest {
  generated_at?: string;
  data_dir?: string;
  orders?: Record<string, ShopOrderSummary>;
  datacenter?: Record<string, ShopDatacenterSummary>;
}

export interface ShopOpsDigestResponse {
  dataDir: string;
  defaultDataDir: string;
  configuredDataDir: string | null;
  digestPath: string;
  digest: ShopOpsDigest | null;
  digestError?: string | null;
}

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
  workspace: async (projectId: string, signal?: AbortSignal) => {
    activeProductProjectId = projectId;
    return readWorkspace(await request<unknown>("GET", `workspace?projectId=${encodeURIComponent(projectId)}`, undefined, signal), projectId);
  },
  async startConversation(projectId: string, task: ProductEntry, cwd: string, requestId: string, templateIds: string[], sourceThreadId?: string) {
    const reply = await request<ProductConversation>("POST", "conversations", { projectId, task, requestId, templateIds, sourceThreadId });
    if (!reply.thread?.id || reply.thread.cwd !== cwd || !ownsProductConversation(reply.link, projectId, task) || !Array.isArray(reply.draftState?.attachments)) {
      throw new Error("商品会话归属或参考资料无法核对，请重试原请求。");
    }
    return reply;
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
  trashTemplate: (id: string) => request<{ trashed: boolean }>("POST", `templates/${encodeURIComponent(id)}/trash`),
  shopDigest: (projectId: string, signal?: AbortSignal) =>
    request<ShopOpsDigestResponse>("GET", `shop-ops/digest?projectId=${encodeURIComponent(projectId)}`, undefined, signal),
  saveShopDataDir: (projectId: string, dataDir: string | null) =>
    request<ShopOpsDigestResponse>("POST", "shop-ops/data-dir", { projectId, dataDir })
};
