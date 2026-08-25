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

  const listedAfterFolderRemoved = await store.listProjects({ query: "alpha" });
  assert.equal(listedAfterFolderRemoved[0]?.status, "missing");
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

test("ProjectStore.deleteProject 从索引移除并把项目文件夹移入废纸篓", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-project-store-delete-"));
  const projectsRoot = path.join(tempRoot, "projects");
  const trashDir = path.join(tempRoot, "trash");
  const store = new ProjectStore({
    appDataDir: tempRoot,
    projectsRoot,
    trashDir
  });

  const project = await store.createProject({
    name: "待删除项目",
    primaryLanguage: "zh-CN"
  });

  const deletedProject = await store.deleteProject(project.id);
  const listed = await store.listProjects();

  assert.equal(deletedProject.id, project.id);
  assert.equal(listed.length, 0);

  // 原路径不再存在
  await assert.rejects(fs.stat(project.path));

  // 文件夹已移入废纸篓，且保留原始项目目录结构（如 sources 子目录）
  const trashedPath = path.join(trashDir, path.basename(project.path));
  const trashedStat = await fs.stat(trashedPath);
  assert.equal(trashedStat.isDirectory(), true);
  const sourcesStat = await fs.stat(path.join(trashedPath, "sources"));
  assert.equal(sourcesStat.isDirectory(), true);
});

test("ProjectStore.deleteProject 废纸篓同名冲突时加时间戳后缀，不覆盖已有文件夹", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-project-store-delete-conflict-"));
  const projectsRoot = path.join(tempRoot, "projects");
  const trashDir = path.join(tempRoot, "trash");
  const store = new ProjectStore({
    appDataDir: tempRoot,
    projectsRoot,
    trashDir
  });

  const project = await store.createProject({
    name: "冲突项目",
    primaryLanguage: "zh-CN"
  });
  const baseName = path.basename(project.path);

  // 预先在废纸篓放一个同名目录，模拟已有一个同名的历史删除记录
  await fs.mkdir(trashDir, { recursive: true });
  const preexisting = path.join(trashDir, baseName);
  await fs.mkdir(preexisting, { recursive: true });
  await fs.writeFile(path.join(preexisting, "marker.txt"), "existing", "utf8");

  await store.deleteProject(project.id);

  // 原有同名目录内容未被覆盖
  const preexistingContent = await fs.readFile(path.join(preexisting, "marker.txt"), "utf8");
  assert.equal(preexistingContent, "existing");

  // 新删除的项目以带时间戳后缀的新目录名存在
  const trashEntries = await fs.readdir(trashDir);
  assert.equal(trashEntries.length, 2);
  const suffixed = trashEntries.find((entry) => entry !== baseName);
  assert.ok(suffixed);
  assert.ok(suffixed.startsWith(`${baseName} `));
});

test("ProjectStore.deleteProject 拒绝删除项目根目录范围之外的路径", async () => {
  // 场景：两个 ProjectStore 共用同一份索引（appDataDir 相同），
  // 但 projectsRoot 配置不同 —— 模拟索引里的项目路径与当前约定的项目根目录不一致（数据异常）。
  const appDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cw-project-store-delete-guard-"));
  const projectsRootA = path.join(appDataDir, "projects-a");
  const projectsRootB = path.join(appDataDir, "projects-b");
  const trashDir = path.join(appDataDir, "trash");

  const storeA = new ProjectStore({
    appDataDir,
    projectsRoot: projectsRootA,
    trashDir
  });
  const project = await storeA.createProject({
    name: "越界项目",
    primaryLanguage: "zh-CN"
  });
  await fs.writeFile(path.join(project.path, "important.txt"), "do-not-touch", "utf8");

  const storeB = new ProjectStore({
    appDataDir,
    projectsRoot: projectsRootB,
    trashDir
  });

  await assert.rejects(() => storeB.deleteProject(project.id), /不在当前的项目保存位置下/);

  // 确认项目目录未被移动或删除，索引记录也仍在
  const stillStat = await fs.stat(project.path);
  assert.equal(stillStat.isDirectory(), true);
  const markerContent = await fs.readFile(path.join(project.path, "important.txt"), "utf8");
  assert.equal(markerContent, "do-not-touch");

  const listed = await storeA.listProjects();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.id, project.id);
});
