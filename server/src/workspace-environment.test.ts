import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Hono } from "hono";
import { withLocalHttp } from "./test-http.js";
import { localSessionGuard } from "./local-session.js";
import { createWorkspaceEnvironmentRouter } from "./routes/workspace-environment.js";
import { addWorktree, commitWorkspace, parsePorcelain, parseShortstat, parseWorktrees, readEnvironment, removeWorktree, WorkspaceEnvironmentError } from "./workspace-environment.js";

const git = promisify(execFile);

async function repo(): Promise<string> {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "wb-env-"));
  const root = path.join(parent, "repo");
  await fs.mkdir(root);
  await git("git", ["init", "-b", "main"], { cwd: root });
  await git("git", ["config", "user.email", "env@example.com"], { cwd: root });
  await git("git", ["config", "user.name", "Env Test"], { cwd: root });
  await git("git", ["config", "commit.gpgsign", "false"], { cwd: root });
  await fs.writeFile(path.join(root, "keep.txt"), "保留\n");
  await git("git", ["add", "keep.txt"], { cwd: root });
  await git("git", ["commit", "-m", "init"], { cwd: root });
  return root;
}

function removeRepo(root: string) {
  return fs.rm(path.dirname(root), { recursive: true, force: true });
}

test("变更统计和工作树清单按 Git 原文解析", () => {
  assert.deepEqual(parseShortstat(" 2 files changed, 4 insertions(+), 1 deletion(-)\n"), { insertions: 4, deletions: 1 });
  assert.deepEqual(parsePorcelain(" M keep.txt\n?? next.txt\n"), [{ status: "M", path: "keep.txt" }, { status: "??", path: "next.txt" }]);
  const trees = parseWorktrees("worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /side\nHEAD def\ndetached\n", "/side");
  assert.equal(trees[0]?.branch, "main");
  assert.equal(trees[1]?.detached, true);
  assert.equal(trees[1]?.current, true);
});

test("只接受已登记目录，提交、新建和删除工作树受边界约束", async () => {
  const root = await repo();
  try {
    await assert.rejects(readEnvironment("/tmp", [root]), (error: WorkspaceEnvironmentError) => error.status === 403);
    await fs.writeFile(path.join(root, "next.txt"), "新增\n");
    const before = await readEnvironment(root, [root]);
    assert.equal(before.git, true);
    assert.equal(before.changedFiles, 1);
    assert.equal(before.branch, "main");
    const created = await addWorktree(root, [root], "fix-auth");
    assert.equal(path.basename(created), "fix-auth");
    await assert.rejects(removeWorktree(root, [root], root, false), /主工作树/);
    await assert.rejects(removeWorktree(created, [root], created, false), /当前工作树/);
    await removeWorktree(root, [root], created, false);
    await assert.rejects(addWorktree(root, [root], "../escape"), /名称无效/);
    const committed = await commitWorkspace(root, [root], "记录新增文件");
    assert.match(committed, /记录新增文件|main/);
    const after = await readEnvironment(root, [root]);
    assert.equal(after.changedFiles, 0);
    await assert.rejects(commitWorkspace(root, [root], "含\n换行"), /控制字符/);
  } finally {
    await removeRepo(root);
  }
});

test("环境接口要求本机会话，未登记目录拒绝", async () => {
  const root = await repo();
  const app = new Hono();
  const options = { port: 3722, sessionToken: "fixture-token" };
  app.use("*", localSessionGuard(options));
  app.route("/", createWorkspaceEnvironmentRouter(async () => [root]));
  withLocalHttp(app, 3722);
  const headers = { "X-Tuyan-Session": "fixture-token", "Content-Type": "application/json" };
  try {
    assert.equal((await app.request(`http://127.0.0.1:3722/workspace/environment?cwd=${encodeURIComponent(root)}`)).status, 401);
    const ok = await app.request(`http://127.0.0.1:3722/workspace/environment?cwd=${encodeURIComponent(root)}`, { headers });
    assert.equal(ok.status, 200);
    const body = await ok.json() as { branch: string };
    assert.equal(body.branch, "main");
    const denied = await app.request("http://127.0.0.1:3722/workspace/environment?cwd=%2Ftmp", { headers });
    assert.equal(denied.status, 403);
  } finally {
    await removeRepo(root);
  }
});
