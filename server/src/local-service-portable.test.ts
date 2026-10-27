import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startLocalService } from "./local-service.js";

test("installed local service reads bundled rule snapshots without author home and retains full-runtime gating", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "service-portable-")));
  const resourceRoot = path.join(temp, "resources"), webRoot = path.join(temp, "web"), parent = path.join(temp, "home");
  const sources = process.env.WORKFLOW_TEST_RESOURCES ?? fileURLToPath(new URL("../../resources/echo-workflow-sources", import.meta.url));
  await fs.cp(sources, path.join(resourceRoot, "echo/workflow-sources"), { recursive: true });
  await fs.mkdir(webRoot); await fs.writeFile(path.join(webRoot, "index.html"), "<h1>fixture</h1>"); await fs.mkdir(parent);
  const service = await startLocalService({ applicationRoot: temp, webRoot, appDataDir: path.join(temp, "app"), projectsRoot: path.join(temp, "projects"), port: 0, managedCodex: { resourceRoot, codexHome: path.join(temp, "isolated-codex") } });
  const headers = { "x-tuyan-session": service.sessionToken, "content-type": "application/json" };
  try {
    const status = await fetch(`${service.origin}/api/echo/status`, { headers });
    assert.equal(status.status, 200); assert.equal((await status.json() as { sourcePath: string }).sourcePath, 'echo-workflow:portable-v1/config/AGENTS.md');
    const read = await fetch(`${service.origin}/api/echo/read-source`, { method: "POST", headers, body: "{}" });
    assert.equal(read.status, 200); const body = await read.json() as { snapshot: { sha256: string; sourcePath: string } };
    assert.equal(body.snapshot.sourcePath, 'echo-workflow:portable-v1/config/AGENTS.md');
    const pack = await fetch(`${service.origin}/api/echo/package/${body.snapshot.sha256}`, { headers });
    assert.equal(pack.status, 200); assert.ok(!(await pack.json() as { content: string }).content.includes("我是西里"));
    // 完整 Python 资源未装入此轻量 fixture，原有依赖门禁仍须生效。
    const rules = await fetch(`${service.origin}/api/knowledge/workflow-rules`, { headers });
    assert.equal(rules.status, 503);
  } finally { await service.stop(); }
});
