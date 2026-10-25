import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { WorkbenchService } from "../../../packages/core/src/workbench-service.js";
import { createProjectsRouter } from "./projects.js";

async function createFixture() {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-project-read-route-"));
  const service = new WorkbenchService({
    appDataDir: path.join(tempRoot, "app-data"),
    projectsRoot: path.join(tempRoot, "projects")
  });
  const project = await service.createProject({ name: "发布读取测试", primaryLanguage: "zh-CN" });
  const toolDir = path.join(project.path, "text-tools", "format");
  await fs.mkdir(toolDir, { recursive: true });
  return { tempRoot, service, project, toolDir, app: createProjectsRouter(service) };
}

test("发布文字产物读取必须包含项目 ID，且只读取项目 text-tools 内文件", async () => {
  const { app, project, toolDir } = await createFixture();
  const artifactPath = path.join(toolDir, "article.md");
  await fs.writeFile(artifactPath, "项目内正文", "utf8");

  const okResponse = await app.request(
    `/projects/${project.id}/text-tool-artifacts/read?path=${encodeURIComponent(artifactPath)}`
  );
  assert.equal(okResponse.status, 200);
  assert.equal(await okResponse.text(), "项目内正文");

  const noProjectResponse = await app.request(
    `/projects/text-tool-artifacts/read?path=${encodeURIComponent(artifactPath)}`
  );
  assert.equal(noProjectResponse.status, 404);
});

test("发布文字产物读取拒绝 text-tools 内指向项目外的符号链接", async () => {
  const { app, project, tempRoot, toolDir } = await createFixture();
  const outsidePath = path.join(tempRoot, "outside.md");
  const symlinkPath = path.join(toolDir, "escape.md");
  await fs.writeFile(outsidePath, "项目外内容", "utf8");
  await fs.symlink(outsidePath, symlinkPath);

  const response = await app.request(
    `/projects/${project.id}/text-tool-artifacts/read?path=${encodeURIComponent(symlinkPath)}`
  );
  assert.notEqual(response.status, 200);
});


test("项目初始化路由预览只读，确认写入双规范并可读取回执", async () => {
  const { ProjectInitializer } = await import("../../../packages/core/src/project-initializer.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cw-init-route-"));
  const project = { id: "init-route", name: "通用项目", path: path.join(root, "project"), primaryLanguage: "zh-CN" };
  await fs.mkdir(project.path);
  const initializer = new ProjectInitializer({ getProject: async () => project, appDataDir: path.join(root, "app") });
  const app = createProjectsRouter({} as WorkbenchService, initializer);
  const previewResponse = await app.request(`/projects/${project.id}/initialization/preview`, { method: "POST" });
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  assert.deepEqual(await fs.readdir(project.path), []);
  const rejected = await app.request(`/projects/${project.id}/initialization/confirm`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ previewId: preview.id }) });
  assert.equal(rejected.status, 409);
  const confirmed = await app.request(`/projects/${project.id}/initialization/confirm`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ previewId: preview.id, confirm: true }) });
  assert.equal(confirmed.status, 200);
  assert.equal((await confirmed.json()).created.length, 2);
  const receipt = await app.request(`/projects/${project.id}/initialization/receipt`);
  assert.equal((await receipt.json()).verified, true);
});
