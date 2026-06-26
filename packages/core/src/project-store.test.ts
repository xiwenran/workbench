import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ProjectStore } from "./project-store.js";

test("ProjectStore creates workspace layout and indexes project metadata", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-project-store-"));
  const projectsRoot = path.join(tempRoot, "projects");
  const store = new ProjectStore({
    appDataDir: tempRoot,
    projectsRoot
  });

  const project = await store.createProject({
    name: "AI Weekly",
    primaryLanguage: "zh-CN"
  });

  const expectedDirs = [
    "sources",
    "content",
    "translations",
    "visual",
    "exports",
    "logs",
    "tmp"
  ];

  for (const dir of expectedDirs) {
    const stat = await fs.stat(path.join(project.path, dir));
    assert.equal(stat.isDirectory(), true);
  }

  const listed = await store.listProjects();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.name, "AI Weekly");
  assert.equal(listed[0]?.primaryLanguage, "zh-CN");
});

test("ProjectStore can search and mark a missing project path", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-project-store-search-"));
  const projectsRoot = path.join(tempRoot, "projects");
  const store = new ProjectStore({
    appDataDir: tempRoot,
    projectsRoot
  });

  const alpha = await store.createProject({
    name: "Alpha Notes",
    primaryLanguage: "zh-CN"
  });
  await store.createProject({
    name: "Beta Research",
    primaryLanguage: "en"
  });

  const filtered = await store.listProjects({ query: "alpha" });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]?.id, alpha.id);

  await fs.rm(alpha.path, { recursive: true, force: true });
  const refreshed = await store.refreshProject(alpha.id);
  assert.equal(refreshed.status, "missing");
});

test("ProjectStore.removeProject 只移除索引，保留项目目录", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-project-store-remove-"));
  const projectsRoot = path.join(tempRoot, "projects");
  const store = new ProjectStore({
    appDataDir: tempRoot,
    projectsRoot
  });

  const project = await store.createProject({
    name: "可移除项目",
    primaryLanguage: "zh-CN"
  });

  const removedProject = await store.removeProject(project.id);
  const listed = await store.listProjects();
  const projectDirStat = await fs.stat(project.path);

  assert.equal(removedProject.id, project.id);
  assert.equal(removedProject.path, project.path);
  assert.equal(listed.length, 0);
  assert.equal(projectDirStat.isDirectory(), true);
});
