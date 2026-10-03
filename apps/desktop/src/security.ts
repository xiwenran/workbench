export function isTrustedSender(
  event: { sender: unknown; senderFrame: unknown },
  webContents: { mainFrame: unknown; getURL(): string },
  origin: string | undefined,
): boolean {
  if (!origin || event.sender !== webContents || event.senderFrame !== webContents.mainFrame) return false;
  try { return new URL(webContents.getURL()).origin === origin; } catch { return false; }
}

export function externalUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 8192) throw new Error("链接无效");
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("仅支持普通网页链接");
  return url.href;
}

export function readyMessage(value: unknown): { origin: string; sessionToken: string } {
  const data = value as { type?: unknown; origin?: unknown; sessionToken?: unknown } | null;
  if (!data || data.type !== "ready" || typeof data.origin !== "string" || typeof data.sessionToken !== "string" || !data.sessionToken) throw new Error("本地服务返回了无效启动信息");
  const url = new URL(data.origin);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("本地服务地址无效");
  return { origin: url.origin, sessionToken: data.sessionToken };
}
import path from "node:path";

export function headersForServiceOrigin(headers: Record<string, string>, requestUrl: string, origin: string | undefined): Record<string, string> {
  const result = { ...headers };
  let trusted = false;
  try { trusted = !!origin && new URL(requestUrl).origin === origin; } catch { /* 无效来源不发送Cookie。 */ }
  if (!trusted) for (const key of Object.keys(result)) if (key.toLowerCase() === "cookie") delete result[key];
  return result;
}

export function absoluteFilePath(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || !path.isAbsolute(value)) throw new Error("文件路径无效");
  return value;
}
