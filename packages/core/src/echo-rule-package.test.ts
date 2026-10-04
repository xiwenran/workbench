import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { EchoRulePackageManager } from "./echo-rule-package.js";

export const echoFixtureContent = "# Echo AGENTS.md\n\n# 一、通用核（双端共用）\n\n## 关于我\n个人约定\n\n共同规则。\n\n---\n\n# 二、Codex 端机制层\n桌面约定。\n";
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-echo-package-"));
  const home = path.join(root, "home"); const appData = path.join(root, "appData");
  const source = path.join(home, "Echo", "config", "AGENTS.md");
  await fs.mkdir(path.dirname(source), { recursive: true }); await fs.writeFile(source, echoFixtureContent);
  return { root, home, appData, source, manager: new EchoRulePackageManager(appData, home) };
}
test("Echo 初次不读取来源，显式读取保存原字节 SHA 并启用通用核，旧版本保持绑定", async () => {
  const f = await fixture(); const initial = await f.manager.status(); assert.equal(initial.enabled, false); assert.equal(initial.snapshot, null);
  await assert.rejects(f.manager.setEnabled(true), /先显式读取/);
  const read = await f.manager.readSource(); assert.equal(read.enabled, false); assert.ok(read.snapshot);
  const hash = createHash("sha256").update(echoFixtureContent).digest("hex"); assert.equal(read.snapshot.sha256, hash);
  assert.equal(read.snapshot.bytes, Buffer.byteLength(echoFixtureContent));
  const pack = await f.manager.readPackage(hash); assert.equal(pack.content, echoFixtureContent); assert.match(pack.commonKernel, /个人约定/); assert.doesNotMatch(pack.commonKernel, /桌面约定/);
  assert.equal(await f.manager.instructionsForNew(), undefined); await f.manager.setEnabled(true);
  const old = await f.manager.instructionsForNew(); assert.ok(old); assert.match(old.developerInstructions, /项目 AGENTS/);
  await fs.appendFile(f.source, "变更\n"); assert.equal((await f.manager.checkSource()).changed, true);
  assert.equal((await f.manager.instructionsForNew())!.binding.sha256, hash);
  const updated = await f.manager.readSource(); assert.notEqual(updated.snapshot!.sha256, hash);
  assert.deepEqual(await f.manager.instructionsForBinding(old.binding), old);
  await f.manager.setEnabled(false); assert.equal(await f.manager.instructionsForNew(), undefined);
  assert.equal((await f.manager.instructionsForBinding(old.binding)).developerInstructions, old.developerInstructions);
  assert.equal(await fs.readFile(f.source, "utf8"), echoFixtureContent + "变更\n");
});
test("Echo 来源异常、未知章节、无效UTF8及版本损坏均明确失败，不无规则降级", async () => {
  const f = await fixture(); await f.manager.readSource(); await f.manager.setEnabled(true);
  const selected = (await f.manager.status()).snapshot!;
  await fs.writeFile(path.join(f.appData, "echo-rule-packages", `${selected.sha256}.json`), "{}");
  assert.match((await f.manager.status()).error!, /损坏/); assert.equal((await f.manager.status()).enabled, true);
  await assert.rejects(f.manager.instructionsForNew(), /损坏/);
  const bad = await fixture(); await fs.writeFile(bad.source, "未知章节"); await assert.rejects(bad.manager.readSource(), /章节无法识别/);
  await fs.writeFile(bad.source, Buffer.from([0xff])); await assert.rejects(bad.manager.readSource(), /UTF-8/);
  await fs.writeFile(bad.source, Buffer.alloc(256 * 1024 + 1)); await assert.rejects(bad.manager.readSource(), /256 KiB/);
  const missing = new EchoRulePackageManager(f.appData, path.join(f.root, "missing")); await assert.rejects(missing.checkSource(), /无法读取/);
});
test("Echo 来源拒绝符号链接和固定根以外的config路径", async () => {
  const f = await fixture(); const other = path.join(f.root, "outside.md"); await fs.writeFile(other, echoFixtureContent);
  await fs.rename(f.source, f.source + ".original"); await fs.symlink(other, f.source); await assert.rejects(f.manager.readSource(), /边界/);
  const g = await fixture(); await fs.rename(g.source, g.source + ".original"); await fs.symlink(g.source + ".original", g.source); await assert.rejects(g.manager.readSource(), /边界|无法读取/);
});
