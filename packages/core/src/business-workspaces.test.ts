import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { BusinessWorkspaceStore } from "./business-workspaces.js";
import { WorkbenchService } from "./workbench-service.js";
import type { ProjectRecord } from "./types.js";

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "business-workspaces-"));
  const options = { appDataDir: path.join(root, "app"), projectsRoot: path.join(root, "projects"), listProjects: async () => [] as ProjectRecord[] };
  return { root, options, store: new BusinessWorkspaceStore(options) };
}
async function project(root: string, name: string, state?: unknown): Promise<ProjectRecord> {
  const now = new Date().toISOString();
  const record: ProjectRecord = { id: randomUUID(), path: path.join(root, name), name, primaryLanguage: "zh-CN", status: "active", createdAt: now, updatedAt: now, lastOpenedAt: now };
  await fs.mkdir(record.path, { recursive: true });
  await fs.writeFile(path.join(record.path, "project.json"), JSON.stringify(record));
  if (state !== undefined) {
    await fs.mkdir(path.join(record.path, "operations-feedback"));
    await fs.writeFile(path.join(record.path, "operations-feedback/state.json"), typeof state === "string" ? state : JSON.stringify(state));
  }
  return record;
}
const nonempty = { version: 1, accounts: [{ id: "account", platform: "xhs" }], publications: [], snapshots: [], imports: [] };

test("会话工具按真实目录识别独立业务项目和普通项目", async () => {
  const { options } = await fixture();
  const service = new WorkbenchService(options);
  try {
    const workspaces = await service.getBusinessWorkspaces();
    assert.equal((await service.listProjects()).length, 0);
    for (const project of Object.values(workspaces)) assert.equal((await service.findConversationProject(project.path))?.id, project.id);
    const normal = await service.createProject({ name: "普通项目", primaryLanguage: "zh-CN" });
    assert.equal((await service.findConversationProject(normal.path))?.id, normal.id);
    assert.equal(await service.findConversationProject(options.appDataDir), undefined);
  } finally { await service.dispose(); }
});

test("无反馈时创建固定业务目录；重复与并发初始化返回相同身份", async () => {
  const { options } = await fixture();
  const results = await Promise.all(Array.from({ length: 6 }, () => new BusinessWorkspaceStore(options).getBusinessWorkspaces()));
  assert.equal(Object.keys(results[0]!).length, 9);
  for (const result of results) assert.deepEqual(result, results[0]);
  const persisted = await new BusinessWorkspaceStore({ ...options, projectsRoot: path.join(options.projectsRoot, "other") }).getBusinessWorkspaces();
  assert.deepEqual(persisted, results[0]);
  for (const record of Object.values(persisted)) {
    assert.match(record.id, /^[0-9a-f-]{36}$/);
    assert.ok(record.path.includes("业务资料"));
    assert.equal((await fs.stat(path.join(record.path, "sources"))).isDirectory(), true);
  }
});

test("唯一非空反馈原位绑定，新增项目和项目顺序变化不改变保存的身份", async () => {
  const { root, options } = await fixture();
  const source = await project(root, "source", nonempty);
  const empty = await project(root, "empty", { version: 1, accounts: [], publications: [], snapshots: [], imports: [] });
  const first = await new BusinessWorkspaceStore({ ...options, listProjects: async () => [empty, source] }).getBusinessWorkspaces();
  assert.deepEqual(first.feedback, source);
  const added = await project(root, "new-source", nonempty);
  const second = await new BusinessWorkspaceStore({ ...options, listProjects: async () => [added, source, empty] }).getBusinessWorkspaces();
  assert.deepEqual(second, first);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(source.path, "operations-feedback/state.json"), "utf8")), nonempty);
});

test("多份非空反馈拒绝自动选择", async () => {
  const { root, options } = await fixture();
  const projects = await Promise.all([project(root, "a", nonempty), project(root, "b", nonempty)]);
  await assert.rejects(new BusinessWorkspaceStore({ ...options, listProjects: async () => projects }).getBusinessWorkspaces(), /多个项目存在运营反馈/);
});

test("损坏反馈文件与损坏映射明确报错", async () => {
  const { root, options } = await fixture();
  const source = await project(root, "broken", "{invalid");
  await assert.rejects(new BusinessWorkspaceStore({ ...options, listProjects: async () => [source] }).getBusinessWorkspaces(), SyntaxError);
  const other = await fixture();
  await fs.mkdir(other.options.appDataDir);
  await fs.writeFile(path.join(other.options.appDataDir, "business-workspaces.json"), "{}");
  await assert.rejects(other.store.getBusinessWorkspaces(), /映射格式无效/);
});

test("已绑定目录缺失、替换或符号链接时拒绝恢复为空业务目录", async () => {
  const { store } = await fixture();
  const initial = await store.getBusinessWorkspaces();
  const original = initial.feedback.path;
  await fs.rename(original, `${original}-moved`);
  await assert.rejects(store.getBusinessWorkspaces(), /ENOENT/);
  await assert.rejects(store.findBoundProject(initial.feedback.id), /ENOENT/);
  await fs.mkdir(original);
  await fs.copyFile(path.join(`${original}-moved`, "project.json"), path.join(original, "project.json"));
  await assert.rejects(store.getBusinessWorkspaces(), /身份已变化/);
  await assert.rejects(store.findBoundProject(initial.feedback.id), /身份已变化/);
  await fs.rename(original, `${original}-replacement`);
  await fs.symlink(`${original}-moved`, original, "dir");
  await assert.rejects(store.getBusinessWorkspaces(), /路径身份无效/);
});

test("仅 device 漂移且路径 inode 与 project.json 仍匹配时自动刷新并继续加载", async () => {
  const { options, store } = await fixture();
  const initial = await store.getBusinessWorkspaces();
  const file = path.join(options.appDataDir, "business-workspaces.json");
  const saved = JSON.parse(await fs.readFile(file, "utf8")) as {
    version: 1; projectsRoot: string;
    bindings: Record<string, { project: ProjectRecord; origin: string; realPath: string; device: number; inode: number }>;
  };
  const staleDevice = saved.bindings.research!.device + 1;
  for (const binding of Object.values(saved.bindings)) binding.device = staleDevice;
  await fs.writeFile(file, JSON.stringify(saved, null, 2));
  const refreshed = await store.getBusinessWorkspaces();
  assert.deepEqual(refreshed, initial);
  const persisted = JSON.parse(await fs.readFile(file, "utf8")) as typeof saved;
  for (const key of Object.keys(initial) as Array<keyof typeof initial>) {
    const live = await fs.lstat(initial[key].path);
    assert.equal(persisted.bindings[key]!.device, live.dev);
    assert.equal(persisted.bindings[key]!.inode, live.ino);
    assert.equal(persisted.bindings[key]!.realPath, await fs.realpath(initial[key].path));
    assert.notEqual(persisted.bindings[key]!.device, staleDevice);
  }
  assert.deepEqual(await store.findBoundProject(initial.publishing.id), initial.publishing);
});

test("不存在的已登记项目和缺少反馈文件可以跳过，格式损坏不可跳过", async () => {
  const { root, options } = await fixture();
  const absent = await project(root, "absent");
  await fs.rename(absent.path, `${absent.path}-moved`);
  const plain = await project(root, "plain");
  const result = await new BusinessWorkspaceStore({ ...options, listProjects: async () => [absent, plain] }).getBusinessWorkspaces();
  assert.notEqual(result.feedback.id, absent.id);
  const invalid = await fixture();
  const broken = await project(invalid.root, "invalid-state", { ...nonempty, accounts: {} });
  await assert.rejects(new BusinessWorkspaceStore({ ...invalid.options, listProjects: async () => [broken] }).getBusinessWorkspaces(), /记录格式无效/);
});

test("WorkbenchService 提供业务 ID，普通项目清单和会话根目录独立", async () => {
  const { root, options } = await fixture();
  const service = new WorkbenchService(options);
  try {
    const ordinary = await service.createProject({ name: "AI 会话", primaryLanguage: "zh-CN" });
    assert.equal((await service.getProject(ordinary.id)).id, ordinary.id);
    await assert.rejects(fs.stat(path.join(options.appDataDir, "business-workspaces.json")), /ENOENT/);
    const business = await service.getBusinessWorkspaces();
    assert.deepEqual(await service.getProject(business.research.id), business.research);
    assert.deepEqual((await service.listProjects()).map(p => p.id), [ordinary.id]);
    const settings = await service.loadSettings();
    await service.saveSettings({ ...settings, projectRoot: path.join(root, "other-sessions") });
    assert.deepEqual(await service.getBusinessWorkspaces(), business);
    assert.deepEqual((await service.getBootstrapState()).businessWorkspaces, business);
    await fs.rename(business.video.path, `${business.video.path}-moved`);
    const brokenBootstrap = await service.getBootstrapState();
    assert.equal(brokenBootstrap.businessWorkspaces, undefined);
    assert.match(brokenBootstrap.businessWorkspaceError!, /ENOENT/);
    assert.equal((await service.getProject(ordinary.id)).id, ordinary.id);
    await assert.rejects(service.getBusinessWorkspaces(), /ENOENT/);
    await fs.writeFile(path.join(options.appDataDir, "business-workspaces.json"), "{broken");
    assert.equal((await service.getProject(ordinary.id)).id, ordinary.id);
    await assert.rejects(service.getProject(business.research.id), SyntaxError);
  } finally { await service.dispose(); }
});

test("反馈绑定优先于 SQLite，同一 ID 被登记到另一目录时明确拒绝", async () => {
  const { root, options } = await fixture();
  const service = new WorkbenchService(options);
  try {
    const source = await service.createProject({ name: "旧反馈", primaryLanguage: "zh-CN" });
    await fs.mkdir(path.join(source.path, "operations-feedback"));
    await fs.writeFile(path.join(source.path, "operations-feedback/state.json"), JSON.stringify(nonempty));
    const business = await service.getBusinessWorkspaces();
    assert.equal(business.feedback.id, source.id);
    assert.equal((await service.getProject(source.id)).path, source.path);
    const replacement = await project(root, "replacement");
    const db = new DatabaseSync(path.join(options.appDataDir, "state/content-workbench.sqlite"));
    try { db.prepare("UPDATE projects SET path = ? WHERE id = ?").run(replacement.path, source.id); }
    finally { db.close(); }
    await assert.rejects(service.getProject(source.id), /业务绑定与已登记项目目录冲突/);
    // 保存的绑定仍保持原位，不跟着 SQLite 的目录变化漂移。
    assert.equal((await service.getBusinessWorkspaces()).feedback.path, source.path);
  } finally { await service.dispose(); }
});
