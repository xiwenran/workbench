import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { WorkbenchService } from "../../../packages/core/src/workbench-service.js";
import { createBootstrapRouter } from "./bootstrap.js";

test("侧栏偏好按模块保存，重启与其他设置保存后仍保留", async context => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-sidebar-"));
  const options = { appDataDir: path.join(root, "app"), projectsRoot: path.join(root, "projects") };
  const service = new WorkbenchService(options);
  const reopened = new WorkbenchService(options);
  context.after(async () => {
    await Promise.all([service.dispose(), reopened.dispose()]);
  });
  const app = createBootstrapRouter(service);
  const change = (module: string, visible: unknown) => app.request("/settings/sidebar-navigation", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ module, visible })
  });

  const oldSettings = await service.loadSettings();
  assert.deepEqual(oldSettings.hiddenSidebarModules ?? [], []);
  const results = await Promise.all([change("mobile-douyin", false), change("research", false)]);
  assert.ok(results.every(response => response.ok));
  assert.deepEqual(new Set((await reopened.loadSettings()).hiddenSidebarModules), new Set(["mobile-douyin", "research"]));

  for (const fixed of ["conversation", "settings", "unknown"]) assert.equal((await change(fixed, false)).status, 400);
  assert.equal((await change("skills", "false")).status, 400);
  const saveOtherSettings = await app.request("/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...oldSettings, workspaceName: "测试工作台", hiddenSidebarModules: [] })
  });
  assert.ok(saveOtherSettings.ok);
  assert.deepEqual(new Set((await reopened.loadSettings()).hiddenSidebarModules), new Set(["mobile-douyin", "research"]));

  const reveal = await change("mobile-douyin", true);
  assert.deepEqual(await reveal.json(), { hiddenSidebarModules: ["research"] });
  assert.equal((await reopened.loadSettings()).workspaceName, "测试工作台");
  assert.deepEqual((await reopened.loadSettings()).hiddenSidebarModules, ["research"]);
});
