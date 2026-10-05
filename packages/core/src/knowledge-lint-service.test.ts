import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { KnowledgeLibrary, KnowledgeLibraryError } from "./knowledge-library.js";
import { KnowledgeLintService, LINT_SOURCE_HASHES, runLintPython } from "./knowledge-lint-service.js";

const sourceDirectory = path.join(os.homedir(), "Echo/scripts/obsidian_lint");
const hash = (content: Buffer | string) => createHash("sha256").update(content).digest("hex");
async function fixture() {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-scoped-lint-")));
  const vault = path.join(temp, "vault"); const allowed = path.join(vault, "公开");
  await fs.mkdir(allowed, { recursive: true }); await fs.mkdir(path.join(vault, "未授权"));
  await fs.writeFile(path.join(allowed, "甲.md"), "---\ntitle: 甲\ndate: 2026-10-05\ntype: note\n---\n甲的内容 [[乙]] [[隐藏]]");
  await fs.writeFile(path.join(allowed, "乙.md"), "# 乙\nTODO 处理 <script>未执行</script>");
  await fs.utimes(path.join(allowed, "乙.md"), new Date("2020-01-01"), new Date("2020-01-01"));
  await fs.writeFile(path.join(vault, "未授权", "隐藏.md"), "未授权秘密 [[甲]]");
  const library = new KnowledgeLibrary(path.join(temp, "app"));
  await library.register({ root: vault, allowedDirectories: ["公开"], readonly: true, enabled: true });
  return { temp, vault, library };
}

test("真实原 Python 算法只收授权两页，源库字节不变、无报告与正文副本", async () => {
  const { temp, vault, library } = await fixture();
  const before = new Map<string, string>();
  for (const rel of ["公开/甲.md", "公开/乙.md", "未授权/隐藏.md"]) before.set(rel, hash(await fs.readFile(path.join(vault, rel))));
  const sourceBefore = await Promise.all(Object.keys(LINT_SOURCE_HASHES).map(async (name) => [name, hash(await fs.readFile(path.join(sourceDirectory, name)))]));
  const result = await new KnowledgeLintService(library, { sourceDirectory }).run();
  assert.equal(result.documentsRead, 2); assert.equal(result.truncated, false);
  assert.equal(result.summary.file_count, 2); assert.equal(result.summary.link_count, 1); assert.equal(result.summary.community_count, 1);
  assert.deepEqual(result.summary.zero_backlinks.map((entry) => entry.path), ["公开/甲.md"]);
  assert.ok(result.summary.health_issues.some((entry) => entry.path === "公开/乙.md" && entry.type === "TODO 长期未更新"));
  assert.doesNotMatch(result.markdown, /未授权秘密|隐藏.md/);
  for (const [rel, original] of before) assert.equal(hash(await fs.readFile(path.join(vault, rel))), original);
  for (const [name, original] of sourceBefore) assert.equal(hash(await fs.readFile(path.join(sourceDirectory, name))), original);
  assert.deepEqual((await fs.readdir(vault)).sort(), ["公开", "未授权"]);
  assert.deepEqual(await fs.readdir(path.join(temp, "app")), ["knowledge-library.json"]);
  await assert.rejects(library.read("未授权/隐藏.md"), /已授权目录/);
});

test("未连接、禁用、空范围与越界直接拒绝；截断与文件失败明确部分范围", async () => {
  const { temp, library } = await fixture();
  await assert.rejects(new KnowledgeLintService(new KnowledgeLibrary(path.join(temp, "missing"))).run(), /尚未登记/);
  const status = await library.status();
  await library.register({ ...status.connection!, enabled: false });
  await assert.rejects(new KnowledgeLintService(library).run(), /未启用/);
  await library.register({ ...status.connection!, enabled: true });
  const originalList = library.list.bind(library); const originalRead = library.read.bind(library);
  library.list = async (directory) => ({ ...await originalList(directory), truncated: true });
  library.read = async (rel) => { if (rel === "公开/乙.md") throw new KnowledgeLibraryError("too big", "FILE_TOO_LARGE", 413); return originalRead(rel); };
  const partial = await new KnowledgeLintService(library).run();
  assert.equal(partial.documentsRead, 1); assert.equal(partial.truncated, true); assert.match(partial.notices.join(" "), /列表截断.*文档读取失败/);
  library.list = async () => ({ entries: [], scanned: 0, truncated: false });
  await assert.rejects(new KnowledgeLintService(library).run(), /不能据此判断/);
  library.list = async () => ({ entries: [{ name: "隐藏.md", path: "未授权/隐藏.md", type: "file" }], scanned: 1, truncated: false });
  await assert.rejects(new KnowledgeLintService(library).run(), /已授权目录/);
});

test("预算限于 100 篇及 4 MiB，不追链接；非法 response 与源版本变化明确失败", async () => {
  const { temp, library } = await fixture();
  let reads = 0;
  library.list = async () => ({ entries: Array.from({ length: 101 }, (_, i) => ({ name: `${i}.md`, path: `公开/${i}.md`, type: "file" as const })), scanned: 101, truncated: false });
  library.read = async (relative) => { reads++; return { path: String(relative), name: "sample", content: "x".repeat(1024 * 1024), size: 1024 * 1024, modifiedAt: "2026-10-05T00:00:00Z" }; };
  let captured: unknown;
  const runner = async (payload: Parameters<typeof runLintPython>[0]) => {
    captured = payload;
    return { summary: { file_count: payload.documents.length, link_count: 0, community_count: payload.documents.length, suggestions: [], zero_backlinks: [], loose_communities: [], health_issues: [] }, markdown: "report" };
  };
  const result = await new KnowledgeLintService(library, { runner }).run();
  assert.equal(result.documentsRead, 4); assert.equal(reads, 5); assert.equal(result.truncated, true); assert.match(result.notices.join(" "), /4 MiB/);
  assert.ok(!JSON.stringify(captured).includes(path.join(temp, "vault")));
  library.read = async (relative) => ({ path: String(relative), name: "sample", content: "x", size: 1, modifiedAt: "2026-10-05T00:00:00Z" });
  assert.equal((await new KnowledgeLintService(library, { runner }).run()).documentsRead, 100);
  await assert.rejects(new KnowledgeLintService(library, { runner: async () => ({ summary: { file_count: 100 }, markdown: "bad" }) }).run(), /返回结构无效/);
  const copy = path.join(temp, "source"); await fs.mkdir(copy);
  for (const name of Object.keys(LINT_SOURCE_HASHES)) await fs.copyFile(path.join(sourceDirectory, name), path.join(copy, name));
  await fs.appendFile(path.join(copy, "graph.py"), "\n# changed");
  await assert.rejects(new KnowledgeLintService(library, { sourceDirectory: copy, runner }).run(), /版本已变化/);
  await assert.rejects(new KnowledgeLintService(library, { sourceDirectory: path.join(temp, "absent"), runner }).run(), /源码不可读取/);
});

test("真实子进程 Python 缺失、解析失败、非法 JSON 与 timeout 不返回假健康", async () => {
  const sources: Record<string, string> = {};
  for (const name of Object.keys(LINT_SOURCE_HASHES)) sources[name] = await fs.readFile(path.join(sourceDirectory, name), "utf8");
  const payload = { sources, documents: [{ path: "sample.md", content: "---\ntype: scalar\n- item\n---\n# 例", modifiedAt: "2026-10-05T00:00:00Z" }], today: "2026-10-05" };
  await assert.rejects(runLintPython(payload, ["/nonexistent/python3"]), /未找到 Python/);
  await assert.rejects(runLintPython(payload), /原检查执行失败/);
  await assert.rejects(runLintPython({ ...payload, documents: [], sources: { ...sources, "nx_compat.py": sources["nx_compat.py"] + '\nprint("invalid")\n' } }), /无效 JSON/);
  // 仅测试 runner 超时路径；此未校验测试代码不会经生产 service 的 hash 门禁。
  await assert.rejects(runLintPython({ ...payload, sources: { ...sources, "fm_compat.py": "import time\ntime.sleep(30)" } }), /巡检超时/);
});

test("巡检切换到同路径 B 库明确中止，校验后切换仍只读起始 A 库", async () => {
  const { temp, library } = await fixture();
  const original = (await library.status()).connection!;
  const other = { ...original, root: path.join(temp, "other") };
  await fs.mkdir(path.join(other.root, "公开"), { recursive: true });
  await fs.writeFile(path.join(other.root, "公开/甲.md"), "B 库独有内容");
  await fs.writeFile(path.join(other.root, "公开/乙.md"), "B 库独有内容");
  const changed = (error: unknown) => error instanceof KnowledgeLibraryError && error.code === "CONNECTION_CHANGED";
  let runnerCalled = false;
  const runner = async () => { runnerCalled = true; throw new Error("不应送入 Python"); };
  const read = library.read.bind(library);
  library.read = async (rel, expected) => { await library.register(other); return read(rel, expected); };
  await assert.rejects(new KnowledgeLintService(library, { runner }).run(), changed);
  assert.equal(runnerCalled, false);

  await library.register(original);
  const check = library.assertConnection.bind(library);
  let switchAfterCheck = false; let observed = "";
  library.assertConnection = async (expected) => { await check(expected); if (switchAfterCheck) { switchAfterCheck = false; await library.register(other); } };
  library.read = async (rel, expected) => {
    switchAfterCheck = true;
    const document = await read(rel, expected);
    observed = document.content;
    return document;
  };
  await assert.rejects(new KnowledgeLintService(library, { runner }).run(), changed);
  assert.doesNotMatch(observed, /B 库独有内容/);
  assert.match(observed, /甲的内容|TODO 处理/);
  assert.equal(runnerCalled, false);
  // 普通读取仍按当前连接访问 B 库。
  assert.equal((await read("公开/甲.md")).content, "B 库独有内容");
});

test("巡检送入 Python 前及返回结果前检测停用与移除", async () => {
  for (const revoke of ["disable", "remove"] as const) {
    for (const stage of ["before", "after"] as const) {
      const { library } = await fixture();
      const connection = (await library.status()).connection!;
      const revokeConnection = () => revoke === "disable" ? library.register({ ...connection, enabled: false }) : library.remove();
      let runnerCalled = false;
      if (stage === "before") {
        const read = library.read.bind(library); let reads = 0;
        library.read = async (rel, expected) => { const result = await read(rel, expected); if (++reads === 2) await revokeConnection(); return result; };
      }
      const runner = async (payload: Parameters<typeof runLintPython>[0]) => {
        runnerCalled = true;
        await revokeConnection();
        return { summary: { file_count: payload.documents.length, link_count: 0, community_count: 0, suggestions: [], zero_backlinks: [], loose_communities: [], health_issues: [] }, markdown: "report" };
      };
      await assert.rejects(new KnowledgeLintService(library, { runner }).run(), (error: unknown) => error instanceof KnowledgeLibraryError && error.code === "CONNECTION_CHANGED");
      assert.equal(runnerCalled, stage === "after");
    }
  }
});
