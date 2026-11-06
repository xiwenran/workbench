import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LarkConnectionService, larkCliProcessEnv, parseLarkAuthStatus } from "./lark-connection-service.js";

test("本地认证状态投影保留已验证状态，未知值不误报 ready，不暴露身份", () => {
  assert.deepEqual(parseLarkAuthStatus(JSON.stringify({ tokenStatus: "needs_refresh", scope: "search:docs:read docx:document:readonly", userName: "private", appId: "private" })), { userAuthState: "needsRefresh", scopes: ["search:docs:read", "docx:document:readonly"] });
  assert.deepEqual(parseLarkAuthStatus(JSON.stringify({ identity: "user", tokenStatus: "valid", scope: "search:docs:read docx:document:readonly", userName: "private", userOpenId: "private" })), { userAuthState: "ready", scopes: ["search:docs:read", "docx:document:readonly"] });
  assert.equal(parseLarkAuthStatus('{"identity":"bot","tokenStatus":"valid"}').userAuthState, "unknown");
  assert.equal(parseLarkAuthStatus('{"tokenStatus":"valid"}').userAuthState, "unknown");
  assert.equal(parseLarkAuthStatus(JSON.stringify({ identity: "bot", note: "Run auth login to authorize user" })).userAuthState, "needsAuthorization");
  assert.equal(parseLarkAuthStatus('{"tokenStatus":"invented"}').userAuthState, "unknown");
  assert.deepEqual(parseLarkAuthStatus('{"identity":"bot","tokenStatus":"invented","note":"Run auth login"}'), { userAuthState: "unknown", scopes: [], error: "飞书用户认证状态尚未确认" });
  assert.throws(() => parseLarkAuthStatus('{"scope":["private"]}'), /无法识别/);
  assert.throws(() => parseLarkAuthStatus("private diagnostic"), /无法识别/);
});
test("默认空目标不运行 CLI；保存和重开仅本地元数据，URL 严格验证", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lark-targets-"));
  let calls = 0;
  const service = new LarkConnectionService(root, { execute: async () => { calls++; throw new Error("unexpected"); } });
  assert.deepEqual(await service.getTargets(), { targets: [] }); assert.equal(calls, 0);
  const syntheticCredentialUrl = new URL("https://a.feishu.cn/docx/a");
  syntheticCredentialUrl.username = "fixture-user";
  syntheticCredentialUrl.password = "fixture-password";
  for (const url of ["javascript:alert(1)", "https://evil.invalid/docx/a", "https://feishu.cn.evil.invalid/docx/a", syntheticCredentialUrl.toString(), "http://a.feishu.cn/docx/a", "https://a.feishu.cn/auth/a", "https://a.feishu.cn/drive/folder/a/x", "https://a.feishu.cn:444/docx/a", "https://a.feishu.cn/docx/a%2fb"]) await assert.rejects(service.putTarget({ name: "目标", url }), /链接/);
  const saved = await service.putTarget({ name: " 文件夹 ", url: "https://a.feishu.cn/drive/folder/fixture?tracking=1#part" });
  assert.equal(saved.targets[0].kind, "folder"); assert.equal(saved.targets[0].url, "https://a.feishu.cn/drive/folder/fixture");
  await service.putTarget({ id: saved.targets[0].id, name: "文档", url: "https://a.larksuite.com/docx/fixture" });
  const reopened = new LarkConnectionService(root);
  const loaded = await reopened.getTargets(); assert.equal(loaded.targets.length, 1); assert.equal(loaded.targets[0].name, "文档"); assert.equal(calls, 0);
  await assert.rejects(service.putTarget({ id: "00000000-0000-0000-0000-000000000000", name: "未知", url: "https://a.feishu.cn/wiki/fixture" }), /不存在/);
  await service.dispose(); await reopened.dispose();
});
test("状态检查固定 CLI 参数／执行上限，失败只返回安全错误", async () => {
  const service = new LarkConnectionService("/unused", { execute: async (input) => {
    assert.equal(input.executable, "/opt/homebrew/bin/lark-cli"); assert.equal(input.timeoutMs, 5000); assert.equal(input.maxBuffer, 65536); assert.equal(input.cmd, "");
    assert.match(String(input.env?.PATH ?? ""), /\/opt\/homebrew\/bin/);
    if (input.args?.[0] === "--version") return { status: 0, stdout: "lark-cli 1.0.0", stderr: "" };
    assert.deepEqual(input.args, ["auth", "status"]);
    return { status: 1, stdout: "private stdout", stderr: "secret stderr" };
  } });
  await assert.rejects(service.status(), (error: Error) => /认证状态检查失败/.test(error.message) && !/private|secret/.test(error.message)); await service.dispose();
});
test("GUI 精简 PATH 时仍补上 Homebrew node 目录", () => {
  const env = larkCliProcessEnv({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: "/tmp" });
  assert.match(String(env.PATH), /^\/opt\/homebrew\/bin:/);
  assert.match(String(env.PATH), /:\/usr\/local\/bin:/);
  assert.match(String(env.PATH), /:\/usr\/bin:/);
});
test("实际受控子进程的超时／输出超限被显式拒绝", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lark-cli-fixture-"));
  const fixture = path.join(root, "lark-cli");
  await fs.writeFile(fixture, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.0.0"; else node -e \'process.stdout.write("x".repeat(70000))\'; fi\n', { mode: 0o700 });
  const service = new LarkConnectionService(root, { executable: fixture });
  await assert.rejects(service.status(), /超出限制/); await service.dispose();
  await fs.writeFile(fixture, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.0.0"; else sleep 30; fi\n', { mode: 0o700 });
  const timeout = new LarkConnectionService(root, { executable: fixture });
  await assert.rejects(timeout.status(), /超时/); await timeout.dispose();
});
