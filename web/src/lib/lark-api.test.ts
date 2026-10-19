import assert from "node:assert/strict";
import test from "node:test";
import { larkApi, LarkApiError } from "./lark-api.js";

test("飞书接口只请求本地状态和入口，保存使用显式元数据", async () => {
  const original = globalThis.fetch;
  const calls: Array<[string, RequestInit | undefined]> = [];
  globalThis.fetch = async (input, init) => {
    calls.push([String(input), init]);
    return Response.json(String(input).endsWith("status") ? { toolAvailable: true, version: "1.0", userAuthState: "ready", scopes: [] } : { targets: [] });
  };
  try {
    assert.equal((await larkApi.status()).userAuthState, "ready");
    await larkApi.targets();
    await larkApi.saveTarget({ name: "示例入口", url: "https://sample.feishu.cn/docx/sample", id: "entry-1" });
    assert.deepEqual(calls.map(([url, init]) => [url, init?.method, init?.body]), [
      ["/api/lark/status", "GET", undefined], ["/api/lark/targets", "GET", undefined],
      ["/api/lark/targets", "PUT", JSON.stringify({ id: "entry-1", name: "示例入口", url: "https://sample.feishu.cn/docx/sample" })]
    ]);
    assert.ok(calls.every(([, init]) => init?.cache === "no-store" && init.credentials === "same-origin"));
  } finally { globalThis.fetch = original; }
});

test("本地 401 不冒充飞书未登录，未知错误和无效 JSON 明确报错", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => Response.json({}, { status: 401 });
    await assert.rejects(larkApi.status(), /本地工作台连接已失效/);
    globalThis.fetch = async () => Response.json({ code: "AUTH_REQUIRED" }, { status: 401 });
    await assert.rejects(larkApi.status(), /飞书需重新授权/);
    globalThis.fetch = async () => Response.json({ code: "UNKNOWN", error: { secret: "not for display" } }, { status: 500 });
    await assert.rejects(larkApi.targets(), (cause: unknown) => cause instanceof LarkApiError && cause.message === "飞书连接操作失败，请刷新重试。" && cause.code === "UNKNOWN");
    for (const value of ["invalid", "{}", '{"targets":[{}]}']) {
      globalThis.fetch = async () => new Response(value);
      await assert.rejects(larkApi.targets(), /返回的数据无法读取/);
    }
    globalThis.fetch = async () => Response.json({ toolAvailable: true, version: "1.0", userAuthState: "madeUp", scopes: [] });
    await assert.rejects(larkApi.status(), /返回的数据无法读取/);
    globalThis.fetch = async () => { throw new TypeError("offline"); };
    await assert.rejects(larkApi.status(), /无法连接本地服务/);
  } finally { globalThis.fetch = original; }
});
