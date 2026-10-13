import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { CURRENT_CAPTURE_SOURCES, KnowledgeCurrentCapture } from "./knowledge-current-capture.js";

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "current-capture-")));
  const source = path.join(root, "source"); const app = path.join(root, "app");
  for (const relative of Object.keys(CURRENT_CAPTURE_SOURCES)) {
    const target = path.join(source, relative); await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.join(os.homedir(), "Echo", relative), target);
  }
  return { root, source, app, runner: new KnowledgeCurrentCapture(app, source) };
}

test("current 原 CLI 执行单页镜像：完整替换、区外字节、CRLF/无末换行与围栏示例保留", async () => {
  const f = await fixture();
  for (const newline of ["\n", "\r\n"]) {
    const before = `# 外文${newline}\`\`\`md${newline}<!-- sync:start section="current" -->${newline}示例${newline}<!-- sync:end -->${newline}\`\`\`${newline}<!-- sync:start section="current" -->${newline}旧状态${newline}<!-- sync:end -->${newline}后文无末换行`;
    const value = await f.runner.preview(Buffer.from(before), "  新状态\n下一步  ", "页.md");
    const expected = before.replace(`旧状态${newline}`, `新状态\n下一步${newline}`);
    assert.equal(value.output.toString(), expected); assert.match(value.diff, /-旧状态/); assert.match(value.diff, /\+新状态/);
    assert.equal(await fs.readFile(path.join(value.root, "backup-before.md"), "utf8"), before);
    assert.deepEqual(await fs.readdir(path.join(value.root, "mirror")), ["页.md"]);
    const targetDir = path.join(f.root, `target-${newline.length}`); await fs.mkdir(targetDir); const target = path.join(targetDir, "页.md"); await fs.writeFile(target, before);
    let guarded = false; await f.runner.confirm(value, targetDir, async () => { guarded = true; }); assert.equal(guarded, true);
    assert.equal(await fs.readFile(target, "utf8"), expected);
    assert.deepEqual(await fs.readdir(path.join(value.root, "scripts/obsidian_capture")), ["capture.py", "types.yml"]);
  }
});

test("current 原 CLI 拒绝缺失/重复/畸形区及依赖/来源漂移，副本协议和稿件漂移拒绝确认", async () => {
  const f = await fixture(); const zone = '<!-- sync:start section="current" -->\n旧\n<!-- sync:end -->';
  for (const text of ["无区", zone + "\n" + zone, '<!-- sync:start section="current" -->\n未闭合', '<!-- sync:start section=current -->\n旧\n<!-- sync:end -->']) await assert.rejects(f.runner.preview(Buffer.from(text), "新", "页.md"));
  await assert.rejects(new KnowledgeCurrentCapture(f.app, f.source, ["/no-python-fixture"]).preview(Buffer.from(zone), "新", "页.md"), /Python 3.10/);
  for (const file of ["protocol.json", "content.md", "backup-before.md", "scripts/obsidian_capture/capture.py"]) {
    const value = await f.runner.preview(Buffer.from(zone), "新", "页.md");
    await fs.appendFile(path.join(value.root, file), "changed"); let invoked = false;
    await assert.rejects(f.runner.confirm(value, f.root, async () => { invoked = true; })); assert.equal(invoked, false);
  }
  const value = await f.runner.preview(Buffer.from(zone), "新", "页.md");
  await fs.appendFile(path.join(f.source, "scripts/obsidian_capture/types.yml"), "changed");
  await assert.rejects(f.runner.assertCase(value), /原版本已变化/);
});

test("current 原 CLI 执行拒绝不自动重试，原文副本保留", async () => {
  const f = await fixture(); const before = '<!-- sync:start section="current" -->\n旧\n<!-- sync:end -->';
  const value = await f.runner.preview(Buffer.from(before), "新", "页.md");
  const target = path.join(f.root, "页.md"); await fs.writeFile(target, before + "外部修改");
  await assert.rejects(f.runner.confirm(value, f.root, async () => undefined), error => !!error && typeof error === "object" && (error as { attempted: boolean }).attempted === true);
  assert.equal(await fs.readFile(target, "utf8"), before + "外部修改");
  assert.equal(await fs.readFile(path.join(value.root, "backup-before.md"), "utf8"), before);
});
