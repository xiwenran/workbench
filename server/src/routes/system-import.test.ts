import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { createSystemRouter } from "./system.js";
import type { WorkbenchService } from "../../../packages/core/src/workbench-service.js";
test("技能来源导入先核对会话与Origin，未知字段和未配置授权都不能触发读取", async () => {
  let calls = 0;
  const fake = { importVendoredBaoyuSkills: async () => { ++calls; return { importedFiles: [], importedSkills: [], vendorRoot: "/fixture" }; }, importVendoredBaoyuImageGen: async () => { ++calls; return { importedFiles: [], vendorRoot: "/fixture" }; } } as unknown as WorkbenchService;
  const app = new Hono(); app.route("/api", createSystemRouter(fake, { port: 1234, sessionToken: "fixture-session" }));
  const headers = { "x-tuyan-session": "fixture-session", "content-type": "application/json" };
  for (const endpoint of ["import-baoyu-skills", "import-baoyu-image-gen"]) {
    const url = `http://localhost/api/system/vendor/${endpoint}`;
    assert.equal((await app.request(url, { method: "POST", body: JSON.stringify({ sourceRoot: "/fixture/source" }) })).status, 401);
    assert.equal((await app.request(url, { method: "POST", headers: { ...headers, origin: "https://other.example" }, body: JSON.stringify({ sourceRoot: "/fixture/source" }) })).status, 403);
    assert.equal((await app.request(url, { method: "POST", headers, body: JSON.stringify({ sourceRoot: "/fixture/source", workspaceRoot: "/outside" }) })).status, 400);
  }
  assert.equal(calls, 0);
  const success = await app.request("http://localhost/api/system/vendor/import-baoyu-skills", { method: "POST", headers, body: JSON.stringify({ sourceRoot: "/fixture/source" }) });
  assert.equal(success.status, 200); assert.equal(calls, 1);
  const old = new Hono(); old.route("/api", createSystemRouter(fake));
  assert.equal((await old.request("http://localhost/api/system/vendor/import-baoyu-image-gen", { method: "POST", headers, body: "{}" })).status, 503);
  assert.equal(calls, 1);
});
