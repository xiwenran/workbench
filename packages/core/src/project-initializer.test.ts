import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ProjectInitializer } from "./project-initializer.js";

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "project-init-"));
  const project = { id: "test", name: "通用项目", path: path.join(root, "project"), primaryLanguage: "zh-CN" };
  await fs.mkdir(project.path);
  const options = { getProject: async () => ({ ...project }), appDataDir: path.join(root, "app") };
  return { root, project, options, initializer: new ProjectInitializer(options) };
}
test("预览不写项目；本人确认新建双规范，重开核对与项目索引一致", async () => {
  const { project, options, initializer } = await fixture();
  const preview = await initializer.preview(project.id);
  assert.deepEqual(await fs.readdir(project.path), []);
  assert.equal(preview.registered, true);
  assert.equal(preview.files.length, 2);
  const result = await initializer.confirm(project.id, preview.id, true);
  assert.equal(result.status, "completed");
  assert.equal(result.created.length, 2);
  for (const file of preview.files) assert.equal(await fs.readFile(path.join(project.path, file.name), "utf8"), file.content);
  const reopened = await new ProjectInitializer(options).latest(project.id);
  assert.equal(reopened?.verified, true);
  await assert.rejects(initializer.confirm(project.id, preview.id, true));
  await fs.writeFile(path.join(project.path, "CLAUDE.md"), "changed");
  assert.equal((await initializer.latest(project.id))?.verified, false);
});
test("已有文件原样保留，预览后同名出现即停止；没有冒认本次新建", async () => {
  const { project, initializer } = await fixture();
  await fs.writeFile(path.join(project.path, "CLAUDE.md"), "原件");
  const preview = await initializer.preview(project.id);
  assert.equal(preview.files[0]?.action, "preserve");
  await fs.writeFile(path.join(project.path, "AGENTS.md"), "另一个会话");
  const conflict = await initializer.confirm(project.id, preview.id, true);
  assert.equal(conflict.status, "conflict");
  assert.deepEqual(conflict.created, []);
  assert.equal(await fs.readFile(path.join(project.path, "CLAUDE.md"), "utf8"), "原件");
  const next = await initializer.preview(project.id);
  const preserved = await initializer.confirm(project.id, next.id, true);
  assert.deepEqual(preserved.created, []);
  assert.deepEqual(preserved.preserved, ["CLAUDE.md", "AGENTS.md"]);
  await fs.rename(path.join(project.path, "AGENTS.md"), path.join(project.path, "saved-agents.md"));
  assert.equal((await initializer.latest(project.id))?.verified, false);
});
test("项目根被替换后确认停止，不能写入新根", async () => {
  const { project, initializer } = await fixture();
  const preview = await initializer.preview(project.id);
  await fs.rename(project.path, `${project.path}-old`);
  await fs.mkdir(project.path);
  assert.equal((await initializer.confirm(project.id, preview.id, true)).status, "conflict");
  assert.deepEqual(await fs.readdir(project.path), []);
});
test("写第一份后竞争创建第二份保留 partial，重开仍可读真实回执", async () => {
  const { project, options } = await fixture();
  let calls = 0;
  const racing = { ...options, getProject: async () => {
    calls++;
    if (calls === 5) await fs.writeFile(path.join(project.path, "AGENTS.md"), "竞争原件", { flag: "wx" });
    return { ...project };
  } };
  const initializer = new ProjectInitializer(racing);
  const preview = await initializer.preview(project.id);
  const result = await initializer.confirm(project.id, preview.id, true);
  assert.equal(result.status, "partial");
  assert.deepEqual(result.created.map(f => f.name), ["CLAUDE.md"]);
  assert.equal(await fs.readFile(path.join(project.path, "AGENTS.md"), "utf8"), "竞争原件");
  const reopened = await new ProjectInitializer(options).latest(project.id);
  assert.equal(reopened?.status, "partial");
  assert.equal(reopened?.verified, false);
});
