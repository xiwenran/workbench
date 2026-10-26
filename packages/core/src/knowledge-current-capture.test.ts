import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawnSync } from 'node:child_process';
import { CURRENT_CAPTURE_SOURCES, KnowledgeCurrentCapture, captureSectionAnchors, WINDOWS_CAPTURE_COMPUTE } from "./knowledge-current-capture.js";

test('Windows 镜像适配调用冻结原计算：与CLI输出字节相同，原摘要变化仍拒绝', async () => {
  const f = await fixture(), original = Buffer.from('# 页\r\n<!-- sync:start section="current" -->\r\n旧\r\n<!-- sync:end -->\r\n尾文');
  const value = await f.runner.preview(original, '新状态', '页.md'); const mirror = path.join(value.root, 'mirror'), target = path.join(mirror, '页.md');
  const args = ['-I', '-B', '-X', 'utf8', '-c', WINDOWS_CAPTURE_COMPUTE, path.join(value.root, 'scripts/obsidian_capture/capture.py'), 'write', '--vault', mirror, '--protocol', path.join(value.root, 'protocol.json'), '--content-file', path.join(value.root, 'content.md')];
  await fs.writeFile(target, original);
  const result = spawnSync(value.python, args, { encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await fs.readFile(target), value.output);
  await fs.writeFile(target, original.toString() + '外部修改');
  const rejected = spawnSync(value.python, args, { encoding: 'utf8' }); assert.notEqual(rejected.status, 0); assert.match(rejected.stdout, /expected_source_sha256/);
  assert.equal(await fs.readFile(target, 'utf8'), original.toString() + '外部修改');
});

test("章节追加沿原 CLI 插在章节末尾，并真实呈现 CRLF 重新序列化与完整最终字节", async () => {
  const f = await fixture();
  const before = "# 页\r\n## 踩坑\r\n旧经验\r\n### 子节\r\n原内容\r\n## 下一节\r\n尾文\r\n";
  const p = await f.runner.previewSection(Buffer.from(before), "新增经验", "页.md", "pitfall", "## 踩坑");
  const expected = "# 页\n## 踩坑\n旧经验\n### 子节\n原内容\n\n新增经验\n## 下一节\n尾文\n";
  assert.deepEqual(p.output, Buffer.from(expected)); assert.match(p.diff, /\+新增经验/);
  const protocol = JSON.parse(await fs.readFile(path.join(p.root, "protocol.json"), "utf8"));
  assert.equal(protocol.operation, "append"); assert.equal(protocol.duplicate_policy, "block"); assert.equal(protocol.no_safe_route, "block"); assert.equal(protocol.requires_user_confirmation, true);
  await fs.writeFile(path.join(f.root, "页.md"), before); await f.runner.confirm(p, f.root, async () => undefined);
  assert.deepEqual(await fs.readFile(path.join(f.root, "页.md")), p.output);
  await assert.rejects(f.runner.previewSection(Buffer.from(before), "旧经验", "页.md", "pitfall", "## 踩坑"), /重复内容/);
});

test("章节定位拒绝缺失、重复、围栏示例、前置信息及原 CLI 无法安全判断的章节边界", async () => {
  const f = await fixture();
  for (const text of ["# 页", "## 经验\n旧\n## 经验\n重复", "```md\n## 经验\n```", "---\n## 经验\n---\n正文", "## 经验\n```\n## 伪节\n```\n## 下一节"]) {
    await assert.rejects(f.runner.previewSection(Buffer.from(text), "新增", "页.md", "pitfall", "## 经验"));
  }
  assert.deepEqual(captureSectionAnchors("## 唯一\n旧\n## 重复\n## 重复"), ["## 唯一"]);
});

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
