import type { LarkDocumentMessage } from "@core/lark-document-types.js";
export interface LarkStatus {
  toolAvailable: boolean;
  version: string | null;
  userAuthState: "ready" | "needsRefresh" | "needsAuthorization" | "unknown";
  scopes: string[];
  error?: string;
}
export interface LarkTarget { id: string; name: string; url: string; kind: "docx" | "docs" | "wiki" | "folder"; updatedAt: string }
export interface LarkTargets { targets: LarkTarget[] }

export class LarkApiError extends Error {
  constructor(message: string, public readonly code?: string) { super(message); }
}
const errorMessages: Record<string, string> = {
  CLI_NOT_FOUND: "未找到飞书连接工具。",
  AUTH_REQUIRED: "飞书需重新授权，请稍后在本机完成授权。",
  INVALID_TARGET: "入口名称或飞书链接有误，请检查后保存。",
  INVALID_TARGET_URL: "飞书链接有误，请填写文档、知识库页面或文件夹内容链接。",
  LARK_INVALID_STATUS: "飞书登录状态无法确认，请刷新本地状态。",
  LARK_CLI_FAILED: "飞书连接工具检查失败，请稍后重试。",
  LARK_STORAGE_ERROR: "常用入口无法读取或保存，请检查本地保存位置。"
};
const invalidResponse = () => new LarkApiError("本地服务返回的数据无法读取，请刷新重试。", "INVALID_RESPONSE");
async function request(method: string, action: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`/api/lark/${action}`, {
    method, credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }).catch(() => { throw new LarkApiError("无法连接本地服务，请检查工作台是否正在运行后重试。"); });
  const result: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const code = typeof result === "object" && result !== null && "code" in result && typeof result.code === "string" ? result.code : undefined;
    throw new LarkApiError(response.status === 401 && code !== "AUTH_REQUIRED"
      ? "本地工作台连接已失效，请重新打开工作台后重试。"
      : (code === "LARK_DOCUMENT_FAILED" && result && typeof result === "object" && "error" in result && typeof result.error === "string" ? result.error : (code && errorMessages[code]) || "飞书连接操作失败，请刷新重试。"), code);
  }
  return result;
}
function targetsResult(value: unknown): LarkTargets {
  if (typeof value !== "object" || value === null || !("targets" in value) || !Array.isArray(value.targets)) throw invalidResponse();
  if (!value.targets.every((entry: unknown) => typeof entry === "object" && entry !== null &&
    "id" in entry && typeof entry.id === "string" && "name" in entry && typeof entry.name === "string" &&
    "url" in entry && typeof entry.url === "string" && "kind" in entry && ["docx", "docs", "wiki", "folder"].includes(String(entry.kind)) &&
    "updatedAt" in entry && typeof entry.updatedAt === "string")) throw invalidResponse();
  return value as LarkTargets;
}
function documentMessage(value:unknown):LarkDocumentMessage {
  if (!value || typeof value !== "object" || !("kind" in value) || !["source","preview","result"].includes(String(value.kind)) || !("message" in value) || typeof value.message !== "string") throw invalidResponse();
  return value as LarkDocumentMessage;
}
export const larkApi = {
  documentMessages: async (threadId:string):Promise<LarkDocumentMessage[]> => {
    const value=await request("GET",`documents/${encodeURIComponent(threadId)}`);
    if (!Array.isArray(value)) throw invalidResponse(); return value.map(documentMessage);
  },
  respondDocument: async (threadId:string,requestId:string,action:"confirm"|"readback") => documentMessage(await request("POST",`documents/${encodeURIComponent(threadId)}/${encodeURIComponent(requestId)}/${action}`,{})),
  status: async (): Promise<LarkStatus> => {
    const value = await request("GET", "status");
    if (typeof value !== "object" || value === null || !("toolAvailable" in value) || typeof value.toolAvailable !== "boolean" ||
      !("version" in value) || (value.version !== null && typeof value.version !== "string") ||
      !("userAuthState" in value) || !["ready", "needsRefresh", "needsAuthorization", "unknown"].includes(String(value.userAuthState)) ||
      !("scopes" in value) || !Array.isArray(value.scopes) || !value.scopes.every((scope: unknown) => typeof scope === "string") ||
      ("error" in value && value.error !== undefined && typeof value.error !== "string")) throw invalidResponse();
    return value as LarkStatus;
  },
  targets: async () => targetsResult(await request("GET", "targets")),
  saveTarget: async (target: Pick<LarkTarget, "name" | "url"> & { id?: string }) => targetsResult(await request("PUT", "targets", {
    ...(target.id === undefined ? {} : { id: target.id }), name: target.name, url: target.url
  }))
};
