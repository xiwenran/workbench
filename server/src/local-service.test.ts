import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { echoAdapterSourcePath, startLocalService } from "./local-service.js";
import { defaultAppDataDir, localServiceOptionsFromEnvironment } from "./service-options.js";
import { stopOwnedProcess } from "../../packages/core/src/owned-process.js";

test("资料收件接线真实本地服务隔离初始化、鉴权及项目结果列表重开，不启动模型", async () => {
  const parent = path.resolve(".tmp/knowledge-intake-20261009/conversation");
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, "localservice-"));
  const options = { applicationRoot: root, webRoot: path.join(root, "web"), appDataDir: path.join(root, "app"), projectsRoot: path.join(root, "projects"), port: 0 };
  await fs.mkdir(options.webRoot); await fs.writeFile(path.join(options.webRoot, "index.html"), "<h1>资料收件隔离验收</h1>");
  const first = await startLocalService(options); let second: Awaited<ReturnType<typeof startLocalService>> | undefined;
  try {
    assert.equal((await fetch(`${first.origin}/api/knowledge/intake/list?projectId=unknown`)).status, 401);
    const headers = { "x-tuyan-session": first.sessionToken, "content-type": "application/json" };
    assert.equal((await fetch(`${first.origin}/api/knowledge/intake/save`, { method: "POST", headers: { ...headers, origin: "https://other.test" }, body: "{}" })).status, 403);
    assert.equal((await fetch(`${first.origin}/api/knowledge/intake/save`, { method: "POST", headers, body: JSON.stringify({ draftMarkdown: "客户端替代草稿" }) })).status, 400);
    const response = await fetch(`${first.origin}/api/projects`, { method: "POST", headers, body: JSON.stringify({ name: "资料收件隔离项目" }) });
    assert.equal(response.status, 201);
    const { project } = await response.json() as { project: { id: string } };
    assert.equal((await fetch(`${first.origin}/api/knowledge/intake/list?projectId=${project.id}`, { headers })).status, 200);
    await first.stop(); second = await startLocalService(options);
    assert.equal((await fetch(`${second.origin}/api/knowledge/intake/list?projectId=${project.id}`, { headers: { "x-tuyan-session": second.sessionToken } })).status, 200);
  } finally { await first.stop(); await second?.stop(); }
});

test("本地服务随机端口、nonce、持久化与重启停止均在独立临时目录运行", async () => {
  const tempRoot = path.resolve(".tmp");
  await fs.mkdir(tempRoot, { recursive: true });
  const dir = await fs.mkdtemp(path.join(tempRoot, "desktop-service-"));
  const options = {
    applicationRoot: dir, webRoot: path.join(dir, "web"),
    appDataDir: path.join(dir, "data"), projectsRoot: path.join(dir, "projects"), port: 0
  };
  await fs.mkdir(options.webRoot);
  await fs.writeFile(path.join(options.webRoot, "index.html"), "<h1>隔离资源</h1>");
  const first = await startLocalService(options);
  let second: Awaited<ReturnType<typeof startLocalService>> | undefined;
  try {
    assert.ok(first.port > 0);
    assert.equal((await fetch(`${first.origin}/health`)).status, 200);
    assert.match(await (await fetch(first.origin)).text(), /隔离资源/);
    assert.equal((await fetch(`${first.origin}/api/conversations/preferences`)).status, 401);
    assert.equal((await fetch(`${first.origin}/api/echo/hooks/status`, { headers: { "x-tuyan-session": first.sessionToken } })).status, 503);
    assert.equal((await fetch(`${first.origin}/api/conversations/preferences`, { headers: { "x-tuyan-session": "wrong" } })).status, 401);
    assert.equal((await fetch(`${first.origin}/api/conversations/preferences`, {
      headers: { cookie: `tuyan_session_${first.port}=${first.sessionToken}` }
    })).status, 200);
    assert.equal((await fetch(`${first.origin}/api/conversations/preferences`, {
      headers: { "x-tuyan-session": first.sessionToken, origin: "http://untrusted.example" }
    })).status, 403);
    const created = await fetch(`${first.origin}/api/projects`, {
      method: "POST", headers: { "content-type": "application/json", "x-tuyan-session": first.sessionToken }, body: JSON.stringify({ name: "桌面隔离测试" })
    });
    assert.equal(created.status, 201);
    const { project } = await created.json() as { project: { id: string; path: string } };
    assert.ok(project.path.startsWith(options.projectsRoot + path.sep));
    await first.stop();
    await assert.rejects(fetch(`${first.origin}/health`));
    // 复用同一端口与数据目录证明监听和 SQLite 资源已释放。
    second = await startLocalService({ ...options, port: first.port });
    assert.notEqual(second.sessionToken, first.sessionToken);
    assert.equal((await fetch(`${second.origin}/api/projects/${project.id}/artifacts`, { headers: { "x-tuyan-session": second.sessionToken } })).status, 200);
    await second.stop();
    await second.stop();
    await assert.rejects(fetch(`${second.origin}/health`));
  } finally {
    await first.stop();
    await second?.stop();
  }
});

test("Echo适配器使用模块或桌面固定绝对路径，与工作目录无关", async () => {
  const development = echoAdapterSourcePath();
  assert.equal(path.isAbsolute(development), true);
  assert.equal(path.basename(development), "echo-hook-runner.py");
  assert.equal((await fs.stat(development)).isFile(), true);
  assert.equal(echoAdapterSourcePath("/fixture/app/resources"), "/fixture/app/resources/echo/echo-hook-runner.py");
  assert.doesNotMatch(development, /\.tmp/);
});

test("桌面模式资源缺项时报错，Mac 原目录与 Windows 标准目录只做纯路径计算", () => {
  assert.throws(() => localServiceOptionsFromEnvironment({ CONTENT_WORKBENCH_DESKTOP: "1" }), /缺少/);
  assert.equal(defaultAppDataDir("darwin", "/fake-home", {}), path.join("/fake-home", ".config", "content-workbench"));
  assert.equal(defaultAppDataDir("win32", "/fake-home", { APPDATA: "/fake-roaming" }), path.join("/fake-roaming", "content-workbench"));
});

test("managed资源缺失仍提供本地页面和项目API，账户明确不可用且不退回CLI", async () => {
  const dir = await fs.mkdtemp(path.join(path.resolve(".tmp"), "managed-unavailable-"));
  const webRoot = path.join(dir, "web");
  await fs.mkdir(webRoot);
  await fs.writeFile(path.join(webRoot, "index.html"), "<h1>独立本地页面</h1>");
  const service = await startLocalService({ applicationRoot: dir, webRoot, appDataDir: path.join(dir, "data"),
    projectsRoot: path.join(dir, "projects"), port: 0, managedCodex: { resourceRoot: path.join(dir, "absent-resources"), codexHome: path.join(dir, "data", "codex") } });
  try {
    assert.match(await (await fetch(service.origin)).text(), /独立本地页面/);
    assert.equal((await fetch(`${service.origin}/api/bootstrap`)).status, 401);
    const headers = { "x-tuyan-session": service.sessionToken };
    assert.deepEqual(await (await fetch(`${service.origin}/api/codex/runtime`, { headers })).json(), { managed: true, available: false });
    assert.equal((await (await fetch(`${service.origin}/api/codex/account/status`, { headers })).json()).state, "unavailable");
    assert.equal((await fetch(`${service.origin}/api/codex/account/login`, { method: "POST", headers })).status, 503);
    assert.equal((await fetch(`${service.origin}/api/conversations`)).status, 401);
    assert.equal((await fetch(`${service.origin}/api/conversations`, { headers })).status, 503);
  } finally { await service.stop(); }
});

test("停止所属进程组会结束子任务，不结束独立进程", { skip: process.platform === "win32" }, async () => {
  const script = "const {spawn}=require('node:child_process');const sub=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(sub.pid);setInterval(()=>{},1000);";
  const owned = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const unrelated = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  try {
    const subPid = await new Promise<number>((resolve) => owned.stdout!.once("data", (data) => resolve(Number(data.toString().trim()))));
    await stopOwnedProcess(owned);
    assert.throws(() => process.kill(owned.pid!, 0), /ESRCH/);
    assert.throws(() => process.kill(subPid, 0), /ESRCH/);
    assert.doesNotThrow(() => process.kill(unrelated.pid!, 0));
  } finally {
    await stopOwnedProcess(owned);
    await stopOwnedProcess(unrelated);
  }
});
