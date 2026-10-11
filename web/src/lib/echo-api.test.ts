import assert from "node:assert/strict";
import test from "node:test";
import { echoApi } from "./echo-api.js";

test("Echo API 显式请求契约与服务端错误", async () => {
  const original = globalThis.fetch;
  const calls: Array<[string, RequestInit | undefined]> = [];
  globalThis.fetch = async (input, init) => { calls.push([String(input), init]); return new Response(JSON.stringify({ enabled: false }), { status: 200 }); };
  try {
    await echoApi.status(); await echoApi.readSource(); await echoApi.checkSource(); await echoApi.setEnabled(true); await echoApi.package("a".repeat(64)); await echoApi.importHooks(); await echoApi.checkMatrix();
    assert.deepEqual(calls.map(([url, init]) => [url, init?.method, init?.body]), [
      ["/api/echo/status", "GET", undefined], ["/api/echo/read-source", "POST", "{}"], ["/api/echo/check-source", "POST", "{}"],
      ["/api/echo/enabled", "PUT", '{"enabled":true}'], [`/api/echo/package/${"a".repeat(64)}`, "GET", undefined], ["/api/echo/hooks/import-workflows", "POST", "{}"], ["/api/echo/check-matrix", "POST", "{}"]
    ]);
    assert.ok(calls.every(([, init]) => init?.cache === "no-store" && init.credentials === "same-origin"));
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "版本包校验失败" }), { status: 409 });
    await assert.rejects(echoApi.readSource(), /版本包校验失败/);
  } finally { globalThis.fetch = original; }
});
