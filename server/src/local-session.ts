import type { MiddlewareHandler } from "hono";
import { timingSafeEqual } from "node:crypto";

export interface LocalSessionOptions { port: number; sessionToken?: string }
function originError(request: { header(name: string): string | undefined; url: string }, port: number): string | undefined {
  const host = request.header("host")?.toLowerCase();
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, ...(port === 80 ? ["127.0.0.1", "localhost"] : [])]);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !host || !allowedHosts.has(host)) return "请求主机无效";
  if (request.header("sec-fetch-site") === "cross-site") return "跨来源请求已拒绝";
  const origin = request.header("origin");
  if (origin) {
    try { if (new URL(origin).origin === new URL(request.url).origin) return; } catch { /* 无效来源仍拒绝。 */ }
    return "跨来源请求已拒绝";
  }
}

/** 浏览器首页只接受本机来源；令牌由启动入口交给当前标签页。 */
export function localBrowserEntry(options: LocalSessionOptions): MiddlewareHandler {
  return async (c, next) => {
    const error = originError(c.req, options.port);
    if (error) return c.json({ error }, 403);
    if (!options.sessionToken) return c.json({ error: "工作台会话未启用" }, 401);
    c.header("Cache-Control", "no-store");
    await next();
  };
}

export function localSessionGuard(options: LocalSessionOptions): MiddlewareHandler {
  return async (c, next) => {
    const expected = options.sessionToken;
    if (!expected) return c.json({ error: "工作台会话未启用：缺少本机会话令牌" }, 401);
    const cookieName = `tuyan_session_${options.port}`;
    const cookie = c.req.header("cookie")?.split(";").map((part) => part.trim())
      .find((part) => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    const actual = Buffer.from(c.req.header("x-tuyan-session") ?? cookie ?? "");
    const wanted = Buffer.from(expected);
    if (actual.length !== wanted.length || !timingSafeEqual(actual, wanted)) return c.json({ error: "工作台会话未授权" }, 401);
    const error = originError(c.req, options.port);
    if (error) return c.json({ error }, 403);
    await next();
  };
}
