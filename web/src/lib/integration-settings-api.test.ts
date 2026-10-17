import assert from "node:assert/strict";
import test from "node:test";
import { workbenchApi } from "./workbench-api.js";

test("integration APIs use central same-origin routes and keep secret writes separate", async () => {
  const original = globalThis.fetch;
  const calls: { url: string; method: string; body?: string }[] = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body as string | undefined });
    return new Response("{}", { status: 200 });
  };
  try {
    await workbenchApi.getRongjingSettings();
    await workbenchApi.updateRongjingSettings({ cache: { retentionDays: 30 } });
    await workbenchApi.getZhifaSettings();
    await workbenchApi.updateZhifaSettings({ aiWriting: { enabled: false } });
    await workbenchApi.setIntegrationSecret("zhifa", "feishuAppSecret", "synthetic-only");
    assert.deepEqual(calls.map(({ url, method }) => [url, method]), [
      ["/api/settings/integrations/rongjing", "GET"], ["/api/settings/integrations/rongjing", "PATCH"],
      ["/api/settings/integrations/zhifa", "GET"], ["/api/settings/integrations/zhifa", "PATCH"],
      ["/api/settings/integrations/zhifa/secret", "POST"]
    ]);
    assert.deepEqual(JSON.parse(calls[4]!.body!), { name: "feishuAppSecret", value: "synthetic-only" });
    assert.ok(calls.slice(0, 4).every(call => !call.body?.includes("synthetic-only")));
  } finally { globalThis.fetch = original; }
});
