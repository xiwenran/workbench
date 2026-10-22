import type { Hono } from "hono";

/** Hono 内存请求不自动带 HTTP Host；夹具按配置端口补齐真实传输字段。 */
export function withLocalHttp<T extends Hono>(app: T, port: number): T {
  const send = app.request.bind(app);
  app.request = (input, init, env, executionCtx) => {
    if (input instanceof Request) return send(input, init, env, executionCtx);
    const url = new URL(String(input), `http://localhost:${port}`);
    if (["localhost", "127.0.0.1"].includes(url.hostname) && !url.port) url.port = String(port);
    const headers = new Headers(init?.headers);
    if (!headers.has("host")) headers.set("Host", url.host);
    return send(url, { ...init, headers }, env, executionCtx);
  };
  return app;
}
