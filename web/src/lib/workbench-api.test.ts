import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { workbenchApi } from "./workbench-api";
import type { TuyanDesktopBridge } from "./native-bridge.js";
import { installNativeExternalLinks } from "./native-bridge.js";
import { parseHTML } from "linkedom";

function installWindow(value: object): () => void {
  if (!("top" in value)) Object.defineProperty(value, "top", { value });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value });
  return () => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  };
}

test("已有目录登记 API 独立于内容项目，移出仅发送 cwd", async () => {
  const directories = [{ cwd: "/workspace/existing", name: "existing", status: "available" }];
  const fetchMock = mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ directories })));
  try {
    assert.deepEqual(await workbenchApi.listWorkspaceDirectories(), directories);
    assert.deepEqual(await workbenchApi.addWorkspaceDirectory({ cwd: "/workspace/existing" }), directories);
    assert.deepEqual(await workbenchApi.removeWorkspaceDirectory({ cwd: "/workspace/existing" }), directories);
    assert.deepEqual(fetchMock.mock.calls.map((call) => [call.arguments[0], call.arguments[1]?.method, call.arguments[1]?.body]), [
      ["/api/conversations/directories", "GET", undefined],
      ["/api/conversations/directories", "POST", '{"cwd":"/workspace/existing"}'],
      ["/api/conversations/directories", "DELETE", '{"cwd":"/workspace/existing"}']
    ]);
  } finally { fetchMock.mock.restore(); }
});

test("桌面路径使用原生目录与系统打开能力，bootstrap 保留同源请求", async () => {
  const calls: string[] = [];
  const bridge: TuyanDesktopBridge = {
    selectDirectory: async () => "C:\\内容项目",
    openExternal: async (url) => { calls.push(url); },
    revealPath: async (path) => { calls.push(path); }
  };
  const restoreWindow = installWindow({
    location: new URL("http://127.0.0.1:48231"), tuyanDesktop: bridge
  });
  const fetchMock = mock.method(globalThis, "fetch", async () => new Response("{}"));
  try {
    assert.deepEqual(await workbenchApi.pickProjectDirectory(), { path: "C:\\内容项目" });
    await workbenchApi.openExternal("https://example.com");
    await workbenchApi.revealPath("C:\\内容项目\\结果.pptx");
    assert.equal(fetchMock.mock.calls.length, 0);
    await workbenchApi.bootstrap();
    assert.equal(fetchMock.mock.calls[0]!.arguments[0], "/api/bootstrap");
    assert.deepEqual(calls, ["https://example.com", "C:\\内容项目\\结果.pptx"]);
    bridge.selectDirectory = async () => null;
    assert.equal(await workbenchApi.pickProjectDirectory(), null);
    bridge.selectDirectory = async () => { throw new Error("目录选择失败"); };
    await assert.rejects(workbenchApi.pickProjectDirectory(), /目录选择失败/);
  } finally {
    fetchMock.mock.restore();
    restoreWindow();
  }
});

test("桌面顶层外链点击经桥打开，本地下载和锚点保持原样，子 frame 不安装", async () => {
  const { document } = parseHTML('<html><body><a id="external" href="https://example.com/verify" target="_blank"><span>验证</span></a><a id="download" href="https://example.com/file" download>下载</a><a id="local" href="/api/files/one" target="_blank">本地</a><a id="anchor" href="#details">锚点</a></body></html>');
  const opened: string[] = [];
  const host = {
    location: new URL("http://127.0.0.1:48231"), document,
    tuyanDesktop: { openExternal: async (url: string) => { opened.push(url); } }
  };
  const restoreWindow = installWindow(host);
  const uninstall = installNativeExternalLinks();
  try {
    function click(selector: string) {
      const event = new document.defaultView!.Event("click", { bubbles: true, cancelable: true });
      document.querySelector(selector)!.dispatchEvent(event);
      return event.defaultPrevented;
    }
    assert.equal(click("#external span"), true);
    assert.equal(click("#download"), false);
    assert.equal(click("#local"), false);
    assert.equal(click("#anchor"), false);
    assert.deepEqual(opened, ["https://example.com/verify"]);
  } finally {
    uninstall?.();
    restoreWindow();
  }
  const restoreFrame = installWindow({ ...host, top: {} });
  try { assert.equal(installNativeExternalLinks(), undefined); }
  finally { restoreFrame(); }
});

test("浏览器与 Swift 无桥入口保留网页打开和目录输入", async () => {
  const opened: string[] = [];
  const restoreWindow = installWindow({
    location: new URL("http://localhost:3722"),
    open: (url: string) => { opened.push(url); }
  });
  const previousPrompt = Object.getOwnPropertyDescriptor(globalThis, "prompt");
  Object.defineProperty(globalThis, "prompt", { configurable: true, value: () => "/workspace/内容项目" });
  const fetchMock = mock.method(globalThis, "fetch", async () => new Response('{"ok":true}'));
  try {
    assert.deepEqual(await workbenchApi.pickProjectDirectory(), { path: "/workspace/内容项目" });
    await workbenchApi.openExternal("https://example.com");
    await workbenchApi.revealPath("/workspace/内容项目");
    assert.deepEqual(opened, ["https://example.com"]);
    assert.equal(fetchMock.mock.calls[0]!.arguments[0], "/api/system/reveal-path");
  } finally {
    fetchMock.mock.restore();
    restoreWindow();
    if (previousPrompt) Object.defineProperty(globalThis, "prompt", previousPrompt);
    else Reflect.deleteProperty(globalThis, "prompt");
  }
});

test("Tauri 批量合成提交给原生入口，网页留在项目接口", async () => {
  const calls: unknown[] = [];
  const restoreWindow = installWindow({
    __TAURI_INTERNALS__: { invoke: async (command: string, args: unknown) => {
      calls.push([command, args]);
      return { id: "desktop-job" };
    } }
  });
  const fetchMock = mock.method(globalThis, "fetch", async () => new Response('{"id":"web-job"}'));
  const batch = { groups: [], format: "PNG" as const, fit: "cover" as const, realismEnabled: false, realismStrength: 0 };
  try {
    await assert.rejects(workbenchApi.startRongjingJob("project", batch), /请选择导出文件夹/);
    assert.deepEqual(await workbenchApi.startRongjingJob("project", { ...batch, outputDirectory: "/导出" }), { id: "desktop-job" });
    assert.deepEqual(calls, [["workbench_start_rongjing_batch", { project: "project", input: batch, directory: "/导出" }]]);
    assert.equal(fetchMock.mock.calls.length, 0);
    restoreWindow();
    assert.deepEqual(await workbenchApi.startRongjingJob("project", batch), { id: "web-job" });
    assert.equal(fetchMock.mock.calls[0]?.arguments[0], "/api/projects/project/rongjing/jobs");
  } finally {
    restoreWindow();
    fetchMock.mock.restore();
  }
});

test("外部网页上的同名桥不会触发宿主能力", async () => {
  const opened: string[] = [];
  const restoreWindow = installWindow({
    location: new URL("https://example.com"),
    tuyanDesktop: { openExternal: () => { throw new Error("来源错误"); } },
    open: (url: string) => { opened.push(url); }
  });
  try {
    await workbenchApi.openExternal("https://example.org");
    assert.deepEqual(opened, ["https://example.org"]);
  } finally { restoreWindow(); }
});

test("createProject should unwrap { project } response", async () => {
  const expectedProject = {
    id: "p-01",
    name: "示例项目",
    path: "/tmp/p01",
    status: "draft",
    primaryLanguage: "zh-CN",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    lastOpenedAt: "2026-01-01T00:00:00Z",
    groupId: null
  };

  const fetchMock = mock.method(globalThis, "fetch", async () =>
    new Response(JSON.stringify({ project: expectedProject }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    })
  );

  const project = await workbenchApi.createProject({ name: "示例项目", primaryLanguage: "zh-CN" });
  assert.equal(fetchMock.mock.calls.length, 1);
  assert.deepEqual(project, expectedProject);

  fetchMock.mock.restore();
});
