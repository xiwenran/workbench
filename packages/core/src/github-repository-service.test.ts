import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GitHubRepositoryService } from "./github-repository-service.js";
import type { ShellInvocation, ProcessResult } from "./system-shell.js";

const repository = { id: 7, name: "sample", fullName: "sample-owner/sample", description: null, visibility: "private" };
const localProjects = [{ id: "content:one", name: "样本", path: "/registered/content", kind: "content" as const }];
const ok = (value: unknown): ProcessResult => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
async function fixture(execute: (input: ShellInvocation) => Promise<ProcessResult>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "github-backend-"));
  return { root, service: new GitHubRepositoryService(root, { execute, executable: "/fixture/gh", listLocalProjects: async () => localProjects }) };
}
test("GitHub 固定命令、页码边界与最小metadata；无Git读写或凭据URL", async () => {
  const calls: ShellInvocation[] = [];
  const syntheticCredentialUrl = new URL("https://other.invalid/repository");
  syntheticCredentialUrl.username = "fixture-user";
  syntheticCredentialUrl.password = "fixture-password";
  const { service } = await fixture(async (input) => { calls.push(input); return ok([{ ...repository, url: syntheticCredentialUrl.toString(), token: "do-not-forward" }]); });
  const result = await service.repositories("1");
  assert.deepEqual(result, { repositories: [{ ...repository, url: "https://github.com/sample-owner/sample" }], page: 1, nextPage: null });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].executable, "/fixture/gh");
  assert.deepEqual(calls[0].args?.slice(0, 6), ["api", "--hostname", "github.com", "--method", "GET", "user/repos?per_page=30&page=1&sort=updated"]);
  assert.equal(calls[0].cmd, "");
  assert.equal(calls[0].cwd, undefined);
  for (const page of ["0", "101", "1&url=evil", "1.0", "01", 1, null]) await assert.rejects(service.repositories(page), { code: "INVALID_PAGE" });
  assert.equal(calls.length, 1);
  await service.dispose();
});
test("状态仅版本，不请求登录；缺CLI与错误状态明确", async () => {
  const calls: string[][] = [];
  const { service } = await fixture(async (input) => { calls.push(input.args!); return { status: 0, stdout: "gh version 2.88.1 (fixture)", stderr: "" }; });
  assert.deepEqual(await service.status(), { available: true, version: "2.88.1", authentication: "unknown" });
  assert.deepEqual(calls, [["--version"]]);
  const missing = await fixture(async () => { throw Object.assign(new Error("private error"), { code: "ENOENT" }); });
  assert.deepEqual(await missing.service.status(), { available: false, version: null, authentication: "unknown" });
  await assert.rejects(missing.service.repositories(), { code: "CLI_NOT_FOUND" });
  await service.dispose(); await missing.service.dispose();
});
test("认证/权限/网络/JSON错误不能伪造成功空仓库且原文不回显", async () => {
  for (const [stderr, code] of [["HTTP 401 secret-token", "AUTH_REQUIRED"], ["HTTP 403 secret-token", "PERMISSION_DENIED"], ["connection refused secret-token", "GITHUB_NETWORK_ERROR"]]) {
    const { service } = await fixture(async () => ({ status: 1, stdout: "private-stdout", stderr }));
    await assert.rejects(service.repositories(), (error: any) => error.code === code && !error.message.includes("secret-token") && !error.message.includes("private-stdout"));
    await service.dispose();
  }
  for (const stdout of ["not-json secret-token", "{}", JSON.stringify([{ ...repository, fullName: "evil/../path" }]), JSON.stringify([{ ...repository, id: "7" }])]) {
    const { service } = await fixture(async () => ({ status: 0, stdout, stderr: "" }));
    await assert.rejects(service.repositories(), { code: "GITHUB_INVALID_RESPONSE" }); await service.dispose();
  }
});
test("分页上限100、每页30；明确正常空页", async () => {
  const { service } = await fixture(async () => ok(Array.from({ length: 30 }, (_, id) => ({ ...repository, id: id + 1 }))));
  assert.equal((await service.repositories("99")).nextPage, 100);
  assert.equal((await service.repositories("100")).nextPage, null);
  const empty = await fixture(async () => ok([]));
  assert.deepEqual((await empty.service.repositories()).repositories, []);
  await service.dispose(); await empty.service.dispose();
});
test("显式关联仅允许登记项目及已读取仓库；重开保留，未改本地目录", async () => {
  let shellCalls = 0;
  const { root, service } = await fixture(async () => { shellCalls++; return ok([repository]); });
  const mapping = { localProjectId: "content:one", repositoryId: 7, fullName: repository.fullName };
  await assert.rejects(service.putMapping(mapping), { code: "INVALID_MAPPING" });
  await service.repositories();
  await assert.rejects(service.putMapping({ ...mapping, localProjectId: "/unregistered/path" }), { code: "UNREGISTERED_PROJECT" });
  await assert.rejects(service.putMapping({ ...mapping, url: "https://credential@evil.invalid" }), { code: "INVALID_MAPPING" });
  await assert.rejects(service.putMapping({ ...mapping, fullName: "other/repo" }), { code: "INVALID_MAPPING" });
  const saved = await service.putMapping(mapping);
  assert.equal(saved.mappings[0].url, "https://github.com/sample-owner/sample");
  assert.equal(shellCalls, 1);
  assert.deepEqual(await fs.readdir(root), ["github-mappings.json"]);
  await service.dispose();
  const reopened = new GitHubRepositoryService(root, { execute: async () => { throw new Error("不应请求远端"); }, listLocalProjects: async () => localProjects });
  assert.deepEqual(await reopened.getMappings(), saved);
  await reopened.dispose();
});
test("损坏存储明确失败，不能当作空映射", async () => {
  const { root, service } = await fixture(async () => ok([]));
  await fs.writeFile(path.join(root, "github-mappings.json"), "invalid");
  await assert.rejects(service.getMappings(), { code: "GITHUB_STORAGE_ERROR" });
  await service.dispose();
});
test("真实system-shell仅执行tmp中的合成gh；实际argv保持固定且关闭进程", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "github-shell-fixture-"));
  const executable = path.join(root, "fixture-gh");
  const argsFile = path.join(root, "args.json");
  await fs.writeFile(executable, `#!${process.execPath}\nimport fs from 'node:fs';\nconst args = process.argv.slice(2);\nfs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(args));\nprocess.stdout.write(args[0] === '--version' ? 'gh version 2.88.1' : ${JSON.stringify(JSON.stringify([repository]))});\n`, { mode: 0o700 });
  const service = new GitHubRepositoryService(path.join(root, "data"), { executable, listLocalProjects: async () => localProjects });
  assert.equal((await service.status()).authentication, "unknown");
  assert.equal((await service.repositories("2")).repositories[0].id, 7);
  const args = JSON.parse(await fs.readFile(argsFile, "utf8"));
  assert.deepEqual(args.slice(0, 6), ["api", "--hostname", "github.com", "--method", "GET", "user/repos?per_page=30&page=2&sort=updated"]);
  assert.equal(args[6], "--jq");
  await service.dispose();
});
