import type { MiddlewareHandler } from "hono";
import { timingSafeEqual } from "node:crypto";

export interface LocalSessionOptions { port: number; sessionToken?: string }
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
    // The port comes from the server's bound address, never request or proxy headers.
    const port = options.port;
    const host = c.req.header("host")?.toLowerCase();
    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`,
      ...(port === 80 ? ["127.0.0.1", "localhost"] : [])]);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !host || !allowedHosts.has(host)) return c.json({ error: "请求主机无效" }, 403);
    if (c.req.header("sec-fetch-site") === "cross-site") return c.json({ error: "跨来源请求已拒绝" }, 403);
    const origin = c.req.header("origin");
    if (origin) {
      let same = false;
      try { same = new URL(origin).origin === new URL(c.req.url).origin; } catch { /* malformed origin */ }
      if (!same) return c.json({ error: "跨来源请求已拒绝" }, 403);
    }
    await next();
  };
}
