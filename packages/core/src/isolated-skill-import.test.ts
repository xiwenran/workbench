import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { importIsolatedBaoyuSkills, exposeImportedSkills, importedSkillInventory } from "./isolated-skill-import.js";
import { WorkbenchService } from "./workbench-service.js";

test("原生发现只接受唯一当前目录，其他目录同源技能不能冒充当前加载", () => {
  const skill = { name: "baoyu-image-gen", path: "/fixture/SKILL.md", enabled: true };
  const other = { cwd: "/other", errors: [], skills: [skill] };
  for (const errors of [{}, "failed", undefined]) assert.throws(() => importedSkillInventory({ data: [{ cwd: "/current", skills: [skill], errors }] } as never, "/current"), /当前目录/);
  assert.throws(() => importedSkillInventory({ data: [other] }, "/current"), /当前目录/);
  assert.deepEqual(importedSkillInventory({ data: [other, { cwd: "/current", errors: [], skills: [] }] }, "/current"), []);
  assert.throws(() => importedSkillInventory({ data: [{ cwd: "/current", errors: [], skills: [skill] }, { cwd: "/current", errors: [], skills: [] }] }, "/current"), /当前目录/);
  assert.throws(() => importedSkillInventory({ data: [{ cwd: "/current", skills: [skill], errors: ["failed"] }] }, "/current"), /当前目录/);
  assert.deepEqual(importedSkillInventory({ data: [other, { cwd: "/current", errors: [], skills: [skill] }] }, "/current"), [skill]);
});

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-isolated-import-")));
  const source = path.join(root, "source"), data = path.join(root, "app-data"), bundle = path.join(root, "application");
  await fs.mkdir(bundle); await fs.writeFile(path.join(bundle, "sentinel.txt"), "UNCHANGED");
  for (const name of ["baoyu-image-gen", "baoyu-imagine"]) {
    await fs.mkdir(path.join(source, "skills", name, "scripts"), { recursive: true });
    await fs.writeFile(path.join(source, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: fixture\n---\n合成测试技能\n`);
    await fs.writeFile(path.join(source, "skills", name, "scripts/main.ts"), "console.log('fixture')\n");
  }
  return { root, source, data, bundle };
}
test("两个旧导入方法真实保存独立版本，重复与并发幂等，已有版本和应用字节保持", async () => {
  const f = await fixture(); const registrations: string[] = [];
  const service = new WorkbenchService({ appDataDir: f.data, projectsRoot: path.join(f.root, "projects"), workspaceRoot: f.bundle, onSkillsImported: async result => { registrations.push(...result.importedSkills); } });
  const [one, repeated] = await Promise.all([service.importVendoredBaoyuSkills(f.source), service.importVendoredBaoyuSkills(f.source)]);
  assert.equal(one.vendorRoot, repeated.vendorRoot); assert.equal(one.importedSkills.length, 2);
  assert.ok(one.vendorRoot.startsWith(f.data + path.sep));
  assert.equal(await fs.readFile(path.join(f.bundle, "sentinel.txt"), "utf8"), "UNCHANGED");
  const original = await fs.readFile(one.importedFiles.find(file => file.endsWith("scripts/main.ts"))!, "utf8");
  await fs.writeFile(path.join(f.source, "skills/baoyu-image-gen/scripts/main.ts"), "console.log('updated')\n");
  const updated = await service.importVendoredBaoyuSkills(f.source); assert.notEqual(updated.vendorRoot, one.vendorRoot);
  assert.equal(await fs.readFile(one.importedFiles.find(file => file.endsWith("scripts/main.ts"))!, "utf8"), original);
  const image = await service.importVendoredBaoyuImageGen(f.source); assert.ok(image.vendorRoot.endsWith("skills/baoyu-image-gen"));
  assert.ok(registrations.includes("baoyu-image-gen"));
});
test("缺失、敏感、符号链接来源在复制前拒绝，导入数据目录重定向也拒绝", async () => {
  const f = await fixture(); const skill = path.join(f.source, "skills/baoyu-image-gen");
  await assert.rejects(importIsolatedBaoyuSkills(path.join(f.root, "missing"), f.data, ["baoyu-image-gen"]));
  await fs.writeFile(path.join(skill, "scripts/.env"), "SYNTHETIC_PROTECTED");
  await assert.rejects(importIsolatedBaoyuSkills(f.source, f.data, ["baoyu-image-gen"]), /受保护/);
  await assert.rejects(fs.stat(path.join(f.data, "skill-imports")));
  const g = await fixture(); const outside = path.join(g.root, "outside.txt"); await fs.writeFile(outside, "OUTSIDE");
  await fs.symlink(outside, path.join(g.source, "skills/baoyu-image-gen/scripts/linked.ts"));
  await assert.rejects(importIsolatedBaoyuSkills(g.source, g.data, ["baoyu-image-gen"]), /符号链接/);
  const h = await fixture(); await fs.mkdir(path.join(h.root, "other-data")); await fs.symlink(path.join(h.root, "other-data"), h.data);
  await assert.rejects(importIsolatedBaoyuSkills(h.source, h.data, ["baoyu-image-gen"]), /重定向/);
  assert.deepEqual(await fs.readdir(path.join(h.root, "other-data")), []);
});
test("已有导入版本损坏不覆盖或标记成功", async () => {
  const f = await fixture(); const result = await importIsolatedBaoyuSkills(f.source, f.data, ["baoyu-image-gen"]);
  const file = result.importedFiles[0]!; await fs.chmod(file, 0o600); await fs.appendFile(file, "CHANGED");
  await assert.rejects(importIsolatedBaoyuSkills(f.source, f.data, ["baoyu-image-gen"]), /损坏/);
  assert.ok((await fs.readFile(file, "utf8")).endsWith("CHANGED"));
});
test("原生入口只在独立Codex目录并发幂等创建，既有入口被占用不覆盖", async () => {
  const f = await fixture(); const home = path.join(f.data, "codex"); await fs.mkdir(home, { recursive: true });
  const result = await importIsolatedBaoyuSkills(f.source, f.data, ["baoyu-image-gen"]);
  const [one, same] = await Promise.all([exposeImportedSkills(result, f.data, home), exposeImportedSkills(result, f.data, home)]);
  assert.deepEqual(one, same); assert.equal(await fs.realpath(path.dirname(one[0]!.path)), path.dirname(one[0]!.sourcePath));
  await assert.rejects(exposeImportedSkills(result, f.data, path.join(f.root, "other-client")), /独立数据目录/);
  const g = await fixture(); const otherHome = path.join(g.data, "codex");
  const occupied = path.join(otherHome, "skills", path.basename(path.dirname(one[0]!.path))); await fs.mkdir(occupied, { recursive: true });
  await fs.writeFile(path.join(occupied, "sentinel.txt"), "KEEP");
  const second = await importIsolatedBaoyuSkills(g.source, g.data, ["baoyu-image-gen"]);
  await assert.rejects(exposeImportedSkills(second, g.data, otherHome), /占用或重定向/);
  assert.equal(await fs.readFile(path.join(occupied, "sentinel.txt"), "utf8"), "KEEP");
});
