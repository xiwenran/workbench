import test from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { createCanvas } from "@napi-rs/canvas";
import { RongjingModule } from "./RongjingModule.js";
import { CornerCanvas } from "../rongjing/CornerCanvas.js";
import { RongjingSettings } from "../RongjingSettings.js";
import { workbenchApi } from "../../lib/workbench-api.js";
import { rongjingCapabilities } from "@core/rongjing-workspace.js";
import { TEACHER_COVER_NAME, teacherCoverTemplate } from "@core/teacher-cover-template.js";
import { RongjingVideoPage, RongjingOperationPage } from "../rongjing/OperationPages.js";

async function rjFeatureDOM() {
  workbenchApi.getRongjingCommonTexts = async () => ({ texts: [] });
  workbenchApi.saveRongjingCommonTexts = async texts => ({ texts });
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:" } });
  Object.assign(window, { innerWidth: 1280, innerHeight: 900 });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"), root = createRoot(host);
  return { host, root, window,
    click: async (label: string) => { const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(value => value.textContent === label)!; assert.ok(button, label); assert.equal(button.disabled, false, label); await act(async () => button.click()); },
    file: async (input: HTMLInputElement, name: string) => { Object.defineProperty(input, "files", { configurable: true, value: [{ name, size: 4 }] }); await act(async () => input.dispatchEvent(new window.Event("change", { bubbles: true }))); },
    check: async (input: HTMLInputElement) => { Object.defineProperty(input, "checked", { configurable: true, writable: true, value: true }); await act(async () => input.dispatchEvent(new window.Event("click", { bubbles: true }))); },
    wait: async (ms: number) => { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); }); }
  };
}
const rjDataSettings = () => ({ ai: { baseUrl: "https://fixture.example/v1", model: "fixture-image", apiKeyConfigured: false }, cache: { autoCleanup: false, retentionDays: 30 }, capabilities: { secretStorage: false, cacheCleanup: false, backup: true, restore: true, cacheStats: true, manualCacheCleanup: true, clearData: false, skillInstall: false } });

test("Rust 桌面版仅清理分区读取缓存设置，读取失败时备份和导入仍可用", async () => {
  const dom = await rjFeatureDOM();
  window.__TAURI_INTERNALS__ = { invoke: async () => { throw new Error("未使用原生命令"); } };
  const originalFetch = globalThis.fetch;
  const calls: [string, string][] = [];
  const cache = { autoCleanup: false, retentionDays: 17 };
  globalThis.fetch = async (url, init) => {
    const request: [string, string] = [String(url), init?.method ?? "GET"];
    calls.push(request);
    if (request[0] !== "/api/rongjing/cache/preferences") return new Response("{}", { status: 404 });
    if (calls.length === 1) return new Response("{}", { status: 500 });
    if (request[1] === "POST") assert.deepEqual(JSON.parse(String(init?.body)), cache);
    return Response.json(cache);
  };
  try {
    await act(async () => dom.root.render(<>
      <RongjingSettings slot="export" />
      <RongjingSettings slot="cleanup" />
      <RongjingSettings slot="import" />
    </>));
    assert.equal(dom.host.querySelectorAll('[role="alert"]').length, 1);
    const buttons = () => [...dom.host.querySelectorAll("button")].filter(button => !button.disabled).map(button => button.textContent);
    assert.ok(buttons().includes("导出"));
    assert.ok(buttons().includes("选择备份"));
    await dom.click("重新读取");
    assert.equal(dom.host.querySelector<HTMLInputElement>('[aria-label="保留最近（天）"]')?.value, "17");
    await dom.click("保存");
    assert.deepEqual(calls, [
      ["/api/rongjing/cache/preferences", "GET"],
      ["/api/rongjing/cache/preferences", "GET"],
      ["/api/rongjing/cache/preferences", "POST"]
    ]);
    assert.match(dom.host.textContent ?? "", /已保存/);
  } finally {
    await act(async () => dom.root.unmount());
    delete window.__TAURI_INTERNALS__;
    globalThis.fetch = originalFetch;
  }
});

test("桌面资料导出只选文件夹，筛选 PPT 并重开复用目标目录", async context => {
  const original = { ...workbenchApi };
  const { root, host, window, click } = await rjFeatureDOM();
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "127.0.0.1", port: "3000" } });
  Object.defineProperty(window, "top", { configurable: true, value: window });
  const destination = "/fixture/导出";
  let remembered = "/fixture/已拔出";
  Object.defineProperty(window, "tuyanDesktop", { configurable: true, value: {
    rongjingExportDirectory: async (slot: string) => { assert.equal(slot, "office-output"); return remembered; },
    pathExists: async (folder: string, directory: boolean) => directory && folder === destination,
    selectDirectory: async () => (remembered = destination),
    selectInput: async (options: { mode: string; accept: string; rongjingScope: string }) => {
      assert.equal(options.mode, "directory");
      assert.equal(options.accept, ".ppt,.pptx,.pptm");
      assert.equal(options.rongjingScope, "office-input");
      return { directory: "/fixture/课件", files: [{ name: "第一课.pptx", relativePath: "课件/第一课.pptx", data: new Uint8Array([1]) }] };
    },
  } });
  context.mock.method(workbenchApi, "getRongjingOfficeBackends", async () => ({ backends: ["libreoffice"] }));
  context.mock.method(workbenchApi, "uploadRongjingAsset", async (_project, file, kind) => ({ assetId: "fixture", name: file.name, kind, bytes: file.size }));
  const calls: unknown[] = [];
  context.mock.method(workbenchApi, "runRongjingOperation", async (projectId, input) => {
    calls.push(input);
    return { id: "job", projectId, status: "completed", total: 1, completed: 1, results: [], outputDirectory: destination };
  });
  const mount = async () => act(async () => root.render(<RongjingOperationPage page="资料导出" projectId="fixture" capabilities={{ office: true }} onOpenSettings={() => {}} onBackground={() => {}} />));
  const start = () => [...host.querySelectorAll("button")].find(button => button.textContent === "开始导出")!;
  try {
    await mount();
    await click("选择文件夹…");
    assert.equal(start().disabled, true);
    assert.doesNotMatch(host.querySelector(".rj-office-export")?.textContent ?? "", /当前项目/);
    assert.match(host.querySelector(".rj-output-folder [role=alert]")?.textContent ?? "", /暂不可用/);
    await click("选择导出文件夹…");
    assert.equal(start().disabled, false);
    await click("开始导出");
    assert.deepEqual(calls, [{ kind: "office", outputDirectory: destination, assetIds: ["fixture"], documentType: "ppt", maxPages: 17, backend: "auto" }]);
    await act(async () => root.render(null));
    await mount();
    assert.match(host.querySelector(".rj-output-folder")?.textContent ?? "", /\/fixture\/导出/);
  } finally {
    await act(async () => root.unmount());
    Reflect.deleteProperty(window, "tuyanDesktop");
    Object.assign(workbenchApi, original);
  }
});

test("拼图新增：背景动态显隐、取消与上传失败清空，晚响应不得串项目", async () => {
  const original = { ...workbenchApi }, dom = await rjFeatureDOM(), priorReader = globalThis.FileReader;
  class FixtureReader { result = "data:image/png;base64,AAAA"; onload?: () => void; readAsDataURL() { this.onload?.(); } }
  Object.assign(globalThis, { FileReader: FixtureReader });
  type Background = Awaited<ReturnType<typeof workbenchApi.uploadRongjingWorkspaceBackground>>;
  const pending: { resolve: (value: Background) => void; reject: (reason: Error) => void }[] = [];
  workbenchApi.getRongjingCollageTemplates = async () => ({ templates: [] });
  workbenchApi.uploadRongjingWorkspaceBackground = async () => new Promise((resolve, reject) => pending.push({ resolve, reject }));
  const render = (id: string) => dom.root.render(<RongjingOperationPage page="拼图" projectId={id} capabilities={rongjingCapabilities} onOpenSettings={() => undefined} onBackground={() => undefined} />);
  const selectBgMode = async (optionText: string) => {
    const trigger = dom.host.querySelector<HTMLButtonElement>('button[aria-label="背景方式"]')!;
    assert.ok(trigger, "应存在背景方式选择按钮");
    await act(async () => trigger.click());
    const option = [...dom.window.document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(node => node.textContent === optionText)!;
    assert.ok(option, `应存在背景方式选项 ${optionText}`);
    await act(async () => option.click());
  };
  const file = () => dom.file(dom.host.querySelector('[aria-label="选择拼图背景图片"]') as HTMLInputElement, "bg.png");
  const background = (id: string) => ({ backgroundId: id, width: 100, height: 100, previewUrl: `/background/${id}` });
  try {
    await act(async () => render("one"));
    const gap = [...dom.host.querySelectorAll('label')].find(node => node.textContent?.startsWith("间距（px）"))!.querySelector('input')!;
    const margin = [...dom.host.querySelectorAll('label')].find(node => node.textContent?.startsWith("外边距（px）"))!.querySelector('input')!;
    assert.equal(gap.getAttribute("max"), "200");
    assert.equal(margin.getAttribute("max"), "200");
    assert.equal(margin.value, "48");
    assert.ok(dom.host.querySelector('[aria-label="外边距滑块"]'));

    // 默认首张拼图自动模糊：只显模糊度，不显背景色和背景图选择
    assert.ok(dom.host.querySelector('[aria-label="背景模糊"]'));
    assert.equal(dom.host.querySelector('[aria-label="选择拼图背景图片"]'), null);
    assert.doesNotMatch(dom.host.textContent ?? "", /背景色/);

    // 切到纯色：只显背景色，不显模糊度和选图
    await selectBgMode("纯色");
    assert.match(dom.host.textContent ?? "", /背景色/);
    assert.equal(dom.host.querySelector('[aria-label="背景模糊"]'), null);
    assert.equal(dom.host.querySelector('[aria-label="选择拼图背景图片"]'), null);

    // 切到自选背景图：显示选图与模糊度，不显背景色
    await selectBgMode("自选背景图");
    assert.doesNotMatch(dom.host.textContent ?? "", /背景色/);
    assert.ok([...dom.host.querySelectorAll('button')].some(node => node.textContent === "选择背景图"));
    assert.ok(dom.host.querySelector('[aria-label="选择拼图背景图片"]')!.hasAttribute('hidden'));
    await file(); await act(async () => pending[0]!.resolve(background("first")));
    assert.ok([...dom.host.querySelectorAll('button')].some(node => node.textContent === "更换背景图")); assert.match(dom.host.textContent ?? "", /bg.png/);
    const layer = dom.host.querySelector('[alt="拼图背景预览"]') as HTMLImageElement; assert.match(layer.getAttribute("src")!, /first/);
    assert.equal((dom.host.querySelector('[aria-label="背景模糊"]') as HTMLInputElement).disabled, false);
    await dom.click("取消背景图"); assert.equal(dom.host.querySelector('[alt="拼图背景预览"]'), null);
    assert.ok([...dom.host.querySelectorAll('button')].some(node => node.textContent === "选择背景图"));
    await file(); await act(async () => render("two")); await file();
    await act(async () => pending[2]!.resolve(background("current"))); await act(async () => pending[1]!.resolve(background("stale")));
    assert.match(dom.host.querySelector('[alt="拼图背景预览"]')!.getAttribute("src")!, /current/);
    await file(); await act(async () => pending[3]!.reject(new Error("上传失败，请重试")));
    assert.equal(dom.host.querySelector('[alt="拼图背景预览"]'), null); assert.match(dom.host.textContent ?? "", /上传失败，请重试/);
    await file(); await dom.click("取消背景图"); await act(async () => pending[4]!.resolve(background("cancelled"))); assert.equal(dom.host.querySelector('[alt="拼图背景预览"]'), null);
  } finally { await act(async () => dom.root.unmount()); Object.assign(workbenchApi, original); Object.assign(globalThis, { FileReader: priorReader }); }
});

test("拼图精简：移除四项冗余控件、改名删除模板并规范化旧模板残留参数", async () => {
  const original = { ...workbenchApi }, dom = await rjFeatureDOM();
  const legacyTemplate = { ...teacherCoverTemplate, name: "旧版模板", padding: 24, cellAspectRatio: 1, outputCount: 5 };
  const savedPayloads: unknown[] = [];
  workbenchApi.getRongjingCollageTemplates = async () => ({ templates: [legacyTemplate] });
  workbenchApi.saveRongjingCollageTemplate = async (_name, payload) => { savedPayloads.push(payload); return { saved: true }; };
  try {
    await act(async () => dom.root.render(<RongjingOperationPage page="拼图" projectId="one" capabilities={rongjingCapabilities} onOpenSettings={() => undefined} onBackground={() => undefined} />));
    const text = dom.host.textContent ?? "";
    assert.doesNotMatch(text, /自动拆分|图片适配|单元格比例|批次差异化|批量删除/);
    assert.ok([...dom.host.querySelectorAll("button")].some(node => node.textContent === "删除模板"));

    await dom.click("旧版模板");
    await dom.click("保存模板");
    assert.equal(savedPayloads.length, 1);
    assert.deepEqual(savedPayloads[0], { ...legacyTemplate, cellAspectRatio: 0, outputCount: 0 });
  } finally { await act(async () => dom.root.unmount()); Object.assign(workbenchApi, original); }
});

test("拼图默认选中教师课件双页封面模板", async () => {
  const original = { ...workbenchApi }, dom = await rjFeatureDOM();
  workbenchApi.getRongjingCollageTemplates = async () => ({ templates: [teacherCoverTemplate] });
  try {
    await act(async () => dom.root.render(<RongjingOperationPage page="拼图" projectId="one" capabilities={rongjingCapabilities} onOpenSettings={() => undefined} onBackground={() => undefined} />));
    const name = dom.host.querySelector('[aria-label="拼图模板名称"]') as HTMLInputElement;
    assert.equal(name.value, TEACHER_COVER_NAME);
    const selected = [...dom.host.querySelectorAll<HTMLButtonElement>(".rj-template-list button")].find(node => node.getAttribute("aria-selected") === "true");
    assert.equal(selected?.textContent, TEACHER_COVER_NAME);
  } finally { await act(async () => dom.root.unmount()); Object.assign(workbenchApi, original); }
});

test("分组新增：移除中间与最后组保持其它模板，关闭该组弹窗，运行中禁改", async () => {
  const original = { ...workbenchApi }, dom = await rjFeatureDOM(), priorReader = globalThis.FileReader;
  class FixtureReader { result = "data:image/png;base64,AAAA"; onload?: () => void; readAsDataURL() { this.onload?.(); } }
  Object.assign(globalThis, { FileReader: FixtureReader });
  const templates = ['a','b','c'].map(key => ({ key, name: `模板${key}`, category: "教室", templateType: "screen" as const, points: [], width: 100, height: 100, outputWidth: 0, outputHeight: 0, backgroundUrl: "/bg.png" }));
  workbenchApi.getRongjingWorkspace = async () => ({ available: true, capabilities: rongjingCapabilities, templates });
  let uploads = 0; workbenchApi.uploadRongjingSource = async () => ({ sourceId: `s${++uploads}`, width: 100, height: 100, previewUrl: "/s.png" });
  const inputs: unknown[] = []; workbenchApi.startRongjingJob = async (projectId, input) => { inputs.push(input); return { id: "running", projectId, status: "running", total: 2, completed: 0, results: [] }; };
  const rows = () => [...dom.host.querySelectorAll('tbody tr')];
  const remove = async (index: number) => { const node = rows()[index]!.querySelector('button[aria-label^="移除"]') as HTMLButtonElement; await act(async () => node.click()); };
  try {
    await act(async () => dom.root.render(<RongjingModule projectId="one" onOpenSettings={() => undefined} />));
    await dom.click("批量导出"); await dom.click("图片批量");
    for (let i=0;i<3;i++) await dom.file(dom.host.querySelector('[aria-label="选择批量图片"]') as HTMLInputElement, `${i}.png`);
    for (let i=0;i<3;i++) { await act(async () => (rows()[i]!.querySelector('button') as HTMLButtonElement).click()); const checkbox = document.querySelectorAll<HTMLInputElement>('[aria-label="选择场景模板"] input')[i]!; await dom.check(checkbox); await dom.click("确定"); }
    assert.equal(rows().length,3); await act(async () => (rows()[1]!.querySelector('button') as HTMLButtonElement).click()); await remove(1);
    assert.equal(document.querySelector('[aria-label="选择场景模板"]'),null); assert.equal(rows().length,2); assert.match(rows()[0]!.textContent ?? "",/模板a/); assert.match(rows()[1]!.textContent ?? "",/模板c/);
    await remove(1); await remove(0); assert.equal(rows().length,0); assert.ok([...dom.host.querySelectorAll<HTMLButtonElement>('button')].find(node=>node.textContent==="开始合成")!.disabled);
    await dom.file(dom.host.querySelector('[aria-label="选择批量图片"]') as HTMLInputElement, "new.png"); await dom.click("统一选模板…"); await dom.click("全选"); await dom.click("确定"); await dom.click("开始合成");
    assert.equal(inputs.length,1); assert.ok((rows()[0]!.querySelector('button[aria-label^="移除"]') as HTMLButtonElement).disabled);
    assert.ok((rows()[0]!.querySelector('button') as HTMLButtonElement).disabled);
  } finally { await act(async () => dom.root.unmount()); Object.assign(workbenchApi, original); Object.assign(globalThis, { FileReader: priorReader }); }
});

test("融景补齐：恢复先预览默认合并，覆盖与退出确认后仅提交一次并显示失败状态", async () => {
  const original = { ...workbenchApi }, dom = await rjFeatureDOM(), modes: string[] = [], commits: unknown[] = [];
  workbenchApi.getRongjingSettings = async () => rjDataSettings();
  workbenchApi.uploadRongjingRestoreArchive = async () => ({ archiveId: "archive", bytes: 4, sha256: "fixture" });
  workbenchApi.previewRongjingRestore = async input => { modes.push(input.mode); return { planId: input.mode, mode: input.mode, archiveSha256: "archive", targetSha256: "target", expiresAt: Date.now() + 60_000, changes: { added: ["a"], skipped: ["s"], replaced: ["r"], removed: [] }, preferences: { before: { cache: { autoCleanup: false, retentionDays: 30 }, ai: { model: "old" } }, after: { cache: { autoCleanup: false, retentionDays: 20 }, ai: { model: "new" } } }, warnings: [] }; };
  workbenchApi.commitRongjingRestore = async input => { commits.push(input); return { transactionId: "transaction", status: "recovery_required", recoveryId: "recovery", counts: { templates: 1, backgrounds: 1, collages: 0 } }; };
  try {
    await act(async () => dom.root.render(<RongjingSettings />));
    await dom.file(dom.host.querySelector('[aria-label="导入融景备份"]') as HTMLInputElement, "fixture.zip");
    assert.deepEqual(modes, ["merge"]); assert.equal(commits.length, 0);
    assert.ok([...document.querySelectorAll<HTMLButtonElement>("button")].find(value => value.textContent === "确认合并并恢复")?.disabled);
    const mode = document.querySelector('[aria-label="恢复方式"]') as HTMLButtonElement; await act(async () => mode.click()); await dom.click("覆盖融景管理的数据");
    assert.deepEqual(modes, ["merge", "replace"]); assert.equal(commits.length, 0);
    const gate = document.querySelector('[aria-label="预览恢复融景数据"] input[type="checkbox"]') as HTMLInputElement;
    await dom.check(gate); await dom.click("确认覆盖并恢复");
    assert.deepEqual(commits, [{ planId: "replace", confirm: true, otherInstancesClosed: true }]);
    assert.match(document.body.textContent ?? "", /恢复需要检查.*恢复副本/);
    assert.equal([...document.querySelectorAll<HTMLButtonElement>("button")].find(value => value.textContent === "确认覆盖并恢复")?.disabled, true);
  } finally { await act(async () => dom.root.unmount()); Object.assign(workbenchApi, original); }
});

test("融景补齐：缓存先统计与计划，明确确认后清理并保留活跃跳过信息", async () => {
  const original = { ...workbenchApi }, dom = await rjFeatureDOM(); let committed = 0;
  const stats = { totalCount: 4, totalBytes: 4096, expiredCount: 3, expiredBytes: 3072, activeCount: 1, rejectedCount: 0 };
  workbenchApi.getRongjingSettings = async () => rjDataSettings();
  workbenchApi.getRongjingCacheStats = async days => { assert.equal(days, 30); return stats; };
  workbenchApi.previewRongjingCacheCleanup = async () => ({ planId: "cache", expiresAt: Date.now() + 60_000, days: 30, stats, entries: [{ id: "a", bytes: 1024 }, { id: "b", bytes: 1024 }] });
  workbenchApi.commitRongjingCacheCleanup = async input => { committed++; assert.deepEqual(input, { planId: "cache", confirm: true }); return { removedCount: 2, removedBytes: 2048, retainedCount: 1, errors: [] }; };
  try {
    await act(async () => dom.root.render(<RongjingSettings />)); await dom.click("重新统计缓存"); await dom.click("预览清理计划");
    assert.equal(committed, 0); assert.match(document.body.textContent ?? "", /正在使用 1 项将跳过/); assert.match(document.body.textContent ?? "", /不等于实际释放/);
    await dom.click("确认清理"); assert.equal(committed, 1); assert.match(dom.host.textContent ?? "", /已移除 2 项.*保留 1 项/);
  } finally { await act(async () => dom.root.unmount()); Object.assign(workbenchApi, original); }
});

test("会话与数据·导入备份分块：图文合成恢复同样先预览默认合并，覆盖与退出确认后仅提交一次并显示失败状态", async () => {
  const original = { ...workbenchApi }, dom = await rjFeatureDOM(), modes: string[] = [], commits: unknown[] = [];
  workbenchApi.getRongjingSettings = async () => rjDataSettings();
  workbenchApi.uploadRongjingRestoreArchive = async () => ({ archiveId: "archive", bytes: 4, sha256: "fixture" });
  workbenchApi.previewRongjingRestore = async input => { modes.push(input.mode); return { planId: input.mode, mode: input.mode, archiveSha256: "archive", targetSha256: "target", expiresAt: Date.now() + 60_000, changes: { added: ["a"], skipped: ["s"], replaced: ["r"], removed: [] }, preferences: { before: { cache: { autoCleanup: false, retentionDays: 30 }, ai: { model: "old" } }, after: { cache: { autoCleanup: false, retentionDays: 20 }, ai: { model: "new" } } }, warnings: [] }; };
  workbenchApi.commitRongjingRestore = async input => { commits.push(input); return { transactionId: "transaction", status: "recovery_required", recoveryId: "recovery", counts: { templates: 1, backgrounds: 1, collages: 0 } }; };
  try {
    await act(async () => dom.root.render(<RongjingSettings slot="import" />));
    await dom.file(dom.host.querySelector('[aria-label="导入融景备份"]') as HTMLInputElement, "fixture.zip");
    assert.deepEqual(modes, ["merge"]); assert.equal(commits.length, 0);
    assert.ok([...document.querySelectorAll<HTMLButtonElement>("button")].find(value => value.textContent === "确认合并并恢复")?.disabled);
    const mode = document.querySelector('[aria-label="恢复方式"]') as HTMLButtonElement; await act(async () => mode.click()); await dom.click("覆盖融景管理的数据");
    assert.deepEqual(modes, ["merge", "replace"]); assert.equal(commits.length, 0);
    const gate = document.querySelector('[aria-label="预览恢复融景数据"] input[type="checkbox"]') as HTMLInputElement;
    await dom.check(gate); await dom.click("确认覆盖并恢复");
    assert.deepEqual(commits, [{ planId: "replace", confirm: true, otherInstancesClosed: true }]);
    assert.match(document.body.textContent ?? "", /恢复需要检查.*恢复副本/);
    assert.equal([...document.querySelectorAll<HTMLButtonElement>("button")].find(value => value.textContent === "确认覆盖并恢复")?.disabled, true);
  } finally { await act(async () => dom.root.unmount()); Object.assign(workbenchApi, original); }
});

test("会话与数据·清理数据分块：图文合成缓存同样先统计与计划，明确确认后清理并保留活跃跳过信息", async () => {
  const original = { ...workbenchApi }, dom = await rjFeatureDOM(); let committed = 0;
  const stats = { totalCount: 4, totalBytes: 4096, expiredCount: 3, expiredBytes: 3072, activeCount: 1, rejectedCount: 0 };
  workbenchApi.getRongjingSettings = async () => rjDataSettings();
  workbenchApi.getRongjingCacheStats = async days => { assert.equal(days, 30); return stats; };
  workbenchApi.previewRongjingCacheCleanup = async () => ({ planId: "cache", expiresAt: Date.now() + 60_000, days: 30, stats, entries: [{ id: "a", bytes: 1024 }, { id: "b", bytes: 1024 }] });
  workbenchApi.commitRongjingCacheCleanup = async input => { committed++; assert.deepEqual(input, { planId: "cache", confirm: true }); return { removedCount: 2, removedBytes: 2048, retainedCount: 1, errors: [] }; };
  try {
    await act(async () => dom.root.render(<RongjingSettings slot="cleanup" />)); await dom.click("重新统计缓存"); await dom.click("清理过期预览");
    assert.equal(committed, 0); assert.match(document.body.textContent ?? "", /正在使用 1 项将跳过/); assert.match(document.body.textContent ?? "", /不等于实际释放/);
    await dom.click("确认清理"); assert.equal(committed, 1); assert.match(dom.host.textContent ?? "", /已移除 2 项.*保留 1 项/);
  } finally { await act(async () => dom.root.unmount()); Object.assign(workbenchApi, original); }
});

test("融景补齐：水印预览防抖只收最新图与强度，项目切换取消并释放引用", async () => {
  const original = { ...workbenchApi }, dom = await rjFeatureDOM(), priorReader = globalThis.FileReader;
  class FixtureReader { result = "data:image/png;base64,AAAA"; onload?: () => void; readAsDataURL() { this.onload?.(); } }
  Object.assign(globalThis, { FileReader: FixtureReader });
  type Preview = Awaited<ReturnType<typeof workbenchApi.createRongjingPreview>>;
  const pending: { resolve: (value: Preview) => void; signal?: AbortSignal; projectId: string }[] = [], cancelled: string[] = [], leases: [string, boolean][] = [];
  workbenchApi.uploadRongjingSource = async (_project, _data, name) => ({ sourceId: name!, width: 100, height: 100, previewUrl: `/fixture/${name}` });
  workbenchApi.createRongjingPreview = (projectId, _input, signal) => new Promise(resolve => pending.push({ projectId, signal, resolve }));
  workbenchApi.cancelRongjingPreview = async (projectId, previewId) => { cancelled.push(previewId); return { projectId, previewId, kind: "dewatermark", status: "cancelled", expiresAt: Date.now() + 1000 }; };
  workbenchApi.setRongjingPreviewPlaying = async (_projectId, id, playing) => { leases.push([id, playing]); return { expiresAt: Date.now() + 1000 }; };
  const render = (projectId: string) => dom.root.render(<RongjingOperationPage active page="去水印" projectId={projectId} capabilities={rongjingCapabilities} onOpenSettings={() => undefined} onBackground={() => undefined} />);
  try {
    await act(async () => render("one"));
    const input = dom.host.querySelector('[aria-label="去水印导入图片"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { configurable: true, value: [new File(["png"], "first.png", { type: "image/png" }), new File(["png"], "second.png", { type: "image/png" })] });
    await act(async () => input.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
    await dom.wait(280); assert.equal(pending.length, 1);
    await dom.click("强"); assert.equal(pending[0]!.signal?.aborted, true); await dom.wait(280); assert.equal(pending.length, 2);
    await act(async () => pending[1]!.resolve({ projectId: "one", previewId: "latest", kind: "dewatermark", status: "completed", previewUrl: "/preview/latest", expiresAt: Date.now() + 1000 }));
    await act(async () => pending[0]!.resolve({ projectId: "one", previewId: "stale", kind: "dewatermark", status: "running", expiresAt: Date.now() + 1000 }));
    assert.ok(dom.host.querySelector('img[src="/preview/latest"]')); assert.equal(dom.host.querySelector('img[src="/preview/stale"]'), null); assert.ok(cancelled.includes("stale"));
    assert.ok(leases.some(([id, playing]) => id === "latest" && playing));
    await dom.click("second.png"); await dom.wait(280); assert.equal(pending.length, 3);
    await act(async () => render("two")); assert.equal(pending[2]!.signal?.aborted, true); assert.equal(dom.host.querySelector('img[src="/preview/latest"]'), null);
    await act(async () => pending[2]!.resolve({ projectId: "one", previewId: "old-project", kind: "dewatermark", status: "running", expiresAt: Date.now() + 1000 }));
    assert.ok(cancelled.includes("old-project")); assert.ok(leases.some(([id, playing]) => id === "latest" && !playing));
  } finally { await act(async () => dom.root.unmount()); Object.assign(workbenchApi, original); Object.assign(globalThis, { FileReader: priorReader }); }
});

test("融景补齐：960预览只用前两页首屏幕模板，播放关闭释放且不触正式任务", async () => {
  const original = { ...workbenchApi }, dom = await rjFeatureDOM(), priorReader = globalThis.FileReader, previewInputs: unknown[] = [], leases: boolean[] = []; let formal = 0, cancels = 0;
  class FixtureReader { result = "data:image/png;base64,AAAA"; onload?: () => void; readAsDataURL() { this.onload?.(); } }
  Object.assign(globalThis, { FileReader: FixtureReader });
  workbenchApi.uploadRongjingSource = async (_project, _data, name) => ({ sourceId: name!, width: 100, height: 100, previewUrl: `/fixture/${name}` });
  workbenchApi.createRongjingPreview = async (projectId, input) => { previewInputs.push(input); return { projectId, previewId: "short", kind: "page-video", status: "completed", previewUrl: "/preview/short.mp4", width: 960, height: 720, expiresAt: Date.now() + 1000 }; };
  workbenchApi.setRongjingPreviewPlaying = async (_project, _id, playing) => { leases.push(playing); return { expiresAt: Date.now() + 1000 }; };
  workbenchApi.cancelRongjingPreview = async (projectId, previewId) => { cancels++; return { projectId, previewId, kind: "page-video", status: "cancelled", expiresAt: Date.now() + 1000 }; };
  workbenchApi.runRongjingOperation = async () => { formal++; throw new Error("正式任务不应触发"); };
  const templates = ["first", "second"].map(key => ({ key, name: key, category: "教室", templateType: "screen" as const, points: [], outputWidth: 0, outputHeight: 0, width: 100, height: 100, backgroundUrl: "/fixture.png" }));
  try {
    await act(async () => dom.root.render(<RongjingVideoPage active projectId="fixture" capabilities={rongjingCapabilities} templates={templates} onModeChange={() => undefined} />));
    const fileInput = dom.host.querySelector('[aria-label="选择视频或页面图片"]') as HTMLInputElement;
    Object.defineProperty(fileInput, "files", { configurable: true, value: ["1.png", "2.png", "3.png"].map(name => ({ name, size: 4 })) });
    await act(async () => fileInput.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
    await dom.click("统一选模板…"); await dom.click("全选"); await dom.click("确定"); await dom.click("预览翻页"); await dom.wait(10);
    assert.equal(previewInputs.length, 1); const input = previewInputs[0] as { kind: string; sources: unknown[]; templateKeys: string[] }; assert.equal(input.kind, "page-video"); assert.equal(input.sources.length, 2); assert.deepEqual(input.templateKeys, ["first"]);
    const video = dom.host.querySelector('[aria-label="翻页预览视频"]')!; await act(async () => video.dispatchEvent(new dom.window.Event("play", { bubbles: true }))); assert.ok(leases.includes(true));
    await dom.click("关闭预览"); assert.equal(dom.host.querySelector('[aria-label="翻页预览视频"]'), null); assert.equal(leases.at(-1), false); assert.equal(formal, 0); assert.equal(cancels, 0);
    workbenchApi.createRongjingPreview = async (projectId, input) => { previewInputs.push(input); return { projectId, previewId: "generating", kind: "page-video", status: "running", expiresAt: Date.now() + 1000 }; };
    await dom.click("预览翻页"); await dom.wait(10); await dom.click("停止预览"); assert.equal(cancels, 1); assert.equal(formal, 0);
  } finally { await act(async () => dom.root.unmount()); Object.assign(workbenchApi, original); Object.assign(globalThis, { FileReader: priorReader }); }
});

test("模板库加载错误与自动识别错误分离", async () => {
  const original = { ...workbenchApi }, previousReader = globalThis.FileReader;
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { value: { protocol: "http:" } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  class FixtureReader { result = "data:image/png;base64,AAAA"; onload?: () => void; readAsDataURL() { this.onload?.(); } }
  Object.assign(globalThis, { FileReader: FixtureReader });
  workbenchApi.getRongjingWorkspace = async () => ({ available: true, capabilities: { ...rongjingCapabilities, office: false, collage: false }, templates: [] });
  workbenchApi.uploadRongjingWorkspaceBackground = async () => ({ backgroundId: "fixture-bg", width: 100, height: 100, previewUrl: "/fixture/bg.png" });
  workbenchApi.detectRongjingTemplate = async () => { throw new Error("未找到可靠四角"); };
  const host = document.createElement("div"); document.body.append(host);
  const { createRoot } = await import("react-dom/client"); let root = createRoot(host);
  try {
    await act(async () => root.render(<RongjingModule projectId="fixture" onOpenSettings={() => undefined} />));
    assert.equal(host.querySelector('[aria-label="模板库"]')?.textContent, "暂无模板");
    const input = host.querySelector('[aria-label="选择背景图片"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [{ name: "background.png", size: 4 }] });
    await act(async () => input.dispatchEvent(new window.Event("change", { bubbles: true })));
    const detect = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "自动识别")!;
    assert.equal(detect.disabled, false);
    await act(async () => detect.click());
    assert.equal(host.querySelector('[aria-label="模板库"]')?.textContent, "暂无模板");
    assert.ok([...host.querySelectorAll('[role="alert"]')].some(node => node.textContent === "未找到可靠四角"));
    assert.equal(host.textContent?.includes("模板读取失败"), false);

    await act(async () => root.unmount());
    workbenchApi.getRongjingWorkspace = async () => { throw new Error("模板列表读取异常"); };
    root = createRoot(host);
    await act(async () => root.render(<RongjingModule projectId="fixture" onOpenSettings={() => undefined} />));
    assert.equal(host.querySelector('[aria-label="模板库"]')?.textContent, "模板读取失败");
    assert.ok([...host.querySelectorAll('[role="alert"]')].some(node => node.textContent === "模板列表读取异常"));
  } finally { await act(async () => root.unmount()); Object.assign(workbenchApi, original); Object.assign(globalThis, { FileReader: previousReader }); }
});

test("融景保留六页、草稿与宿主设置；桌面选择 JPG 后可分配模板并开始合成", async () => {
  const original = { ...workbenchApi };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { value: { protocol: "http:", hostname: "127.0.0.1", port: "3000" } });
  Object.defineProperty(window, "top", { configurable: true, value: window });
  const jpg = createCanvas(100, 100).toBuffer("image/jpeg");
  const output = "/fixture/export";
  Object.defineProperty(window, "tuyanDesktop", { configurable: true, value: {
    selectInput: async () => ({ directory: null, files: [{ name: "家长会.jpg", relativePath: "", data: new Uint8Array(jpg) }] }),
    selectDirectory: async (_title: string, _initial: string | undefined, slot: string) => {
      assert.equal(slot, "batch-output");
      return output;
    },
    rongjingExportDirectory: async () => null,
  } });
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const previousReader = globalThis.FileReader;
  class FixtureReader { result = `data:application/octet-stream;base64,${jpg.toString("base64")}`; onload?: () => void; readAsDataURL() { this.onload?.(); } }
  Object.assign(globalThis, { FileReader: FixtureReader });
  workbenchApi.getRongjingWorkspace = async () => ({ available: true, capabilities: rongjingCapabilities, templates: [{ key: "template-a", name: "教室模板", category: "教室场景", templateType: "screen", points: [[0,0],[99,0],[99,99],[0,99]], outputWidth: 0, outputHeight: 0, width: 100, height: 100, backgroundUrl: "/fixture/bg.png" }] });
  let uploads = 0, starts = 0;
  workbenchApi.getRongjingOfficeBackends = async () => ({ backends: ["libreoffice"] });
  workbenchApi.getRongjingCollageTemplates = async () => ({ templates: [] });
  workbenchApi.uploadRongjingSource = async (_project, data, name) => {
    assert.ok(data instanceof File);
    assert.equal(data.type, "");
    assert.equal(name, "家长会.jpg");
    assert.deepEqual(Buffer.from(await data.arrayBuffer()), jpg);
    uploads++;
    return { sourceId: "source-a", width: 100, height: 100, previewUrl: "/fixture/source.jpg" };
  };
  workbenchApi.startRongjingJob = async (projectId, input) => { starts++; assert.equal(projectId, "project-a"); assert.equal(input.outputDirectory, output); assert.deepEqual(input.groups[0]?.templateKeys, ["template-a"]); assert.deepEqual(input.groups[0]?.sources, [{ sourceId: "source-a" }]); return { id: "job-a", projectId, status: "completed", total: 1, completed: 1, results: [{ id: "result-a", groupId: input.groups[0]!.id, templateKey: "template-a", artifactId: "result-a", imagePath: "visuals/result.jpg", previewUrl: "" }] }; };
  const host = document.createElement("div"); document.body.append(host);
  const { createRoot } = await import("react-dom/client"), root = createRoot(host);
  const click = async (label: string) => { const node = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === label)!; assert.ok(node, label); await act(async () => node.click()); };
  try {
    await act(async () => root.render(<RongjingModule projectId="project-a" onOpenSettings={() => undefined} />));
    assert.equal(host.querySelectorAll('.rj-nav button').length, 6);
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>('[aria-label="模板库"] button')].find(node => node.textContent?.includes("教室模板"))!.click()); assert.ok(host.querySelector('[aria-label="模板角点画布"]'));
    for (const page of ["资料导出", "拼图", "AI 背景", "去水印"]) { await click(page); const visible = [...host.querySelectorAll<HTMLElement>('.rj-page-content')].find(node => !node.hasAttribute("hidden")); assert.ok(visible?.textContent?.includes(page === "AI 背景" ? "AI 背景图" : page === "资料导出" ? "资料类型" : page)); }
    await click("模板配置"); assert.equal((host.querySelector('input[placeholder="例如：手机竖屏"]') as HTMLInputElement).value, "教室模板");
    assert.equal([...host.querySelectorAll(".rj-nav button")].some(button => button.textContent === "设置"), false);
    await click("批量导出"); await click("图片批量");
    await click("选择图片");
    assert.equal(uploads, 1);
    assert.match(host.textContent ?? "", /已导入 1 张图片/);
    await click("统一选模板…");
    const all = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "全选")!;
    await act(async () => all.click());
    const confirm = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "确定")!;
    await act(async () => confirm.click());
    const batch = host.querySelector<HTMLElement>(".rj-parameters--batch")!;
    assert.ok([...batch.querySelectorAll("button")].find(button => button.textContent === "开始合成")?.disabled);
    assert.doesNotMatch(batch.querySelector(".rj-output-folder")?.textContent ?? "", /当前项目/);
    await act(async () => batch.querySelector<HTMLButtonElement>(".rj-output-folder button")!.click());
    assert.match(batch.querySelector(".rj-output-folder")?.textContent ?? "", /\/fixture\/export/);
    await click("开始合成");
    assert.equal(starts, 1); assert.equal(host.querySelector('img[alt="合成结果"]'), null); assert.match(host.textContent ?? "", /合成完成/);
  } finally { await act(async () => root.unmount()); Object.assign(workbenchApi, original); Object.assign(globalThis, { FileReader: previousReader }); Reflect.deleteProperty(window, "tuyanDesktop"); }
});

test("角点画布按图像坐标放点、拖动并右键撤销", async () => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.append(host);
  const { createRoot } = await import("react-dom/client"), root = createRoot(host); let points: number[][] = [];
  function render() { root.render(<CornerCanvas background={{ previewUrl: "/bg.png", width: 100, height: 100 }} points={points} onChange={next => { points = next; render(); }} />); }
  try {
    await act(async () => render()); const svg = host.querySelector("svg")!;
    Object.defineProperty(svg, "getBoundingClientRect", { configurable: true, value: () => ({ left: 0, top: 0, width: 100, height: 100 }) });
    async function pointer(type: string, x: number, y: number) { const event = new window.Event(type, { bubbles: true }); Object.assign(event, { clientX: x, clientY: y, button: 0, pointerId: 1 }); await act(async () => svg.dispatchEvent(event)); }
    await pointer("pointerdown", 10, 10); assert.deepEqual(points, [[10,10]]);
    await pointer("pointerdown", 10, 10); await pointer("pointermove", 22, 25); await pointer("pointerup", 22, 25); assert.deepEqual(points, [[22,25]]);
    await act(async () => svg.dispatchEvent(new window.Event("contextmenu", { bubbles: true, cancelable: true }))); assert.deepEqual(points, []);
    Object.defineProperty(svg, "getBoundingClientRect", { configurable: true, value: () => ({ left: 0, top: 0, width: 100, height: 200 }) });
    await pointer("pointerdown", 20, 10); assert.deepEqual(points, [], "留白区域不放置角点");
  } finally { await act(async () => root.unmount()); }
});

test("融景设置使用内置会话，保存缓存不携带旧出图API配置", async () => {
  const original = { ...workbenchApi }, calls: unknown[] = [];
  const settings = { ai: { baseUrl: "https://example.com/v1", model: "image-model", apiKeyConfigured: true }, cache: { autoCleanup: false, retentionDays: 30 }, capabilities: { secretStorage: true, cacheCleanup: false, backup: false, restore: false, clearData: false, skillInstall: false } };
  workbenchApi.getRongjingSettings = async () => settings;
  workbenchApi.updateRongjingSettings = async patch => { calls.push(patch); return settings; };
  workbenchApi.setIntegrationSecret = (async (kind: string, name: string, value: string | null) => { calls.push({ kind, name, value }); return settings; }) as typeof workbenchApi.setIntegrationSecret;
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"), root = createRoot(host);
  try {
    await act(async () => root.render(<RongjingSettings />));
    const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === label)!;
    await act(async () => button("保存缓存设置").click());
    assert.deepEqual(calls[0], { cache: settings.cache });
    assert.equal(host.querySelector('[aria-label="API Key"]'), null); assert.doesNotMatch(host.textContent ?? "", /AI 背景图/); assert.equal(calls.length, 1);
    assert.equal(button("导入备份 (.zip)").disabled, true);
  } finally { await act(async () => root.unmount()); Object.assign(workbenchApi, original); }
});

test("文件夹按原直属分组过滤并导入；设置不再提供独立出图API", async () => {
  const original = { ...workbenchApi }, priorReader = globalThis.FileReader;
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  class FixtureReader { result = "data:image/png;base64,AAAA"; onload?: () => void; readAsDataURL() { this.onload?.(); } }
  Object.assign(globalThis, { FileReader: FixtureReader });
  workbenchApi.getRongjingWorkspace = async () => ({ available: true, capabilities: rongjingCapabilities, templates: [] });
  const uploaded: string[] = [], saved: unknown[] = [];
  workbenchApi.uploadRongjingSource = async (_project, _data, name) => { uploaded.push(name!); return { sourceId: `source-${uploaded.length}`, width: 100, height: 100, previewUrl: "/fixture/source.png" }; };
  const settings = { ai: { baseUrl: "https://example.com/v1", model: "image-model", apiKeyConfigured: false }, cache: { autoCleanup: false, retentionDays: 30 }, capabilities: { secretStorage: true, cacheCleanup: false, backup: false, restore: false, clearData: false, skillInstall: false } };
  workbenchApi.getRongjingSettings = async () => settings;
  workbenchApi.updateRongjingSettings = async patch => { saved.push(patch); return settings; };
  workbenchApi.setIntegrationSecret = (async (kind: string, name: string, value: string | null) => { saved.push({ kind, name, value }); return settings; }) as typeof workbenchApi.setIntegrationSecret;
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"), root = createRoot(host);
  const click = async (label: string) => { const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === label)!; assert.ok(button); await act(async () => button.click()); };
  try {
    await act(async () => root.render(<RongjingModule projectId="fixture" onOpenSettings={() => undefined} />)); await click("批量导出");
    const input = host.querySelector('[aria-label="选择图片文件夹"]') as HTMLInputElement;
    assert.ok(input.hasAttribute("webkitdirectory"));
    const files = ["课程/组2/10.png", "课程/组2/2.jpg", "课程/组1/1.PNG", "课程/组1/._2.png", "课程/组1/~$3.jpg", "课程/.隐藏/4.png", "课程/组1/notes.txt", "课程/root.png", "课程/组1/更深/5.png"].map(webkitRelativePath => ({ webkitRelativePath, name: webkitRelativePath.split("/").at(-1)!, size: 4 }));
    Object.defineProperty(input, "files", { value: files });
    await act(async () => input.dispatchEvent(new window.Event("change", { bubbles: true })));
    assert.deepEqual(uploaded, ["1.PNG", "2.jpg", "10.png"]); assert.match(host.textContent ?? "", /已导入 3 张图片，2 组；跳过 6 项/);
    assert.deepEqual([...host.querySelectorAll("tbody tr td:first-child")].map(node => node.childNodes[0]?.textContent), ["组1", "组2"]);
    await act(async () => root.render(<RongjingSettings />));
    assert.equal(host.querySelector('[aria-label="连接 JSON"]'), null);
    assert.equal(host.querySelector('[aria-label="API Key"]'), null);
    assert.deepEqual(saved, []);
  } finally { await act(async () => root.unmount()); Object.assign(workbenchApi, original); Object.assign(globalThis, { FileReader: priorReader }); }
});

test("新增原业务页按类型提交受控任务，模板检测预览与移除使用当前模板key", async () => {
  const original = { ...workbenchApi }, priorReader = globalThis.FileReader;
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  class FixtureReader { result = "data:image/png;base64,AAAA"; onload?: () => void; readAsDataURL() { this.onload?.(); } }
  Object.assign(globalThis, { FileReader: FixtureReader });
  const calls: unknown[] = [];
  workbenchApi.getRongjingWorkspace = async () => ({ available: true, capabilities: rongjingCapabilities, templates: [{ key: "known", name: "原模板", category: "教室场景", templateType: "screen", points: [[0,0],[99,0],[99,99],[0,99]], outputWidth: 0, outputHeight: 0, width: 100, height: 100, backgroundUrl: "/fixture/bg.png" }] });
  workbenchApi.getRongjingOfficeBackends = async () => ({ backends: ["libreoffice"] });
  workbenchApi.getRongjingCollageTemplates = async () => ({ templates: [] });
  workbenchApi.detectRongjingTemplate = async input => { calls.push(input); return { points: [[1,1],[98,1],[98,98],[1,98]], width: 100, height: 100 }; };
  workbenchApi.uploadRongjingWorkspaceBackground = async () => ({ backgroundId: "uploaded-bg", width: 100, height: 100, previewUrl: "/fixture/upload.png" });
  workbenchApi.previewRongjingTemplate = async input => { calls.push(input); return { previewId: "preview", previewUrl: "/fixture/preview.png" }; };
  workbenchApi.trashRongjingTemplate = async (key, confirm) => { calls.push({ key, confirm }); return { ok: true }; };
  workbenchApi.uploadRongjingAsset = async (_project, file, kind) => ({ assetId: "asset-a", name: file.name, kind, bytes: 4 });
  workbenchApi.runRongjingOperation = async (projectId, input) => { calls.push(input); return { id: `job-${input.kind}`, projectId, kind: input.kind, status: "completed", total: 1, completed: 1, results: [{ id: "result", groupId: "group", templateKey: "", artifactId: "result", imagePath: "visuals/result.png", previewUrl: "/fixture/result.png" }] }; };
  workbenchApi.useRongjingResultAsBackground = async () => ({ backgroundId: "generated-bg", width: 100, height: 100, previewUrl: "/fixture/generated.png" });
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"), root = createRoot(host);
  const click = async (label: string, global = false) => { const buttons = (global ? document : host).querySelectorAll<HTMLButtonElement>("button"); const button = [...buttons].find(node => node.textContent === label)!; assert.ok(button, label); assert.equal(button.disabled, false, label); await act(async () => button.click()); };
  async function fileChange(input: HTMLInputElement, name: string) { Object.defineProperty(input, "files", { configurable: true, value: [{ name, size: 4 }] }); await act(async () => input.dispatchEvent(new window.Event("change", { bubbles: true }))); }
  try {
    await act(async () => root.render(<RongjingModule projectId="fixture" onOpenSettings={() => undefined} />));
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>('[aria-label="模板库"] button')].find(node => node.textContent?.includes("原模板"))!.click()); await click("自动识别"); assert.deepEqual(calls[0], { templateKey: "known", templateType: "screen" });
    const previewFile = host.querySelector<HTMLInputElement>('input[aria-label="选择预览图片"]')!;
    await fileChange(previewFile, "slide.png"); await click("嵌入效果"); await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); }); assert.ok(host.querySelector('img[alt="嵌入预览"]'));
    await click("批量删除"); await click("删除所选（1）", true); await click("确认移除", true); assert.ok(calls.some(value => typeof value === "object" && value !== null && "key" in value && value.key === "known"));
    await click("资料导出"); const office = [...host.querySelectorAll<HTMLElement>('.rj-page-content')].find(node => !node.hidden)!;
    await fileChange(office.querySelector('input[type="file"]') as HTMLInputElement, "fixture.pptx"); await click("开始导出");
    assert.ok(calls.some(value => typeof value === "object" && value !== null && "kind" in value && value.kind === "office"));
    await click("AI 背景"); await click("开始生成"); assert.ok(calls.some(value => typeof value === "object" && value !== null && "kind" in value && value.kind === "ai-background"));
    const selectResult = host.querySelector('.rj-ai-selection input') as HTMLInputElement;
    Object.defineProperty(selectResult, "checked", { configurable: true, writable: true, value: true });
    await act(async () => selectResult.dispatchEvent(new window.Event("click", { bubbles: true }))); await click("保存选中 → 跳转标注角点");
    assert.equal(host.querySelector('.rj-nav [aria-current="page"]')?.textContent, "模板配置");
    assert.equal(host.querySelector('[aria-label="模板角点画布"] image')?.getAttribute("href"), "/fixture/generated.png");
  } finally { await act(async () => root.unmount()); Object.assign(workbenchApi, original); Object.assign(globalThis, { FileReader: priorReader }); }
});

test("视频保留逐行模板；停止当前任务后不启动下一行", async () => {
  const original = { ...workbenchApi };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  workbenchApi.uploadRongjingAsset = async (_project, file, kind) => ({ assetId: file.name, name: file.name, kind, bytes: 10 });
  const calls: { assetIds: string[]; templateKeys: string[] }[] = []; let stopMode = false, cancelled = false;
  workbenchApi.runRongjingOperation = async (projectId, input) => { assert.equal(input.kind, "video"); if (input.kind === "video") calls.push({ assetIds: input.assetIds, templateKeys: input.templateKeys }); return { id: "video-job", projectId, status: stopMode ? "running" : "completed", total: 1, completed: stopMode ? 0 : 1, results: [] }; };
  workbenchApi.cancelRongjingJob = async (projectId, id) => { cancelled = true; return { id, projectId, status: "cancelled", total: 1, completed: 0, results: [] }; };
  workbenchApi.getRongjingJob = async (projectId, id) => ({ id, projectId, status: cancelled ? "cancelled" : "running", total: 1, completed: 0, results: [] });
  const templates = ["A", "B"].map(key => ({ key, name: key, category: "教室", templateType: "screen" as const, points: [[0,0],[9,0],[9,9],[0,9]], outputWidth: 0, outputHeight: 0, width: 10, height: 10, backgroundUrl: "/fixture.png" }));
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"), root = createRoot(host);
  const click = async (label: string) => { const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(value => value.textContent === label)!; assert.ok(button, label); await act(async () => button.click()); };
  try {
    await act(async () => root.render(<RongjingVideoPage projectId="fixture" capabilities={rongjingCapabilities} templates={templates} onModeChange={() => undefined} />));
    const file = host.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(file, "files", { value: [{ name: "1.mp4", size: 10 }, { name: "2.mp4", size: 10 }] });
    await act(async () => file.dispatchEvent(new window.Event("change", { bubbles: true })));
    for (let index = 0; index < 2; index++) {
      const rowButton = host.querySelectorAll<HTMLButtonElement>("tbody tr td button")[index]!;
      await act(async () => rowButton.click());
      const checkbox = document.querySelectorAll<HTMLInputElement>('.rj-picker input[type="checkbox"]')[index]!;
      Object.defineProperty(checkbox, "checked", { configurable: true, writable: true, value: true });
      await act(async () => checkbox.dispatchEvent(new window.Event("click", { bubbles: true }))); await click("确定");
    }
    await click("开始合成"); assert.deepEqual(calls, [{ assetIds: ["1.mp4"], templateKeys: ["A"] }, { assetIds: ["2.mp4"], templateKeys: ["B"] }]);
    stopMode = true; await click("开始合成"); await click("停止");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 750)); });
    assert.equal(cancelled, true); assert.equal(calls.length, 3, "取消后未启动第2行");
  } finally { await act(async () => root.unmount()); Object.assign(workbenchApi, original); }
});

test("批量删除保留多选，单项失败时继续处理其余项并强制刷新列表且关闭确认窗", async () => {
  const original = { ...workbenchApi };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  let store = ["t1", "t2", "t3"].map(key => ({ key, name: `模板-${key}`, category: "桌面显示器", templateType: "screen" as const, points: [[0,0],[9,0],[9,9],[0,9]], outputWidth: 0, outputHeight: 0, width: 10, height: 10, backgroundUrl: `/fixture/${key}.png` }));
  const trashed: string[] = [];
  workbenchApi.getRongjingWorkspace = async () => ({ available: true, capabilities: rongjingCapabilities, templates: store });
  workbenchApi.trashRongjingTemplate = async key => {
    trashed.push(key);
    if (key === "t2") throw new Error("模板不存在或已被移除");
    store = store.filter(item => item.key !== key);
    return { ok: true };
  };
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"), root = createRoot(host);
  const click = async (label: string, global = false) => { const button = [...(global ? document : host).querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === label)!; assert.ok(button, label); await act(async () => button.click()); };
  try {
    await act(async () => root.render(<RongjingModule projectId="fixture" onOpenSettings={() => undefined} />));
    const items = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="模板库"] button')];
    await act(async () => items[0]!.click());
    const shiftClick = Object.assign(new window.Event("click", { bubbles: true }), { shiftKey: true });
    await act(async () => { items[2]!.dispatchEvent(shiftClick); });
    await click("批量删除");
    await click("删除所选（3）", true);
    await click("确认移除", true);
    assert.deepEqual(trashed, ["t1", "t2", "t3"]);
    assert.equal(document.querySelector('[aria-label="确认删除模板"]'), null, "完成后应强制关闭确认窗");
    assert.match(host.textContent ?? "", /已移除 2 个模板/);
    assert.match(host.textContent ?? "", /1 个模板移除失败/);
    assert.equal(host.querySelectorAll('[aria-label="模板库"] button').length, 1, "列表已刷新为仅剩失败项");
  } finally { await act(async () => root.unmount()); Object.assign(workbenchApi, original); }
});

test("拼图布局与自动适配：铺满模式按 3:4 画布直切避免白柱，自动适配兼顾横图比例与大图集", async () => {
  const { collageLayout, autoFitCollageGrid } = await import("@core/collage-layout.js");
  const coverGrid = collageLayout({
    name: "测试", layout: "grid", rows: 2, cols: 1, gap: 4, padding: 0,
    backgroundColor: "#FFFFFF", cellAspectRatio: 0, outputWidth: 1920, outputHeight: 2560, outputCount: 1,
  }, 16 / 9, { fitMode: "cover" });
  assert.equal(coverGrid.width, 1920);
  assert.equal(coverGrid.height, 2560);
  assert.equal(coverGrid.cells.length, 2);
  assert.equal(Math.round(coverGrid.cells[0]!.height), 1278);

  const coverHero = collageLayout({
    name: "测试上大图", layout: "hero", rows: 3, cols: 2, gap: 4, padding: 0,
    backgroundColor: "#FFFFFF", cellAspectRatio: 0, outputWidth: 1920, outputHeight: 2560, outputCount: 1,
  }, 16 / 9, { fitMode: "cover" });
  assert.equal(coverHero.height, 2560);
  assert.equal(coverHero.cells.length, 7);
  assert.ok(coverHero.cells[0]!.height > coverHero.cells[1]!.height * 2, "上大图主区应大于下方单格");

  const fitLarge = autoFitCollageGrid(43, 1, "grid", 16 / 9, 3 / 4);
  assert.ok(fitLarge.rows >= 2 && fitLarge.rows <= 4 && fitLarge.cols >= 1 && fitLarge.cols <= 3, `意外行列: ${JSON.stringify(fitLarge)}`);
});

test("拼图升级：桌面原生导 PPT 直接灌图、三段文字模式与角度调节、常用文字下拉删除及打开文件夹", async () => {
  const original = { ...workbenchApi };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  Object.defineProperty(window, "top", { configurable: true, value: window });
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "127.0.0.1", port: "53818", href: "http://127.0.0.1:53818/", origin: "http://127.0.0.1:53818" } });
  const revealed: Array<{ projectId?: string | null; slot?: string; directory: string }> = [];
  let savedStore = ["语文《课文名》\n课件PPT＋逐字稿", "我发现\n这样教\n思路好清晰"];
  (window as unknown as { tuyanDesktop?: unknown }).tuyanDesktop = {
    selectDirectory: async () => "/fixture/custom-collage",
    openExternal: async () => undefined,
    revealPath: async () => undefined,
    importRongjingPresentation: async (projectId: string) => ({
      project: projectId,
      group: "五年级上册第八单元复习",
      files: [{ sourceId: "s-1.png", name: "第 1 页.png" }, { sourceId: "s-2.png", name: "第 2 页.png" }],
    }),
    revealRongjingOutput: async (opts: { projectId?: string | null; slot?: string; directory: string }) => { revealed.push(opts); },
  };
  workbenchApi.getRongjingCommonTexts = async () => ({ texts: savedStore });
  workbenchApi.saveRongjingCommonTexts = async texts => { savedStore = texts; return { texts }; };
  workbenchApi.getRongjingCollageTemplates = async () => ({ templates: [] });
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"), root = createRoot(host);
  const click = async (label: string) => { const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === label)!; assert.ok(button, label); await act(async () => button.click()); };
  try {
    await act(async () => root.render(<RongjingOperationPage page="拼图" projectId="proj-1" projectPath="/Users/demo/融景" capabilities={rongjingCapabilities} onOpenSettings={() => undefined} onBackground={() => undefined} />));
    // 1. 桌面端原生导入 PPT 直接写入缩略图
    await click("导入 PPT");
    assert.match(host.textContent ?? "", /五年级上册第八单元复习/);
    assert.match(host.textContent ?? "", /已选 2 \/ 2 张图片/);
    assert.equal(host.querySelectorAll(".rj-thumbnail-item").length, 2);

    // 2. 拼图文字三段开关 + 旋转角度 + 常用文字用下拉而非多行大卡片
    assert.equal(host.querySelector(".rj-saved-texts"), null, "不应再用丑陋的多行卡片堆叠常用文字");
    assert.ok(host.querySelector('[aria-label="文字旋转角度"]'), "应提供旋转角度滑块");
    await click("回正");
    assert.equal((host.querySelector('[aria-label="文字旋转角度"]') as HTMLInputElement).value, "0");
    await click("不加文字");
    assert.equal(host.querySelector('[aria-label="拼图文字"]'), null, "选择不加文字后应收起文字编辑控件");
    await click("黄底高亮条");
    assert.ok(host.querySelector('[aria-label="拼图文字"]'), "切回黄底高亮条后恢复文字编辑");

    // 3. 保存位置展示当前项目真实子路径并支持一键打开文件夹
    assert.match(host.textContent ?? "", /融景\/visuals\/拼图/);
    await click("打开文件夹");
    assert.equal(revealed.length, 1);
    assert.equal(revealed[0]?.directory, "/Users/demo/融景/visuals/拼图");
    assert.equal(revealed[0]?.slot, "collage-output");
  } finally {
    await act(async () => root.unmount());
    delete (window as unknown as { tuyanDesktop?: unknown }).tuyanDesktop;
    Object.assign(workbenchApi, original);
  }
});

test("翻页视频音乐库导入直接传 File 二进制流，不再先传 kind=audio 撞 400", async () => {
  const original = { ...workbenchApi };
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const received: Array<File | string> = [];
  let assetUploads = 0;
  workbenchApi.listRongjingMusic = async () => ({ tracks: [] });
  workbenchApi.uploadRongjingAsset = async (_p, file, kind) => { assetUploads++; return { assetId: file.name, name: file.name, kind, bytes: 10 }; };
  workbenchApi.importRongjingMusic = async (_p, fileOrId) => { received.push(fileOrId); return { tracks: [{ id: "t1", name: "课堂轻音乐.mp3", duration: 60 }] }; };
  const host = document.createElement("div"); document.body.append(host); const { createRoot } = await import("react-dom/client"), root = createRoot(host);
  const click = async (label: string) => { const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === label)!; assert.ok(button, label); await act(async () => button.click()); };
  try {
    await act(async () => root.render(<RongjingVideoPage projectId="proj-1" projectPath="/Users/demo/融景" capabilities={rongjingCapabilities} templates={[]} onModeChange={() => undefined} />));
    await click("音乐库…");
    const inputs = [...document.querySelectorAll<HTMLInputElement>('.rj-picker input[type="file"]')];
    const audioFile = { name: "课堂轻音乐.mp3", size: 1024 } as unknown as File;
    Object.defineProperty(inputs[0]!, "files", { value: [audioFile] });
    await act(async () => inputs[0]!.dispatchEvent(new window.Event("change", { bubbles: true })));
    assert.equal(assetUploads, 0, "导入音乐不应再调 uploadRongjingAsset");
    assert.equal(received.length, 1);
    assert.equal(received[0], audioFile);
  } finally { await act(async () => root.unmount()); Object.assign(workbenchApi, original); }
});
