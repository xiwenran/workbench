import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { KnowledgeCapturePlan, captureSuggestedName } from "./knowledge-capture-plan.js";
import { KnowledgeLibrary } from "./knowledge-library.js";
import { CURRENT_CAPTURE_SOURCES } from "./knowledge-current-capture.js";

async function fixture() {
  const base = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(base, "capture-plan-20261013-"));
  const vault = path.join(root, "vault"); const app = path.join(root, "app");
  await fs.mkdir(path.join(vault, "操作"), { recursive: true });
  await fs.mkdir(app);
  const candidates = Array.from({ length: 6 }, (_, index) => `操作/${index}.md`);
  for (const [index, name] of candidates.entries()) await fs.writeFile(path.join(vault, name), index === 0 ? "# SQLite\nSQLite 会话索引" : `# 文档${index}\n独立资料${index}`);
  await fs.writeFile(path.join(vault, "未选页.md"), "# SQLite\n永远不读取这份页");
  const library = new KnowledgeLibrary(app); const connection = { root: vault, allowedDirectories: ["操作"], readonly: true as const, enabled: true };
  const status = await library.register(connection);
  return { root, vault, app, candidates, library, connection: status.connection!, planner: new KnowledgeCapturePlan(app, library) };
}

test("原 CLI plan JSON 与 draft：有限候选、降级来源、完整正文、建议不授予写权限", async () => {
  const f = await fixture();
  const text = "# 终稿\n\nSQLite 会话索引。\n\n正文全文保持。";
  const preview = await f.planner.prepare(text, f.connection, { recordType: "operation", title: "工作记录", candidatePaths: f.candidates });
  assert.equal(preview.plan.record_type, "operation"); assert.equal(preview.source, "词频降级");
  assert.deepEqual(preview.candidatePaths, f.candidates);
  assert.ok(preview.plan.concepts.some(value => value.name.toLowerCase() === "sqlite" && value.source === "fallback"));
  assert.ok(preview.plan.related_pages.some(value => value.path === f.candidates[0]));
  assert.ok(preview.plan.related_pages.every(value => f.candidates.includes(value.path)));
  assert.equal(preview.suggestedDirectory, "操作"); assert.equal(preview.suggestedName, "工作记录.md");
  const draft = await f.planner.draft(preview.planId, text);
  assert.ok(draft.text.includes(text)); assert.ok(draft.text.includes("[[操作/0]]"));
  assert.equal(await fs.readFile(path.join(f.vault, "未选页.md"), "utf8"), "# SQLite\n永远不读取这份页");
  assert.equal((await fs.readdir(path.join(f.vault, "操作"))).length, 6);
  await assert.rejects(f.planner.draft(preview.planId, text + "变化"), /不匹配/);
  const outside = await f.planner.prepare(text, f.connection, { recordType: "decision", title: "合法决策", candidatePaths: [] });
  assert.equal(outside.plan.target_dir, "决策"); assert.equal(outside.suggestedDirectory, undefined);
  assert.deepEqual(outside.plan.related_pages, []);
});

test("候选授权、路径、旧更新类型、连接与候选变化均拒绝；非法标题不预填文件名", async () => {
  const f = await fixture(); const input = { recordType: "operation", title: "标题", candidatePaths: [] as string[] };
  await assert.rejects(f.planner.prepare("正文", f.connection, { ...input, candidatePaths: ["未选页.md"] }), /授权/);
  await assert.rejects(f.planner.prepare("正文", f.connection, { ...input, candidatePaths: ["操作/../未选页.md"] }));
  await assert.rejects(f.planner.prepare("正文", f.connection, { ...input, recordType: "profile" }), /支持/);
  for (const title of ["../越界", "A/B", "CON", "尾部.", "非法:名", " 空白"]) assert.equal(captureSuggestedName(title), undefined);
  const preview = await f.planner.prepare("SQLite 正文", f.connection, { ...input, candidatePaths: [f.candidates[0]!] });
  await fs.writeFile(path.join(f.vault, f.candidates[0]!), "已改动");
  await assert.rejects(f.planner.draft(preview.planId, "SQLite 正文"), /关联页已变化/);
  const fresh = await f.planner.prepare("正文", f.connection, input);
  await f.library.register({ root: f.connection.root, allowedDirectories: f.connection.allowedDirectories, readonly: true, enabled: false });
  await assert.rejects(f.planner.draft(fresh.planId, "正文"), /连接已切换|授权已撤销/);
});

test("固定原 CLI 来源变化拒绝，不使用未核验来源", async () => {
  const f = await fixture(); const source = path.join(f.root, "source");
  for (const name of Object.keys(CURRENT_CAPTURE_SOURCES)) { const file = path.join(source, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.copyFile(path.join(os.homedir(), "Echo", name), file); }
  const planner = new KnowledgeCapturePlan(f.app, f.library, source);
  const preview = await planner.prepare("正文", f.connection, { recordType: "operation", title: "来源", candidatePaths: [] });
  await fs.appendFile(path.join(source, "scripts/obsidian_capture/capture.py"), "\n# changed\n");
  await assert.rejects(planner.draft(preview.planId, "正文"), /来源版本已变化/);
});

test("预览消费取消与失败回收，仅清理本服务所有目录", async () => {
  const f = await fixture();
  const input = { recordType: "operation", title: "记录", candidatePaths: [] as string[] };
  for (let index = 0; index < 3; index++) {
    const preview = await f.planner.prepare("完整正文", f.connection, input);
    await f.planner.draft(preview.planId, "完整正文");
    await f.planner.release(preview.planId);
    assert.equal((await fs.readdir(f.app)).filter(name => name.startsWith("capture-plan-")).length, 0);
  }
  // 原 CLI 返回的方案目录不存在，校验拒绝后释放已建立镜像。
  const listing = f.library.list.bind(f.library);
  f.library.list = async () => { throw new Error("合成失败"); };
  await assert.rejects(f.planner.prepare("正文", f.connection, input), /合成失败/);
  assert.equal((await fs.readdir(f.app)).filter(name => name.startsWith("capture-plan-")).length, 0);
  f.library.list = listing;
  await f.planner.prepare("正文", f.connection, input);
  await f.planner.close();
  assert.equal((await fs.readdir(f.app)).filter(name => name.startsWith("capture-plan-")).length, 0);
});

test("capture 原CLI接收已确认概念而不重抽；空概念降级，客户端来源字段拒绝", async () => {
  const f = await fixture(); const text = "SQLite 正文完整保留。";
  const base = { recordType: "method", title: "确认记录", candidatePaths: [] as string[] };
  const supplied = [{ name: "人工修订", reason: "确认后的语义" }];
  const preview = await f.planner.prepare(text, f.connection, { ...base, concepts: supplied });
  assert.deepEqual(preview.plan.concepts, [{ ...supplied[0], source: "model" }]);
  assert.equal(preview.source, "确认概念");
  assert.ok((await f.planner.draft(preview.planId, text)).text.includes("核心概念：人工修订"));
  await f.planner.release(preview.planId);
  const fallback = await f.planner.prepare(text, f.connection, { ...base, concepts: [] }); assert.equal(fallback.source, "词频降级"); await f.planner.release(fallback.planId);
  await assert.rejects(f.planner.prepare(text, f.connection, { ...base, concepts: [{ ...supplied[0], source: "model" }] as unknown as typeof supplied }), /概念/);
});
