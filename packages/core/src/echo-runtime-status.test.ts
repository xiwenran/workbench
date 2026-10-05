import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EchoRuntimeStatusService } from "./echo-runtime-status.js";

test("执行检查只调用原生 hooks/list，投影白名单，未知信任可见", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "echo-hooks-"));
  const calls: unknown[] = [];
  const service = new EchoRuntimeStatusService({ async request<T>(method: string, params: object) {
    calls.push({ method, params });
    return { data: [{ cwd, hooks: [{ eventName: "preToolUse", source: "project", sourcePath: path.join(cwd, "hooks.json"), enabled: false, isManaged: false, currentHash: "hash", trustStatus: "futureTrust", command: "private-command", env: { TOKEN: "private-token" }, extra: "discard" }], errors: [{ path: cwd, message: "配置解析失败", command: "discard" }], warnings: ["版本变化"], env: "discard" }] } as T;
  } });
  assert.deepEqual(calls, []);
  const result = await service.inspect(cwd);
  assert.deepEqual(calls, [{ method: "hooks/list", params: { cwds: [cwd] } }]);
  assert.equal(result.hooks[0]!.trustStatus, "unknown");
  assert.equal(result.hooks[0]!.enabled, false);
  assert.deepEqual(result.errors, [{ path: cwd, message: "配置解析失败" }]);
  assert.deepEqual(result.warnings, ["版本变化"]);
  assert.doesNotMatch(JSON.stringify(result), /command|env|private-token|discard/);
});

test("执行检查无引擎、路径无效、响应损坏或查询失败均显式报错，空列表保持真实", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "echo-hooks-empty-"));
  await assert.rejects(new EchoRuntimeStatusService().inspect(cwd), { code: "MANAGED_CODEX_REQUIRED" });
  const response = (raw: unknown) => new EchoRuntimeStatusService({ async request<T>() { return raw as T; } });
  await assert.rejects(response({}).inspect("relative"), { code: "INVALID_CWD" });
  await assert.rejects(response({}).inspect(path.join(cwd, "missing")), { code: "CWD_UNAVAILABLE" });
  for (const raw of [{}, { data: [] }, { data: [{ cwd: "/wrong", hooks: [], errors: [], warnings: [] }] }, { data: [{ cwd, hooks: [], errors: null, warnings: [] }] }, { data: [{ cwd, hooks: [{ eventName: "stop" }], errors: [], warnings: [] }] }]) {
    await assert.rejects(response(raw).inspect(cwd), { code: "INVALID_HOOKS_RESPONSE" });
  }
  assert.deepEqual(await response({ data: [{ cwd, hooks: [], errors: [], warnings: [] }] }).inspect(cwd), { cwd, hooks: [], errors: [], warnings: [] });
  await assert.rejects(new EchoRuntimeStatusService({ async request() { throw new Error("command: private"); } }).inspect(cwd), (error: unknown) => {
    assert.equal((error as { code: string }).code, "HOOKS_REQUEST_FAILED");
    assert.doesNotMatch((error as Error).message, /private/); return true;
  });
});
