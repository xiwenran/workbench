import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EchoContentPipeline, ECHO_PIPELINE_COMMANDS, verifyEchoPipelineResources } from "./echo-content-pipeline.js";
const root = fileURLToPath(new URL("../../../resources/echo-pipeline-sources", import.meta.url));
// Production injects the bundled interpreter. This focused test supplies its interpreter explicitly.
const python = process.env.ECHO_PIPELINE_TEST_PYTHON;
test("frozen pipeline exposes all 22 commands and verifies its independent resource pin", async () => {
  assert.equal(ECHO_PIPELINE_COMMANDS.length, 22); assert.equal(new Set(ECHO_PIPELINE_COMMANDS).size, 22);
  await verifyEchoPipelineResources(root);
  const commands = JSON.parse(await fs.readFile(path.join(root, "commands.json"), "utf8"));
  assert.deepEqual(Object.keys(commands).sort(), [...ECHO_PIPELINE_COMMANDS].sort());
});
test("pipeline rejects model confirmation before spawning or authorizing a library", async () => {
  const service = new EchoContentPipeline(root, python ?? null, { status: async () => { throw new Error("should not load"); }, assertConnection: async () => {} });
  for (const key of ["apply", "confirmed", "vault", "out", "cwd"]) await assert.rejects(service.execute(path.dirname(root), { command: "topic-flow", parameters: { [key]: true } }), /模型不能/);
});
test("retrieval scopes reads to current library authorization and returns source SHA", { skip: !python }, async () => {
  const fixture = await fs.mkdtemp(path.join(path.dirname(root), ".pipeline-test-")), vault = path.join(fixture, "vault"), project = path.join(fixture, "project");
  await fs.mkdir(path.join(vault, "资料页"), { recursive: true }); await fs.mkdir(path.join(vault, "私密")); await fs.mkdir(project);
  await fs.writeFile(path.join(vault, "资料页", "案例.md"), "---\nobsidian_layer: note\ntitle: 真实案例\n---\n真实案例证据。");
  await fs.writeFile(path.join(vault, "私密", "秘密.md"), "真实案例 SECRET_SENTINEL");
  const connection = { root: vault, allowedDirectories: ["资料页"], enabled: true, readonly: true, id: "library-test", authorizationRevision: "r1", activationNonce: "n1" };
  let assertions = 0;
  const library = { status: async () => ({ connection, configured: true, health: { ok: true } }), assertConnection: async () => { assertions++; } } as unknown as ConstructorParameters<typeof EchoContentPipeline>[2];
  const service = new EchoContentPipeline(root, python!, library);
  const result = await service.execute(project, { command: "retrieve", parameters: { query: "真实案例" } });
  assert.equal(result.writes, false); assert.equal(result.libraryId, "library-test"); assert.equal(assertions, 2);
  assert.ok(result.output?.includes("资料页/案例.md")); assert.ok(!result.output?.includes("SECRET_SENTINEL"));
  assert.ok(result.sources?.some(s => s.path === "资料页/案例.md" && /^[a-f0-9]{64}$/.test(s.sha256)));
});
test("native bridge command is executable in an old chat and invalidates after registry change", { skip: !python || process.platform === "win32" }, async () => {
  const { execFile } = await import("node:child_process"); const { promisify } = await import("node:util");
  const execute = promisify(execFile);
  const fixture = await fs.mkdtemp(path.join(path.dirname(root), ".pipeline-native-")), vault = path.join(fixture, "vault's"), project = path.join(fixture, "project's");
  await fs.mkdir(path.join(vault, "资料页"), { recursive: true }); await fs.mkdir(project);
  await fs.writeFile(path.join(vault, "资料页", "案例.md"), "---\nobsidian_layer: note\ntitle: 原生案例\n---\n原生案例证据。");
  const connection = { root: vault, allowedDirectories: ["资料页"], enabled: true, readonly: true, id: "library-native", authorizationRevision: "r1", activationNonce: "n1" };
  const registry = path.join(fixture, "knowledge-library.json");
  await fs.writeFile(registry, JSON.stringify({ version: 2, activeId: connection.id, activationNonce: connection.activationNonce, libraries: [connection] }));
  const library = { status: async () => ({ connection, health: { ok: true } }), assertConnection: async () => {} } as unknown as ConstructorParameters<typeof EchoContentPipeline>[2];
  const service = new EchoContentPipeline(root, python!, library, async () => {}, registry);
  const context = await service.context(project, "本人输入不可进入命令代码 $() `abc`'");
  assert.ok(!context.includes("本人输入不可进入命令代码"));
  const command = context.split("\n").at(-1)!;
  assert.ok(command.includes("--bound-context"));
  const request = JSON.stringify({ command: "retrieve", parameters: { query: "原生案例" } });
  const shell = `${command} '${request}'`;
  const result = JSON.parse((await execute("/bin/sh", ["-c", shell])).stdout);
  assert.equal(result.writes, false); assert.match(result.output, /资料页\/案例.md/); assert.match(result.authorizationSha256, /^[a-f0-9]{64}$/);
  await fs.writeFile(registry, JSON.stringify({ version: 2, activeId: "another-library", activationNonce: "n2", libraries: [connection] }));
  await assert.rejects(execute("/bin/sh", ["-c", shell]), /authorization changed/);
});
