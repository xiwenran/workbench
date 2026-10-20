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
test("首次默认准备完整规则，并发不重复，重开不更新源，既有关闭与旧绑定保持", async () => {
  const fresh = await fixture();
  const results = await Promise.all([fresh.manager.ensureDefault(), fresh.manager.ensureDefault()]);
  assert.ok(results.every(result => result.enabled && result.scope === "codex-rules"));
  const full = await fresh.manager.instructionsForNew(); assert.match(full!.developerInstructions, /桌面约定/);
  assert.match(full!.developerInstructions, /公开思考摘要默认使用简体中文/);
  await fs.appendFile(fresh.source, "新来源");
  await fresh.manager.ensureDefault(); assert.equal((await fresh.manager.instructionsForNew())!.binding.sha256, full!.binding.sha256);
  const existing = await fixture(); await existing.manager.readSource(); await existing.manager.setEnabled(true);
  const old = await existing.manager.instructionsForNew(); await existing.manager.ensureDefault();
  assert.equal((await existing.manager.instructionsForNew())!.binding.scope, "codex-rules");
  assert.deepEqual(await existing.manager.instructionsForBinding(old!.binding), old);
  await existing.manager.setEnabled(false); await existing.manager.ensureDefault(); assert.equal(await existing.manager.instructionsForNew(), undefined);
});
test("首次准备失败明确阻止新会话，修复来源后可恢复", async () => {
  const f = await fixture(); await fs.writeFile(f.source, "坏章节");
  await assert.rejects(f.manager.ensureDefault(), /章节/);
  assert.match((await f.manager.status()).error!, /章节/);
  await assert.rejects(f.manager.instructionsForNew(), /章节/);
  await fs.writeFile(f.source, echoFixtureContent); await f.manager.ensureDefault(); assert.equal((await f.manager.status()).enabled, true);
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
test("完整 Codex 规则绑定保留原文与机制，旧会话不随加载范围变化", async () => {
  const f = await fixture();
  await f.manager.readSource(); await f.manager.setEnabled(true);
  const legacy = (await f.manager.instructionsForNew())!;
  assert.equal(legacy.binding.adapterVersion, 1);
  assert.doesNotMatch(legacy.developerInstructions, /桌面约定/);
  const selected = await f.manager.readSource("codex-rules");
  assert.equal(selected.scope, "codex-rules");
  assert.equal(selected.snapshot!.sha256, legacy.binding.sha256);
  const full = (await f.manager.instructionsForNew())!;
  assert.deepEqual(full.binding, { sha256: legacy.binding.sha256, adapterVersion: 3, scope: "codex-rules" });
  const prior = await f.manager.instructionsForBinding({ sha256: legacy.binding.sha256, adapterVersion: 2, scope: "codex-rules" });
  assert.doesNotMatch(prior.developerInstructions, /公开思考摘要默认使用简体中文/);
  assert.ok(full.developerInstructions.includes(echoFixtureContent));
  assert.match(full.developerInstructions, /写入由用户在消息中明确提出/);
  assert.match(full.developerInstructions, /当前引擎实际公布的工具/);
  assert.deepEqual(await f.manager.instructionsForBinding(legacy.binding), legacy);
  const reopened = new EchoRulePackageManager(f.appData, f.home);
  assert.deepEqual(await reopened.instructionsForNew(), full);
  await reopened.setEnabled(false);
  assert.equal(await reopened.instructionsForNew(), undefined);
  assert.deepEqual(await reopened.instructionsForBinding(full.binding), full);
  assert.equal(await fs.readFile(f.source, "utf8"), echoFixtureContent);
});
test("完整绑定拒绝不匹配的版本范围，来源更新不改变已绑定完整原文", async () => {
  const f = await fixture(); await f.manager.readSource("codex-rules"); await f.manager.setEnabled(true);
  const full = (await f.manager.instructionsForNew())!;
  await assert.rejects(f.manager.instructionsForBinding({ ...full.binding, adapterVersion: 1 } as never), /版本关联无效/);
  await assert.rejects(f.manager.instructionsForBinding({ ...full.binding, scope: "common-kernel" } as never), /版本关联无效/);
  await fs.appendFile(f.source, "来源已更新\n"); await f.manager.readSource("codex-rules");
  assert.notEqual((await f.manager.instructionsForNew())!.binding.sha256, full.binding.sha256);
  assert.deepEqual(await f.manager.instructionsForBinding(full.binding), full);
  await fs.writeFile(path.join(f.appData, "echo-rule-settings.json"), JSON.stringify({ enabled: true, snapshotSha256: full.binding.sha256, ruleScope: "unknown" }));
  await assert.rejects(f.manager.instructionsForNew(), /配置损坏/);
});

test("双端通用核按原字节只读核对，差异和缺失可见且不改变已选版本", async () => {
  const f = await fixture(); await f.manager.readSource("codex-rules");
  const old = await f.manager.status(); const peer = path.join(f.home, "Echo/config/CLAUDE.md");
  await fs.writeFile(peer, echoFixtureContent.replace("# 二、Codex 端机制层", "# 二、Claude 端机制层"));
  assert.equal((await f.manager.checkSynchronization()).consistent, true);
  await fs.writeFile(peer, echoFixtureContent.replace("共同规则。", "变更后的共同规则。").replace("# 二、Codex 端机制层", "# 二、Claude 端机制层"));
  assert.equal((await f.manager.checkSynchronization()).consistent, false);
  assert.deepEqual(await f.manager.status(), old);
  await fs.writeFile(peer, "没有通用核"); await assert.rejects(f.manager.checkSynchronization(), /章节无法确认/);
});
