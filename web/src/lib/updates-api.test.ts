import assert from "node:assert/strict";
import test from "node:test";
import {
  checkForUpdates,
  describeUpdateLevel,
  fetchUpdateStatus,
  formatBytes,
  pullOverlayUpdate,
  saveUpdateConfig
} from "./updates-api.js";

test("updates-api helpers format sizes and describe all levels", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2.0 KB");
  assert.equal(formatBytes(3 * 1024 * 1024), "3.0 MB");

  assert.deepEqual(describeUpdateLevel("up_to_date"), { label: "已是最新", tone: "ok" });
  assert.deepEqual(describeUpdateLevel("l1_overlay"), { label: "轻量界面更新 · 重启生效", tone: "ok" });
  assert.deepEqual(describeUpdateLevel("l2_host"), { label: "含底层程序改动 · 需换宿主包", tone: "warn" });
  assert.deepEqual(describeUpdateLevel("l3_full"), { label: "含运行环境升级 · 需完整安装包", tone: "warn" });
});

test("updates-api sends expected HTTP contracts and surfaces server error messages", async () => {
  const original = globalThis.fetch;
  const calls: Array<[string, RequestInit | undefined]> = [];
  globalThis.fetch = async (input, init) => {
    calls.push([String(input), init]);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    await fetchUpdateStatus();
    await saveUpdateConfig({ channel: "main" });
    await checkForUpdates("release");
    await pullOverlayUpdate("release");

    assert.deepEqual(
      calls.map(([url, init]) => [url, init?.method ?? "GET", init?.body]),
      [
        ["/api/updates/status", "GET", undefined],
        ["/api/updates/config", "PUT", '{"channel":"main"}'],
        ["/api/updates/check", "POST", '{"channel":"release"}'],
        ["/api/updates/pull", "POST", '{"channel":"release"}']
      ]
    );
    assert.ok(calls.every(([, init]) => init?.cache === "no-store" && init?.credentials === "same-origin"));

    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: { code: "NO_RELEASE_FOUND", message: "稳定通道暂无版本" } }), { status: 404 });
    await assert.rejects(checkForUpdates("release"), /稳定通道暂无版本/);
  } finally {
    globalThis.fetch = original;
  }
});
