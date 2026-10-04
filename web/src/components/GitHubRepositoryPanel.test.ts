import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { githubApi, GitHubApiError, type GitHubMappings } from "../lib/github-api.js";
import { GitHubRepositoryPanel } from "./GitHubRepositoryPanel.js";

test("仓库仅点击后请求，分页选择关联，失败不冒充登录或备份", async () => {
  const original = { ...githubApi };
  const calls: string[] = [];
  const saved: unknown[] = [];
  let fail = false;
  const data: GitHubMappings = { mappings: [], localProjects: [{ id: "project-1", name: "项目一", path: "/fixture/project", kind: "content" }] };
  githubApi.status = async () => { calls.push("status"); return { available: true, version: "2.80", authentication: "unknown" }; };
  githubApi.mappings = async () => { calls.push("mappings"); return data; };
  githubApi.repositories = async (page = 1) => { calls.push(`repositories:${page}`); if (fail) throw new GitHubApiError("GitHub 尚未登录。请先在本机登录，再点击刷新重试。", "AUTH_REQUIRED"); return { repositories: [{ id: page, name: "repo", fullName: `owner/repo-${page}`, description: page === 1 ? null : "<script>文本</script>", url: page === 1 ? "https://github.com/owner/repo-1" : "javascript:alert(1)", visibility: "private" }], page, nextPage: page === 1 ? 2 : null }; };
  githubApi.saveMapping = async (mapping) => { saved.push(mapping); return { ...data, mappings: [{ ...mapping, url: "https://github.com/owner/repo-2", updatedAt: "2026-10-05" }] }; };
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  globalThis.window = window as typeof globalThis.window; globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement; globalThis.Node = window.Node; globalThis.Event = window.Event;
  globalThis.React = React; Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll("button")].find((entry) => entry.textContent === text)!;
  async function select(label: string, value: string) {
    const node = host.querySelector(`[aria-label="${label}"]`) as HTMLSelectElement;
    await act(async () => { for (const option of node.querySelectorAll("option")) option.selected = option.value === value; node.dispatchEvent(new window.Event("change", { bubbles: true })); });
  }
  try {
    await act(async () => root.render(React.createElement(GitHubRepositoryPanel)));
    assert.deepEqual(calls, ["status", "mappings"]); assert.equal(button("保存关联").disabled, true);
    assert.match(host.textContent!, /登录状态尚未核验/); assert.match(host.textContent!, /备份状态尚未核验/);
    assert.doesNotMatch(host.textContent!, /尚无图言备份记录|项目文件尚未上传/);
    await act(async () => button("查看仓库").click());
    assert.match(host.textContent!, /未填写描述/); assert.match(host.textContent!, /私有仓库/); assert.match(host.textContent!, /还有下一页/);
    await act(async () => button("继续加载").click());
    assert.deepEqual(calls, ["status", "mappings", "repositories:1", "repositories:2"]);
    assert.match(host.textContent!, /第 2 页/); assert.equal(host.querySelector("script"), null); assert.equal(host.querySelector('a[href^="javascript:"]'), null);
    await select("选择本地项目", "project-1"); await select("选择 GitHub 仓库", "2");
    await act(async () => host.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
    assert.deepEqual(saved, [{ localProjectId: "project-1", repositoryId: 2, fullName: "owner/repo-2" }]);
    assert.match(host.querySelector('[aria-label="本地项目仓库关联"]')!.textContent!, /\/fixture\/project/);
    assert.match(host.textContent!, /已保存仓库关联，本次未执行上传/);
    assert.doesNotMatch(host.textContent!, /尚无图言备份记录|项目文件尚未上传/);
    fail = true; await act(async () => button("刷新仓库").click());
    assert.match(host.querySelector('[role="alert"]')!.textContent!, /先在本机登录/);
    assert.equal(host.querySelector('[aria-label="GitHub 仓库列表"]'), null); assert.equal(button("保存关联").disabled, true);
  } finally { await act(async () => root.unmount()); Object.assign(githubApi, original); }
});
