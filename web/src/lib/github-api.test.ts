import assert from "node:assert/strict";
import test from "node:test";
import { githubApi, GitHubApiError } from "./github-api.js";

test("仓库接口只保存关联三字段，分页显式且请求不缓存", async () => {
  const original = globalThis.fetch;
  const calls: Array<[string, RequestInit | undefined]> = [];
  globalThis.fetch = async (input, init) => { calls.push([String(input), init]); return new Response("{}"); };
  try {
    await githubApi.status(); await githubApi.mappings(); await githubApi.repositories(2);
    const mapping = { localProjectId: "content:fixture", repositoryId: 7, fullName: "owner/repo" };
    await githubApi.saveMapping(mapping);
    assert.deepEqual(calls.map(([url, init]) => [url, init?.method, init?.body]), [
      ["/api/github/status", "GET", undefined], ["/api/github/mappings", "GET", undefined],
      ["/api/github/repositories?page=2", "GET", undefined], ["/api/github/mappings", "PUT", JSON.stringify(mapping)]
    ]);
    assert.ok(calls.every(([, init]) => init?.cache === "no-store" && init.credentials === "same-origin"));
  } finally { globalThis.fetch = original; }
});

test("本地连接失效、GitHub 未登录与网络失败分别提示", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response("{}", { status: 401 });
    await assert.rejects(githubApi.repositories(), (cause: unknown) => cause instanceof GitHubApiError && cause.code !== "AUTH_REQUIRED" && /本地工作台连接已失效.*重新打开工作台/.test(cause.message));
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "authentication required", code: "AUTH_REQUIRED" }), { status: 401 });
    await assert.rejects(githubApi.repositories(), (cause: unknown) => cause instanceof GitHubApiError && cause.code === "AUTH_REQUIRED" && /先在本机登录/.test(cause.message));
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "request failed", code: "GITHUB_NETWORK_ERROR" }), { status: 502 });
    await assert.rejects(githubApi.repositories(), /检查网络/);
    globalThis.fetch = async () => new Response("upstream failed", { status: 500 });
    await assert.rejects(githubApi.status(), /GitHub 操作失败/);
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "/fixture/internal-script failed", code: "UNKNOWN" }), { status: 500 });
    await assert.rejects(githubApi.status(), (cause: unknown) => cause instanceof GitHubApiError && !/fixture|internal-script/.test(cause.message));
    globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
    await assert.rejects(githubApi.status(), /无法连接本地服务/);
  } finally { globalThis.fetch = original; }
});
