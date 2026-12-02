import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { KnowledgeLibrary } from "./knowledge-library.js";
import { KnowledgeProfileService, PROFILE_PATHS } from "./knowledge-profile-service.js";
import { KnowledgeMaintenanceError } from "./knowledge-maintenance-io.js";
import { reserveKnowledgeTargets } from "./knowledge-target-lock.js";

const overview = "# 项目\r\n表前原文\r\n\r\n| 名称 | 链接 | 自定义列 |\r\n| --- | --- | --- |\r\n| 样本 | [[项目/样本]] | 旧描述 |\r\n| 另一个 | unchanged | untouched |\r\n\r\n尾部不换行";
const board = "# 任务看板\r\n\r\n## 进行中\r\n\r\n- [ ] 完整任务\r\n  继续说明\r\n  - 内嵌子项\r\n- [ ] 其它原任务\r\n\r\n## 已完成\r\n\r\n- [x] 已有任务\r\n\r\n## 计划中\r\n末尾原文";
async function fixture(withBoard = false) {
  const base = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "knowledge-maintenance-20261013-profile-")), root = path.join(base, "vault"), appData = path.join(base, "app");
  await fs.mkdir(path.join(root, "关于我"), { recursive: true }); for (const [index, name] of PROFILE_PATHS.entries()) await fs.writeFile(path.join(root, name), overview);
  if (withBoard) await fs.writeFile(path.join(root, "关于我/任务看板.md"), board);
  const library = new KnowledgeLibrary(appData), connection = { root, allowedDirectories: ["关于我"], enabled: true, readonly: true as const }; await library.register(connection);
  let version = "fixture-v1", now = 100;
  const service = new KnowledgeProfileService(library, appData, async () => version, () => now);
  return { base, root, appData, library, connection, service, version: () => { version = "fixture-v2"; }, expire: () => { now += 600001; }, file: (index = 0) => path.join(root, index === 1 ? "关于我/任务看板.md" : PROFILE_PATHS[0]) };
}
const confirm = (preview: { previewId: string; previewHash: string }) => ({ previewId: preview.previewId, expectedPreviewHash: preview.previewHash, confirmed: true });

test("profile 动态真实表头精确更新、新增，原文备份、一次确认与其它字节保留", async () => {
  const f = await fixture(true), inspect = await f.service.inspect(); assert.deepEqual(inspect.tables[0]!.headers, ["名称", "链接", "自定义列"]);
  const table = inspect.tables[0]!, row = table.rows[0]!;
  const p = await f.service.preview({ inspectId: inspect.inspectId, operation: "table_update", tableId: table.id, rowId: row.id, cellValues: [row.values[0], row.values[1], "新描述"] });
  assert.equal(await fs.readFile(f.file(), "utf8"), overview); assert.equal(p.changes[0]!.after, overview.replace("旧描述", "新描述"));
  await assert.rejects(f.service.confirm({ ...confirm(p), confirmed: false })); assert.equal(await fs.readFile(f.file(), "utf8"), overview);
  const [a, b] = await Promise.allSettled([f.service.confirm(confirm(p)), f.service.confirm(confirm(p))]); assert.equal(a.status, "fulfilled"); assert.equal(b.status, "rejected");
  const result = (a as PromiseFulfilledResult<Awaited<ReturnType<typeof f.service.confirm>>>).value; assert.equal(result.status, "saved"); assert.equal(await fs.readFile(result.backupPaths[0]!, "utf8"), overview);
  assert.equal(await fs.readFile(f.file(), "utf8"), overview.replace("旧描述", "新描述")); assert.equal(await fs.readFile(f.file(1), "utf8"), board);
  const second = await f.service.inspect(), added = await f.service.preview({ inspectId: second.inspectId, operation: "table_add", tableId: second.tables[0]!.id, cellValues: ["新增", "明确链接", "描述"] });
  await f.service.confirm(confirm(added)); assert.equal(await fs.readFile(f.file(), "utf8"), overview.replace("旧描述", "新描述").replace("\r\n\r\n尾部不换行", "\r\n| 新增 | 明确链接 | 描述 |\r\n\r\n尾部不换行"));
});

test("profile 无看板仍独立读取和保存总览，旧task_move明确拒绝", async () => {
  const f = await fixture(), i = await f.service.inspect();
  await assert.rejects(fs.access(f.file(1))); assert.deepEqual(i.tasks, []); assert.deepEqual(i.sections, []);
  await assert.rejects(f.service.preview({ inspectId: i.inspectId, operation: "task_move", itemId: "old", sectionId: "old" }), error => error instanceof KnowledgeMaintenanceError && error.code === "MAINTENANCE_OPERATION_UNSUPPORTED");
  const p = await f.service.preview({ inspectId: i.inspectId, operation: "table_add", tableId: i.tables[0]!.id, cellValues: ["独立项目", "链接", "说明"] });
  const saved = await f.service.confirm(confirm(p)); assert.equal(saved.status, "saved"); assert.match(await fs.readFile(f.file(), "utf8"), /独立项目/); await assert.rejects(fs.access(f.file(1)));
});

test("profile 缺总览目标授权则目标正文零读取", async () => {
  const f = await fixture(); await fs.mkdir(path.join(f.root, "项目/样本"), { recursive: true }); await f.library.register({ ...f.connection, allowedDirectories: ["项目/样本"] });
  let reads = 0; const original = f.library.snapshotAppendTarget.bind(f.library); f.library.snapshotAppendTarget = async (...args) => { reads++; return original(...args); };
  await assert.rejects(f.service.inspect(), error => error instanceof KnowledgeMaintenanceError && error.missingPaths?.length === 1); assert.equal(reads, 0);
});

test("profile 围栏、重复表头/行、HTML及未知对象不可定位", async () => {
  for (const value of ["```md\n| A | B |\n| - | - |\n| fake | fake |\n```", "| A | A |\n| - | - |\n| one | two |", "| A | B |\n| - | - |\n| same | same |\n| same | same |", "| A | B |\n| - | - |\n| one | two |\n\n| A | B |\n| - | - |\n| other | row |", "<table><tr><td>fake</td></tr></table>"]) {
    const f = await fixture(); await fs.writeFile(f.file(), value); const i = await f.service.inspect(); assert.equal(i.tables.length, 0); assert.ok(i.unavailable.length);
    await assert.rejects(f.service.preview({ inspectId: i.inspectId, operation: "table_add", tableId: "fake", cellValues: ["one", "two"] })); assert.equal(await fs.readFile(f.file(), "utf8"), value);
  }

});

test("profile 原文、父/root、连接、来源版本、过期改变均拒绝且预览消费", async () => {
  for (const mutation of ["page", "parent", "root", "connection", "version", "expired"] as const) {
    const f = await fixture(), i = await f.service.inspect(), p = await f.service.preview({ inspectId: i.inspectId, operation: "table_update", tableId: i.tables[0]!.id, rowId: i.tables[0]!.rows[0]!.id, cellValues: ["样本", "[[项目/样本]]", "新描述"] });
    if (mutation === "page") await fs.appendFile(f.file(), "外部变化");
    if (mutation === "parent") { await fs.rename(path.dirname(f.file()), path.join(f.root, "原目录")); await fs.mkdir(path.dirname(f.file())); for (const [index, name] of PROFILE_PATHS.entries()) await fs.writeFile(path.join(f.root, name), overview); }
    if (mutation === "root") { await fs.rename(f.root, f.root + "-original"); await fs.mkdir(path.join(f.root, "关于我"), { recursive: true }); for (const [index, name] of PROFILE_PATHS.entries()) await fs.writeFile(path.join(f.root, name), overview); }
    if (mutation === "connection") await f.library.register({ ...f.connection, enabled: false }); if (mutation === "version") f.version(); if (mutation === "expired") f.expire();
    const before = await fs.readFile(f.file()); await assert.rejects(f.service.confirm(confirm(p))); assert.deepEqual(await fs.readFile(f.file()), before); await assert.rejects(f.service.confirm(confirm(p)), /已消费/);
  }
});

test("profile 软链/硬链原页拒绝，写后核对失败有partial与备份，不自动回滚", async () => {
  for (const link of ["symlink", "hardlink"] as const) {
    const f = await fixture(), other = path.join(f.root, "关于我/其它.md"); await fs.rename(f.file(), other); if (link === "symlink") await fs.symlink(other, f.file()); else await fs.link(other, f.file()); await assert.rejects(f.service.inspect()); assert.equal(await fs.readFile(other, "utf8"), overview);
  }
  const f = await fixture(), i = await f.service.inspect(), p = await f.service.preview({ inspectId: i.inspectId, operation: "table_update", tableId: i.tables[0]!.id, rowId: i.tables[0]!.rows[0]!.id, cellValues: ["样本", "[[项目/样本]]", "新描述"] });
  const original = f.library.snapshotAppendTarget.bind(f.library); f.library.snapshotAppendTarget = async (...args) => { const value = await original(...args); if (value.content.includes("新描述")) throw new Error("fixture: readback unavailable"); return value; };
  await assert.rejects(f.service.confirm(confirm(p)), error => { assert.ok(error instanceof KnowledgeMaintenanceError); assert.equal(error.result!.status, "partial"); assert.deepEqual(error.result!.unverified, [PROFILE_PATHS[0]]); assert.equal(error.result!.backupPaths.length, 1); return true; });
  assert.equal(await fs.readFile(f.file(), "utf8"), overview.replace("旧描述", "新描述")); await assert.rejects(f.service.confirm(confirm(p)), /已消费/);
});

test("profile 与其它知识写入口共享目标锁：consume后首await之前拒绝，无目标读/写", async () => {
  const f = await fixture(), i = await f.service.inspect(), p = await f.service.preview({ inspectId: i.inspectId, operation: "table_update", tableId: i.tables[0]!.id, rowId: i.tables[0]!.rows[0]!.id, cellValues: ["样本", "[[项目/样本]]", "新描述"] });
  const release = reserveKnowledgeTargets([f.file()]); assert.ok(release); let reads = 0; const snapshot = f.library.snapshotAppendTarget.bind(f.library); f.library.snapshotAppendTarget = async (...args) => { reads++; return snapshot(...args); };
  try { await assert.rejects(f.service.confirm(confirm(p)), /正在处理/); assert.equal(reads, 0); assert.equal(await fs.readFile(f.file(), "utf8"), overview); } finally { release(); }
  await assert.rejects(f.service.confirm(confirm(p)), /已消费/);
});

test("profile 可选授权现有Markdown且冻结准确目标，默认个人路径不成为依赖", async () => {
  const f = await fixture(), target = "Projects/Index.md"; await fs.mkdir(path.join(f.root, "Projects")); await fs.writeFile(path.join(f.root, target), overview);
  await f.library.register({ ...f.connection, allowedDirectories: ["Projects"] });
  const inspection = await f.service.inspect({ path: target }); assert.equal(inspection.path, target);
  const table = inspection.tables[0]!, row = table.rows[0]!;
  const preview = await f.service.preview({ inspectId: inspection.inspectId, operation: "table_update", tableId: table.id, rowId: row.id, cellValues: [row.values[0], row.values[1], "通用库更新"] });
  assert.equal(preview.changes[0]!.path, target); await f.service.confirm(confirm(preview));
  assert.match(await fs.readFile(path.join(f.root, target), "utf8"), /通用库更新/); assert.equal(await fs.readFile(f.file(), "utf8"), overview);
  let reads = 0; const original = f.library.snapshotAppendTarget.bind(f.library); f.library.snapshotAppendTarget = async (...args) => { reads++; return original(...args); };
  for (const invalid of ["../outside.md", "/outside.md", "Projects/../outside.md", "C:/outside.md", "Projects/Index.txt", "Projects\\Index.md", "关于我/项目总览.md"]) await assert.rejects(f.service.inspect({ path: invalid }));
  assert.equal(reads, 0, "越界及未授权路径在读取正文前拒绝");
  const { connection } = await f.library.status();
  assert.ok(connection);
  const bound = await f.service.inspectBound(connection, target); assert.equal(bound.path, target);
});
