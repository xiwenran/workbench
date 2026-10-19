import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Shared with echo-hook-package.test.ts: a test source root, never production configuration.
const sourceRoot = process.env.ECHO_HOOK_TEST_SOURCE_ROOT;
const sourceFiles = [
  "scripts/obsidian_capture/capture.py",
  "scripts/obsidian_capture/types.yml",
  "scripts/obsidian_lint/graph.py",
  "scripts/obsidian_lint/fm_compat.py",
  "scripts/obsidian_lint/nx_compat.py",
];
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

test("原 capture CLI 合成 current 区：预览、确认、拒绝与精确读回", { timeout: 120_000 }, async t => {
  if (!sourceRoot) {
    t.skip("需要显式 ECHO_HOOK_TEST_SOURCE_ROOT，不使用旧快照或默认真实知识库");
    return;
  }
  const source = path.resolve(sourceRoot);
  const rootStat = await fs.lstat(source).catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!rootStat) { t.skip("显式测试源根不存在"); return; }
  assert.ok(rootStat.isDirectory() && !rootStat.isSymbolicLink(), "测试源根必须是普通目录");
  const sourceHashes: Record<string, string> = {};
  for (const relative of sourceFiles) {
    const file = path.join(source, relative);
    const stat = await fs.lstat(file).catch(error => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!stat) { t.skip(`缺少原 CLI 来源：${relative}`); return; }
    assert.ok(stat.isFile() && !stat.isSymbolicLink(), `${relative} 必须是普通文件`);
    assert.equal(await fs.realpath(file), file, `${relative} 的来源路径不得经过符号链接`);
    sourceHashes[relative] = sha256(await fs.readFile(file));
  }
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-capture-regression-")));
  const vault = path.join(root, "vault"), target = path.join(vault, "项目/xhsbj/README.md");
  await fs.mkdir(path.dirname(target), { recursive: true });
  const prefix = '# 合成项目\n外围前文 CAPTURE_OUTSIDE_BEFORE\n<!-- sync:start section="current" -->\n';
  const suffix = "<!-- sync:end -->\n外围后文 CAPTURE_OUTSIDE_AFTER\n";
  const oldContent = "旧状态 CAPTURE_OLD\n", content = `新状态 CAPTURE_NEW_${path.basename(root)}\n`;
  const before = Buffer.from(prefix + oldContent + suffix);
  // Independently constructed expected bytes, without calling CLI replacement helpers.
  const expected = Buffer.from(prefix + content + suffix);
  const reference = path.join(vault, "reference.md"), outside = path.join(root, "outside.md");
  const controls = new Map([[reference, Buffer.from("REFERENCE_UNCHANGED\n")], [outside, Buffer.from("OUTSIDE_UNCHANGED\n")]]);
  await fs.writeFile(target, before);
  for (const [file, bytes] of controls) await fs.writeFile(file, bytes);
  const contentFile = path.join(root, "content.md");
  await fs.writeFile(contentFile, content);
  const steps: { step: string; exit: number; targetSha256: string }[] = [];
  const run = async (step: string, args: string[], expectedExit: number, expectedBytes: Buffer) => {
    const result = await new Promise<{ exit: number; stdout: string; stderr: string }>((resolve, reject) => {
      execFile("python3", ["-B", path.join(source, sourceFiles[0]!), ...args], {
        cwd: root, timeout: 10_000, maxBuffer: 128 * 1024,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      }, (error, stdout, stderr) => {
        if (error && (error.killed || typeof error.code !== "number")) {
          reject(new Error(`${step}: CLI 启动、超时或输出上限失败`));
          return;
        }
        resolve({ exit: error ? Number(error.code) : 0, stdout, stderr });
      });
    });
    assert.equal(result.exit, expectedExit, `${step}: 退出码`);
    const actual = await fs.readFile(target);
    assert.ok(actual.equals(expectedBytes), `${step}: 目标精确字节`);
    for (const [file, bytes] of controls) assert.ok((await fs.readFile(file)).equals(bytes), `${step}: 对照文件保持`);
    steps.push({ step, exit: result.exit, targetSha256: sha256(actual) });
    return result;
  };
  try {
    const readArgs = ["read-current", "--file", target, "--zone", "current"];
    const readBefore = JSON.parse((await run("read-before", readArgs, 0, before)).stdout);
    assert.ok(readBefore.content === oldContent, "写入前正文精确读回");
    assert.equal(readBefore.source_sha256, sha256(before));
    const protocol = {
      route_id: "project_current_update", template_id: "project-current",
      target_file: "项目/xhsbj/README.md", allowed_anchor: "current",
      operation: "replace_zone", duplicate_policy: "replace", no_safe_route: "block",
      requires_user_confirmation: true, expected_source_sha256: readBefore.source_sha256,
    };
    const variants = {
      protocol,
      "wrong-hash": { ...protocol, expected_source_sha256: "0".repeat(64) },
      "no-consent": { ...protocol, requires_user_confirmation: false },
      "out-of-vault": { ...protocol, target_file: "../outside.md" },
    };
    for (const [name, value] of Object.entries(variants)) await fs.writeFile(path.join(root, `${name}.json`), JSON.stringify(value));
    const writeArgs = (action: string, name = "protocol", confirm = false) => [
      action, "--vault", vault, "--protocol", path.join(root, `${name}.json`), "--content-file", contentFile,
      ...(confirm ? ["--confirm"] : []),
    ];
    const preview = await run("preview", writeArgs("dry-run"), 0, before);
    assert.ok(preview.stdout.includes(`-${oldContent.trim()}`) && preview.stdout.includes(`+${content.trim()}`), "预览包含本次正文差异");
    const noConfirm = await run("no-confirm", writeArgs("write"), 0, before);
    assert.ok((noConfirm.stdout + noConfirm.stderr).includes("NOT WRITTEN"), "无确认明确不写入");
    for (const name of ["wrong-hash", "no-consent", "out-of-vault"]) await run(name, writeArgs("write", name, true), 1, before);
    await run("confirm", writeArgs("write", "protocol", true), 0, expected);
    const readAfter = JSON.parse((await run("read-after", readArgs, 0, expected)).stdout);
    assert.ok(readAfter.content === content, "写入后正文精确读回");
    assert.equal(readAfter.source_sha256, sha256(expected));
    await run("stale-confirm", writeArgs("write", "protocol", true), 1, expected);
  } finally {
    for (const relative of sourceFiles) {
      const file = path.join(source, relative), stat = await fs.lstat(file);
      assert.ok(stat.isFile() && !stat.isSymbolicLink(), `${relative}: 运行后仍为普通文件`);
      assert.equal(await fs.realpath(file), file, `${relative}: 运行后路径保持`);
      assert.equal(sha256(await fs.readFile(file)), sourceHashes[relative], `${relative}: 来源未修改`);
    }
    await fs.writeFile(path.join(root, "receipt.json"), JSON.stringify({
      sourceHashes, steps, sourceUnchanged: true,
      boundary: "原 CLI 合成路径回归；非工作台原生或宿主完整业务闭环",
    }, null, 2) + "\n");
    t.diagnostic(`${steps.length} 次 CLI 动作证据：${path.join(root, "receipt.json")}`);
  }
});
