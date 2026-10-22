import { withLocalHttp } from "../test-http.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { KnowledgeLibrary } from "../../../packages/core/src/knowledge-library.js";
import { KnowledgeProfileService } from "../../../packages/core/src/knowledge-profile-service.js";
import { KnowledgePublicationService } from "../../../packages/core/src/knowledge-publication-service.js";
import { createKnowledgeMaintenanceRouter } from "./knowledge-maintenance.js";

test("维护API session/origin先拦截且零目标读，拒绝路径/正文注入，真实profile预览与确认", async () => {
  const base = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "knowledge-maintenance-20261013-route-")), root = path.join(base, "vault"), appData = path.join(base, "app");
  await fs.mkdir(path.join(root, "关于我"), { recursive: true }); await fs.writeFile(path.join(root, "关于我/项目总览.md"), "# 项目\n| 自定义列 | 其它列 |\n| --- | --- |\n| 旧 | 旁行 |\n"); await fs.writeFile(path.join(root, "关于我/任务看板.md"), "## 进行中\n- [ ] 任务\n## 完成\n");
  const library = new KnowledgeLibrary(appData); await library.register({ root, allowedDirectories: ["关于我"], enabled: true, readonly: true });
  const profile = new KnowledgeProfileService(library, appData, async () => "fixture"), publication = new KnowledgePublicationService(library, appData); let reads = 0; const snapshot = library.snapshotAppendTarget.bind(library); library.snapshotAppendTarget = async (...args) => { reads++; return snapshot(...args); };
  const app = new Hono().route("/api", createKnowledgeMaintenanceRouter(publication, profile, { port: 8787, sessionToken: "fixture-session" }));
  withLocalHttp(app, 8787);
  const request = (operation: string, input: unknown, headers: Record<string, string> = {}, query = "") => app.request(`http://localhost:8787/api/knowledge/maintenance/profile/${operation}${query}`, { method: "POST", headers: { "content-type": "application/json", "x-tuyan-session": "fixture-session", ...headers }, body: JSON.stringify(input) });
  assert.equal((await request("inspect", {}, { "x-tuyan-session": "" })).status, 401); assert.equal((await request("inspect", {}, { origin: "https://other.test" })).status, 403); assert.equal((await request("inspect", {}, { "sec-fetch-site": "cross-site" })).status, 403); assert.equal(reads, 0);
  assert.equal((await request("inspect", { root: "/other" })).status, 400); assert.equal((await request("inspect", {}, {}, "?path=other")).status, 400); assert.equal(reads, 0);
  const response = await request("inspect", {}); assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store"); const i = await response.json();
  const input = { inspectId: i.inspectId, operation: "table_update", tableId: i.tables[0].id, rowId: i.tables[0].rows[0].id, cellValues: ["新", "旁行"] };
  assert.equal((await request("preview", { ...input, content: "任意正文" })).status, 400); const preview = await (await request("preview", input)).json(); assert.equal(preview.changes.length, 1);
  assert.equal((await request("confirm", { previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: false })).status, 400); assert.ok((await fs.readFile(path.join(root, "关于我/项目总览.md"), "utf8")).includes("| 旧 |"));
  const result = await (await request("confirm", { previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true })).json(); assert.equal(result.status, "saved"); assert.equal((await request("confirm", { previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true })).status, 409);
});
