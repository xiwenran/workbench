import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { codexChildEnv, type CodexRuntimeDescription } from "./codex-runtime.js";
import { checkSkillDependencies } from "./skill-dependency-check.js";
import type { NativeSkill } from "./conversation-types.js";

test("只核对真实程序、缺失与权限，命令字符串不执行，未知与未声明不冒充可用", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skill-dependency-"));
  const executable = path.join(root, "present");
  const blocked = path.join(root, "blocked");
  const marker = path.join(root, "should-not-exist");
  await fs.writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  await fs.writeFile(blocked, "plain", { mode: 0o600 });
  const runtime: CodexRuntimeDescription = { source: "bundled", platform: process.platform, arch: process.arch,
    executablePath: process.execPath, codexHome: path.join(root, "home"), version: "fixture" };
  const tools = [process.execPath, path.join(root, "missing"), blocked, root, `${process.execPath} --version`,
    `touch ${marker}`, `${executable};touch ${marker}`].map((command) => ({ type: "mcp", value: command, transport: "stdio", command }));
  const skill: NativeSkill = { name: "fixture", path: path.join(root, "SKILL.md"), description: "", dependencies: { tools: [
    ...tools, { type: "mcp", value: "remote", transport: "http", url: "https://example.invalid" },
    { type: "future", value: "unknown" }, { type: "mcp", value: "no-command", transport: "stdio" }
  ] } };
  const results = await checkSkillDependencies([skill, { ...skill, name: "undeclared", dependencies: undefined }], runtime);
  const checked = results[0]!.dependencyChecks!;
  assert.equal(checked[0]!.status, "program_found");
  assert.equal(checked[0]!.executablePath, process.execPath);
  assert.match(checked[0]!.reason, /尚未验证连接.*技能整体/);
  assert.deepEqual(checked.slice(1, 4).map((entry) => entry.status), ["missing", "missing", "missing"]);
  assert.match(checked[2]!.reason, /执行权限/);
  assert.ok(checked.slice(4).every((entry) => entry.status === "unverified"));
  assert.match(checked[7]!.reason, /尚未验证连接/);
  assert.deepEqual(results[1]!.dependencyChecks, []);
  await assert.rejects(fs.stat(marker), { code: "ENOENT" });
  assert.equal(skill.dependencyChecks, undefined);
  assert.deepEqual(results[0]!.dependencies, skill.dependencies);
  assert.equal((await checkSkillDependencies([skill]))[0]!.dependencyChecks![0]!.status, "unverified");
});

test("basename 使用与安装版引擎一致的 codex-path，刷新回验，不持久缓存缺失结果", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skill-dependency-path-"));
  const runtime: CodexRuntimeDescription = { source: "bundled", platform: process.platform, arch: process.arch,
    executablePath: path.join(root, "vendor", "platform", "codex"), codexHome: path.join(root, "home"), version: "fixture" };
  const firstPath = codexChildEnv(runtime).PATH!.split(path.delimiter)[0]!;
  assert.equal(firstPath, path.join(root, "vendor", "codex-path"));
  await fs.mkdir(firstPath, { recursive: true });
  const command = `fixture-program-${path.basename(root)}`;
  const skill: NativeSkill = { name: "fixture", path: path.join(root, "SKILL.md"), description: "", dependencies: {
    tools: [{ type: "mcp", value: "test", transport: "stdio", command }]
  } };
  assert.equal((await checkSkillDependencies([skill], runtime))[0]!.dependencyChecks![0]!.status, "missing");
  await fs.writeFile(path.join(firstPath, command), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const result = await checkSkillDependencies([skill, skill], runtime);
  assert.equal(result[0]!.dependencyChecks![0]!.status, "program_found");
  assert.equal(result[0]!.dependencyChecks![0]!.executablePath, path.join(firstPath, command));
  assert.deepEqual(result[0]!.dependencyChecks, result[1]!.dependencyChecks);
});
