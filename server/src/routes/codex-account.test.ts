import { withLocalHttp } from "../test-http.js";
import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import type { CodexAccountService } from "../../../packages/core/src/codex-account-service.js";
import { createCodexAccountRouter, unavailableAccountStatus } from "./codex-account.js";

function fixture(loginFailure = false) {
  const status = { ...unavailableAccountStatus(), state: "signed-out" as const, error: undefined };
  const listeners = new Set<(value: typeof status) => void>();
  const fake = {
    readStatus: () => status, refresh: async () => status,
    startLogin: async () => {
      if (loginFailure) throw new Error("upstream token=secret https://auth.example/private-url");
      return { loginId: "isolated-login", authUrl: "https://auth.example/private-url" };
    },
    cancelLogin: async (id: string) => { if (id !== "isolated-login") throw new Error("old login"); },
    logout: async () => status, listModels: async () => [], readRateLimits: async () => [],
    setPreference: async (p: { model: string; effort: string }) => p,
    subscribe: (fn: (value: typeof status) => void) => { listeners.add(fn); return () => listeners.delete(fn); }
  };
  const app = new Hono();
  // 同 local-service 顶层的脱敏错误处理；子router合并不继承onError。
  app.onError((_error, c) => c.json({ error: "账户操作失败，请重试" }, 502));
  app.route("/api", createCodexAccountRouter(fake as unknown as CodexAccountService, { port: 1234, sessionToken: "test-session" }));
  withLocalHttp(app, 1234);
  return { app, listeners };
}
const headers = { "x-tuyan-session": "test-session" };

test("账户路由拒绝缺令牌、错令牌、错来源与cross-site，正确session可用", async () => {
  const { app } = fixture();
  for (const input of [undefined, { "x-tuyan-session": "wrong" }]) {
    assert.equal((await app.request("http://localhost/api/codex/account/status", { headers: input })).status, 401);
  }
  for (const input of [{ ...headers, origin: "https://foreign.example" }, { ...headers, "sec-fetch-site": "cross-site" }]) {
    assert.equal((await app.request("http://localhost/api/codex/account/login", { method: "POST", headers: input })).status, 403);
  }
  assert.equal((await app.request("http://localhost/api/codex/account/status", { headers: { cookie: "tuyan_session_1234=test-session", origin: "http://localhost:1234" } })).status, 200);
});

test("上游登录异常不进入响应或控制台日志", async () => {
  const { app } = fixture(true);
  const logs: unknown[] = [];
  const original = console.error;
  console.error = (...args) => { logs.push(args); };
  try {
    const response = await app.request("http://localhost/api/codex/account/login", { method: "POST", headers });
    assert.equal(response.status, 502);
    assert.doesNotMatch(await response.text(), /secret|private-url|token=/);
    assert.equal(logs.length, 0);
  } finally { console.error = original; }
});

test("授权链接仅登录响应出现，status及独立SSE不回放；断流释放listener", async () => {
  const { app, listeners } = fixture();
  const login = await app.request("http://localhost/api/codex/account/login", { method: "POST", headers });
  assert.equal((await login.json()).authUrl, "https://auth.example/private-url");
  const status = await app.request("http://localhost/api/codex/account/status", { headers });
  assert.doesNotMatch(await status.text(), /authUrl|private-url|token/);
  const events = await app.request("http://localhost/api/codex/account/events", { headers });
  const reader = events.body!.getReader();
  const chunk = await reader.read();
  assert.match(new TextDecoder().decode(chunk.value), /event: status/);
  assert.doesNotMatch(new TextDecoder().decode(chunk.value), /authUrl|private-url|token/);
  await reader.cancel();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(listeners.size, 0);
});

test("旧login取消请求返回冲突，缺资源status明确且登录503", async () => {
  const { app } = fixture();
  assert.equal((await app.request("http://localhost/api/codex/account/cancel", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ loginId: "old-login" }) })).status, 409);
  const unavailable = createCodexAccountRouter(undefined, { port: 1234, sessionToken: "test-session" });
  withLocalHttp(unavailable, 1234);
  assert.equal((await (await unavailable.request("http://localhost/codex/account/status", { headers })).json()).state, "unavailable");
  assert.equal((await unavailable.request("http://localhost/codex/account/login", { method: "POST", headers })).status, 503);
});
