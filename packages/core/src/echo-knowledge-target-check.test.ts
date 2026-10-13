import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { KnowledgeLibrary } from "./knowledge-library.js";
import { KnowledgeCurrentReader } from "./knowledge-current-reader.js";
import { CURRENT_CAPTURE_SOURCES } from "./knowledge-current-capture.js";
import type { EchoMatrixAudit } from "./echo-matrix-audit.js";
import { checkEchoKnowledgeTargets } from "./echo-knowledge-target-check.js";

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "echo-target-check-20261013-")));
  const vault = path.join(root, "vault"); const app = path.join(root, "app"); const source = path.join(root, "source");
  await fs.mkdir(path.join(vault, "项目"), { recursive: true }); await fs.mkdir(path.join(vault, "规范"));
  const library = new KnowledgeLibrary(app);
  await library.register({ root: vault, allowedDirectories: ["项目"], enabled: true, readonly: true });
  const content = '<!-- sync:start section="current" -->\n绝不可泄露正文\n<!-- sync:end -->';
  await fs.writeFile(path.join(vault, "项目/状态.md"), content);
  const matrix: EchoMatrixAudit = { state: "passed", coverage: "matrix-validation", checkedRules: 1, issues: [], sources: [{ path: "docs/obsidian-sync-map.yml", sha256: "a".repeat(64) }], routeConfig: {
    state: "passed", approvedArticles: 1, mappings: 1, zones: 1, targetVerification: "not_checked", issues: [], root: vault,
    targets: [{ article: "项目/状态.md", zone: "current", sourceFile: "config/CLAUDE.md", section: "沟通原则" }] } };
  let reads = 0;
  const reader = { async read(input: { path: string; zone?: string }) {
    reads++; assert.equal(input.path, "项目/状态.md");
    return { status: "ok" as const, source_path: input.path, selector: { type: "zone" as const, value: input.zone! }, content: "绝不可泄露正文\n", source_sha256: createHash("sha256").update(content).digest("hex"), reason: "", unknown_count: 0 };
  } };
  return { root, vault, app, source, library, matrix, reader, reads: () => reads };
}
test("授权交集核验及部分授权只返回区摘要，未授权目标零读取", async () => {
  const f = await fixture();
  let result = await checkEchoKnowledgeTargets(f.matrix, f.library, f.reader, async () => f.matrix);
  assert.equal(result.state, "passed"); assert.equal(result.checked, 1); assert.equal(f.reads(), 1);
  assert.equal(JSON.stringify(result).includes("绝不可泄露正文"), false);
  assert.equal(result.targets[0]!.zoneBytes, Buffer.byteLength("绝不可泄露正文\n"));
  f.matrix.routeConfig!.targets!.push({ article: "规范/未授权.md", zone: "current", sourceFile: "config/AGENTS.md", section: "沟通" }); f.matrix.routeConfig!.zones++;
  result = await checkEchoKnowledgeTargets(f.matrix, f.library, f.reader, async () => f.matrix);
  assert.equal(result.state, "partial"); assert.equal(result.unauthorized, 1); assert.equal(f.reads(), 2);
});
test("空交集、错根、禁用、无效map及重复路由均不读取目标", async () => {
  for (const mode of ["empty", "root", "disabled", "invalid", "duplicate", "traversal"]) {
    const f = await fixture(); const route = f.matrix.routeConfig!;
    if (mode === "empty") route.targets![0]!.article = "规范/未授权.md";
    if (mode === "root") route.root = path.join(f.root, "other");
    if (mode === "disabled") await f.library.register({ root: f.vault, allowedDirectories: ["项目"], enabled: false, readonly: true });
    if (mode === "invalid") route.state = "attention";
    if (mode === "duplicate") { route.targets!.push(route.targets![0]!); route.zones++; }
    if (mode === "traversal") route.targets![0]!.article = "项目/../../泄露.md";
    const result = await checkEchoKnowledgeTargets(f.matrix, f.library, f.reader, async () => f.matrix);
    assert.notEqual(result.state, "passed"); assert.equal(f.reads(), 0);
    if (mode === "empty") assert.equal(result.reason, "no_authorized_targets");
  }
});
test("页面、连接或映射改变使结果失效", async () => {
  for (const mode of ["page", "connection", "map"]) {
    const f = await fixture(); const original = f.reader.read;
    f.reader.read = async input => { const value = await original(input);
      if (mode === "page") await fs.appendFile(path.join(f.vault, input.path), "变化");
      if (mode === "connection") await f.library.register({ root: f.vault, allowedDirectories: ["规范"], enabled: true, readonly: true });
      return value;
    };
    const result = await checkEchoKnowledgeTargets(f.matrix, f.library, f.reader, async () => mode === "map" ? { ...f.matrix, sources: [] } : f.matrix);
    assert.equal(result.state, "attention"); assert.deepEqual(result.targets, []);
  }
});
test("真实原CLI核验合法区、缺失和重复区；原页面只读且输出不含正文", async () => {
  const f = await fixture();
  for (const relative of Object.keys(CURRENT_CAPTURE_SOURCES)) {
    const file = path.join(f.source, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.copyFile(path.join(os.homedir(), "Echo", relative), file);
  }
  const reader = new KnowledgeCurrentReader(f.library, f.app, f.source);
  const zone = '<!-- sync:start section="current" -->\n绝不可泄露正文\n<!-- sync:end -->';
  for (const [content, expected, reason] of [[zone, "passed", "structure_verified"], ["缺失", "attention", "zone_missing"], [zone + "\n" + zone, "attention", "duplicate_zone"]]) {
    const file = path.join(f.vault, "项目/状态.md"); await fs.writeFile(file, content!);
    const result = await checkEchoKnowledgeTargets(f.matrix, f.library, reader, async () => f.matrix);
    assert.equal(result.state, expected); if (expected === "attention") assert.equal(result.targets[0]!.reason, reason);
    assert.equal(JSON.stringify(result).includes("绝不可泄露正文"), false); assert.equal(await fs.readFile(file, "utf8"), content);
  }
});
