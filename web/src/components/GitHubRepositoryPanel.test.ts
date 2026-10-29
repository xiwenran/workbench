import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { githubApi, projectBackupApi, GitHubApiError, type GitHubMappings } from "../lib/github-api.js";
import { GitHubRepositoryPanel } from "./GitHubRepositoryPanel.js";

test("仓库仅点击后请求，分页选择关联，失败不冒充登录或备份", async () => {
  const original = { ...githubApi };
  const originalReceipts = projectBackupApi.receipts;
  projectBackupApi.receipts = async () => [];
  const calls: string[] = [];
  const saved: unknown[] = [];
  let fail = false;
  const data: GitHubMappings = { mappings: [], localProjects: [{ id: "project-1", name: "项目一", path: "/fixture/project", kind: "content" }] };
  githubApi.status = async () => { calls.push("status"); return { available: true, version: "2.80", authentication: "unknown" }; };
  githubApi.mappings = async () => { calls.push("mappings"); return data; };
  githubApi.repositories = async (page = 1) => { calls.push(`repositories:${page}`); if (fail) throw new GitHubApiError("GitHub 尚未登录。请先在本机登录，再点击刷新重试。", "AUTH_REQUIRED"); return { repositories: [{ id: page, name: "repo", fullName: `owner/repo-${page}`, description: page === 1 ? null : "<script>文本</script>", url: page === 1 ? "https://github.com/owner/repo-1" : "javascript:alert(1)", visibility: "private" }], page, nextPage: page === 1 ? 2 : null }; };
  githubApi.saveMapping = async (mapping) => { saved.push(mapping); return { ...data, mappings: [{ ...mapping, url: "https://github.com/owner/repo-2", updatedAt: "2026-10-05" }] }; };
  const { window } = parseHTML("<html><body></body></html>");
  Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  globalThis.window = window as typeof globalThis.window; globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  globalThis.HTMLElement = window.HTMLElement; globalThis.Node = window.Node; globalThis.Event = window.Event;
  globalThis.React = React; Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  const host = window.document.createElement("div"); window.document.body.append(host);
  const { createRoot } = await import("react-dom/client"); const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll("button")].find((entry) => entry.textContent === text)!;
  async function select(label: string, value: string) {
    await act(async () => (host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement).click());
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(node => node.dataset.value === value)!.click());
  }
  try {
    await act(async () => root.render(React.createElement(GitHubRepositoryPanel)));
    assert.deepEqual(calls, ["status", "mappings"]); assert.match(host.textContent!, /已连接/);
    assert.doesNotMatch(host.textContent!, /尚无工作台备份记录|项目文件尚未上传/);
    await act(async () => button("关联仓库").click());
    const inModal = (text: string) => [...document.querySelectorAll<HTMLButtonElement>(".workbench-modal button")].find((entry) => entry.textContent === text)!;
    assert.ok(inModal("加载更多仓库")); assert.equal(inModal("保存关联").disabled, true);
    await act(async () => inModal("加载更多仓库").click());
    assert.deepEqual(calls, ["status", "mappings", "repositories:1", "repositories:2"]);
    assert.equal(document.querySelector("script"), null); assert.equal(document.querySelector('a[href^="javascript:"]'), null);
    const pick = async (label: string, value: string) => { await act(async () => (document.querySelector(`.workbench-modal button[aria-label="${label}"]`) as HTMLButtonElement).click()); await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(node => node.dataset.value === value)!.click()); };
    await pick("本地项目", "project-1"); await pick("GitHub 仓库", "2");
    await act(async () => document.querySelector(".workbench-modal form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
    assert.deepEqual(saved, [{ localProjectId: "project-1", repositoryId: 2, fullName: "owner/repo-2" }]);
    assert.match(host.textContent!, /项目一/); assert.match(host.textContent!, /owner\/repo-2/);
    assert.doesNotMatch(host.textContent!, /\/fixture\/project/);
    assert.match(host.textContent!, /项目与仓库已关联/);
    assert.doesNotMatch(host.textContent!, /尚无工作台备份记录|项目文件尚未上传/);
    fail = true; await act(async () => button("关联仓库").click());
    assert.match(document.querySelector('[role="alert"]')!.textContent!, /先在本机登录/);
    assert.equal(inModal("保存关联").disabled, true);
  } finally { await act(async () => root.unmount()); Object.assign(githubApi, original); projectBackupApi.receipts = originalReceipts; }
});
