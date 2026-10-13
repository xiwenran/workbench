import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { CURRENT_CAPTURE_SOURCES } from "./knowledge-current-capture.js";
import { KnowledgeLibrary, type KnowledgeConnection } from "./knowledge-library.js";
import { KnowledgeCurrentReader, type KnowledgeCurrentReadInput } from "./knowledge-current-reader.js";

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "echo-current-reader-20261013-")));
  t.after(() => fs.rm(root, { recursive: true }));
  const source = path.join(root, "source"); const app = path.join(root, "app"); const vault = path.join(root, "vault");
  await fs.mkdir(path.join(vault, "项目"), { recursive: true });
  for (const relative of Object.keys(CURRENT_CAPTURE_SOURCES)) {
    const file = path.join(source, relative); await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.copyFile(path.join(os.homedir(), "Echo", relative), file);
  }
  const library = new KnowledgeLibrary(app);
  const connection: KnowledgeConnection = { root: vault, enabled: true, readonly: true, allowedDirectories: ["项目"] };
  await library.register(connection);
  const relative = "项目/状态.md"; const file = path.join(vault, relative);
  const reader = new KnowledgeCurrentReader(library, app, source);
  return { root, app, source, vault, library, connection, relative, file, reader };
}
const zone = '<!-- sync:start section="current" -->\n当前内容\n<!-- sync:end -->';

test("当前读取用原 CLI 返回 current、命名区、标题和 roadmap 索引，保留原字节并回收镜像", async t => {
  const f = await fixture(t);
  const cases: Array<{ original: string; input: Omit<KnowledgeCurrentReadInput, "path">; content: string }> = [
    { original: `旧历史\n${zone}\n结束`, input: {}, content: "当前内容\n" },
    { original: zone.replace('section="current"', 'section="工作"'), input: { zone: "工作" }, content: "当前内容\n" },
    { original: "# 全文\n## 工作\n当前内容\n### 子项\n继续\n## 历史\n旧内容", input: { section: "工作" }, content: "## 工作\n当前内容\n### 子项\n继续\n" },
    { original: "# Roadmap\n## 当前主线状态\n### [work] 工作 🚧\n- 当前阶段：施工中\n机密详情\n### [closed] 旧工作 ✅\n- 当前阶段：已完成\n## 历史\n旧内容", input: { roadmap: true }, content: '[{"id":"work","title":"工作","status":"in_progress","section":"[work] 工作 🚧"}]' }
  ];
  for (const value of cases) {
    await fs.writeFile(f.file, value.original);
    const result = await f.reader.read({ path: f.relative, ...value.input });
    assert.equal(result.status, "ok"); assert.equal(result.content, value.content);
    assert.equal(result.source_path, f.relative);
    assert.equal(result.source_sha256, createHash("sha256").update(value.original).digest("hex"));
    assert.equal(await fs.readFile(f.file, "utf8"), value.original);
    assert.equal(JSON.stringify(result).includes(f.root), false);
    assert.deepEqual((await fs.readdir(f.app)).filter(name => name.startsWith("current-reader-")), []);
  }
});

test("缺区、重复、畸形和错误标题沿原 status/reason 返回空内容，不兜底全文", async t => {
  const f = await fixture(t);
  for (const [original, input, reason] of [
    ["旧内容", {}, "zone_missing"], [zone + "\n" + zone, {}, "duplicate_zone"],
    ['<!-- sync:start section=current -->\n旧\n<!-- sync:end -->', {}, "malformed_zone"],
    ['<!-- sync:start section="current" -->\n旧', {}, "unclosed_zone"],
    ["## 别的标题\n旧", { section: "工作" }, "section_not_unique"],
    ["## 别的标题\n旧", { roadmap: true }, "roadmap_current_section_missing"]
  ] as Array<[string, Omit<KnowledgeCurrentReadInput, "path">, string]>) {
    await fs.writeFile(f.file, original); const result = await f.reader.read({ path: f.relative, ...input });
    assert.equal(result.status, "unknown"); assert.equal(result.reason, reason); assert.equal(result.content, "");
    assert.equal(await fs.readFile(f.file, "utf8"), original);
    assert.deepEqual((await fs.readdir(f.app)).filter(name => name.startsWith("current-reader-")), []);
  }
});

test("无授权、无效selector、原CLI漂移和缺依赖均明确拒绝", async t => {
  const f = await fixture(t); await fs.writeFile(f.file, zone);
  await assert.rejects(f.reader.read({ path: "未授权/页.md" }), { code: "PATH_FORBIDDEN" });
  for (const input of [{ zone: "current", section: "工作" }, { roadmap: false }, { zone: "" }, { section: undefined }]) {
    await assert.rejects(f.reader.read({ path: f.relative, ...input } as KnowledgeCurrentReadInput), { code: "CURRENT_SELECTOR_INVALID" });
  }
  await assert.rejects(new KnowledgeCurrentReader(f.library, f.app, f.source, ["/missing-python-fixture"]).read({ path: f.relative }), { code: "CURRENT_DEPENDENCY_UNAVAILABLE" });
  assert.deepEqual((await fs.readdir(f.app)).filter(name => name.startsWith("current-reader-")), []);
  await fs.appendFile(path.join(f.source, "scripts/obsidian_capture/types.yml"), "changed");
  await assert.rejects(f.reader.read({ path: f.relative }), { code: "CURRENT_SOURCE_CHANGED" });
  await f.library.remove(); await assert.rejects(f.reader.read({ path: f.relative }), { code: "NOT_CONFIGURED" });
  assert.equal(await fs.readFile(f.file, "utf8"), zone);
});

test("读取期间页字节、页路径、父目录或授权连接变化均拒绝", async t => {
  for (const mutation of ["bytes", "file", "parent", "connection"]) {
    const f = await fixture(t); await fs.writeFile(f.file, zone);
    const originalSnapshot = f.library.snapshotAppendTarget.bind(f.library); let count = 0;
    f.library.snapshotAppendTarget = async (value, expected) => {
      if (++count === 2) {
        if (mutation === "bytes") await fs.writeFile(f.file, zone + "变更");
        if (mutation === "file") { await fs.rename(f.file, f.file + ".original"); await fs.writeFile(f.file, zone); }
        if (mutation === "parent") { await fs.rename(path.dirname(f.file), path.dirname(f.file) + "-original"); await fs.mkdir(path.dirname(f.file)); await fs.writeFile(f.file, zone); }
        if (mutation === "connection") await f.library.remove();
      }
      return originalSnapshot(value, expected);
    };
    await assert.rejects(f.reader.read({ path: f.relative }), { code: mutation === "connection" ? "CONNECTION_CHANGED" : "CURRENT_TARGET_CHANGED" });
    assert.equal(await fs.readFile(f.file, "utf8"), mutation === "bytes" ? zone + "变更" : zone);
    assert.deepEqual((await fs.readdir(f.app)).filter(name => name.startsWith("current-reader-")), []);
  }
});
