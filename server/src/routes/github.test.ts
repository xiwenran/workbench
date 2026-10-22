import { withLocalHttp } from "../test-http.js";
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { GitHubRepositoryService } from "../../../packages/core/src/github-repository-service.js";
import { createGitHubRouter } from "./github.js";

test("GitHub API cookie鉴权和跨来源拒绝覆盖每条接口；仓库显式读取与持久关联", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "github-router-"));
  let remoteCalls = 0;
  const service = new GitHubRepositoryService(root, {
    listLocalProjects: async () => [{ id: "directory:fixture", name: "测试", path: "/fixture", kind: "directory" }],
    execute: async (input) => {
      if (input.args?.[0] === "--version") return { status: 0, stdout: "gh version 2.88.1", stderr: "" };
      remoteCalls++;
      return { status: 0, stdout: JSON.stringify([{ id: 1, name: "repo", fullName: "owner/repo", description: null, visibility: "public" }]), stderr: "" };
    }
  });
  const app = new Hono(); app.route("/api", createGitHubRouter(service, { port: 1234, sessionToken: "fixture-session" }));
  withLocalHttp(app, 1234);
  const headers = { cookie: "tuyan_session_1234=fixture-session", "content-type": "application/json" };
  const req = (route: string, method = "GET", body?: unknown, extra = {}) => app.request(`http://localhost/api/github/${route}`, { method, headers: { ...headers, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  for (const [route, method] of [["status", "GET"], ["repositories", "GET"], ["mappings", "GET"], ["mappings", "PUT"]]) {
    assert.equal((await app.request(`http://localhost/api/github/${route}`, { method })).status, 401);
    assert.equal((await req(route, method, method === "PUT" ? {} : undefined, { origin: "https://evil.invalid" })).status, 403);
  }
  assert.equal(remoteCalls, 0);
  assert.equal((await req("status")).headers.get("cache-control"), "no-store");
  assert.equal((await req("mappings")).status, 200);
  assert.equal(remoteCalls, 0);
  assert.equal((await req("repositories?url=https://evil.invalid")).status, 400);
  assert.equal((await req("repositories?page=101")).status, 400);
  assert.equal(remoteCalls, 0);
  assert.equal((await req("repositories?page=1")).status, 200);
  assert.equal(remoteCalls, 1);
  const saved = await req("mappings", "PUT", { localProjectId: "directory:fixture", repositoryId: 1, fullName: "owner/repo" });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).mappings[0].url, "https://github.com/owner/repo");
  assert.equal((await req("mappings", "PUT", { localProjectId: "directory:unregistered", repositoryId: 1, fullName: "owner/repo" })).status, 400);
  await service.dispose();
});
test("GitHub API认证错误有code且不泄露命令输出", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "github-router-error-"));
  const service = new GitHubRepositoryService(root, { listLocalProjects: async () => [], execute: async () => ({ status: 1, stdout: "secret stdout", stderr: "HTTP 401 private auth diagnostic" }) });
  const app = new Hono(); app.route("/api", createGitHubRouter(service, { port: 1234, sessionToken: "fixture-session" }));
  withLocalHttp(app, 1234);
  const response = await app.request("http://localhost/api/github/repositories", { headers: { cookie: "tuyan_session_1234=fixture-session" } });
  assert.equal(response.status, 403);
  const body = await response.json(); assert.equal(body.code, "AUTH_REQUIRED"); assert.doesNotMatch(JSON.stringify(body), /secret stdout|private auth diagnostic/);
  await service.dispose();
});
