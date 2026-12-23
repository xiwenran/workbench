import { workbenchApi } from "./workbench-api.js";

/**
 * 校验外部链接仅允许 http:// 或 https:// 协议，阻断 javascript:、data:、file: 等危险协议。
 */
export function safeExternalHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

export async function openSafeExternalUrl(raw: unknown): Promise<boolean> {
  const safe = safeExternalHttpUrl(raw);
  if (!safe) return false;
  try {
    await workbenchApi.openExternal(safe);
    return true;
  } catch {
    if (typeof window !== "undefined" && typeof window.open === "function") {
      window.open(safe, "_blank", "noopener,noreferrer");
      return true;
    }
    return false;
  }
}
