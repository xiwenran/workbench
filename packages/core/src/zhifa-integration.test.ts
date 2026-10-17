import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ZhifaIntegrationService, type ZhifaIntegrationOptions, type ZhifaRuntime, type ZhifaRuntimeConfig, type ZhifaWorkspaceState, type ZhifaImportInput } from "./zhifa-integration.js";

const output = path.resolve(".tmp/full-integration-20261017/zhifa");
const runtimeModule = await import(pathToFileURL(path.resolve("vendor/zhifa/integration-runtime.mjs")).href);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Xs8AAAAASUVORK5CYII=", "base64");
const config = (): ZhifaRuntimeConfig => ({ feishu: { appId: "fixture-app", appSecret: "fixture-secret", appToken: "fixture-base", tableId: "fixture-table", tables: { xiaohongshu: { appToken: null, tableId: "" }, douyin: { appToken: null, tableId: "" } } }, writing: { enabled: true, provider: "openai", apiBaseUrl: "https://example.invalid/v1", model: "fixture-model", apiKey: "fixture-writing" }, yixiaoer: { teamId: "fixture-team", clientId: "", apiKey: "fixture-key" }, schedule: { periods: [], isMasterPublisher: false }, defaultMusic: null });
function workspace(sourceIds: string[]): ZhifaWorkspaceState { return { schemaVersion: 1, sourceIds, activeTopic: "", selectedNoteKey: "", accounts: [{ label: "账号甲", platform: "xiaohongshu", storeGroup: "店铺甲" }], windows: [{ start: "09:00", end: "18:00" }], intervalMin: 30, startDate: "2026-11-01", assignments: {}, topicOverrides: {}, noteDrafts: {} }; }
async function fixture(options: { unknownCreate?: boolean; fingerprintError?: boolean; fakeScheduler?: boolean } = {}) {
  await fs.mkdir(output, { recursive: true }); const root = await fs.mkdtemp(path.join(output, "fixture-"));
  await fs.mkdir(path.join(root, "p1", "materials", "主题甲", "模板1"), { recursive: true }); await fs.mkdir(path.join(root, "p2"));
  await fs.writeFile(path.join(root, "p1", "materials", "主题甲", "模板1", "1.png"), png);
  const state = { requests: [] as { url: string; method: string; data: unknown }[], creates: 0, uploads: 0, published: 0, rows: [] as { record_id: string; fields: Record<string, unknown> }[], configurations: [] as Record<string, unknown>[] };
  let runtimeConfig = config();
  const runtimeFactory: NonNullable<ZhifaIntegrationOptions["runtimeFactory"]> = args => {
    state.configurations.push(args.config);
    const runtime: ZhifaRuntime = runtimeModule.createZhifaRuntime({ ...args, axiosAdapter: async (request: { url: string; method: string; data?: string }) => {
      const data = typeof request.data === "string" ? JSON.parse(request.data) : request.data;
      state.requests.push({ url: request.url, method: request.method, data });
      let response: unknown;
      if (request.url.includes("tenant_access_token")) response = { tenant_access_token: "fixture-access", expire: 3600 };
      else if (request.url.endsWith("/fields")) response = { code: 0, data: { items: ["导入指纹", "标题", "正文", "素材"].map(field_name => ({ field_name })), has_more: false } };
      else if (request.url.includes("/records/search")) {
        if (options.fingerprintError && (data as { filter?: unknown })?.filter) throw new Error("mock fingerprint unavailable");
        const filter = (data as { filter?: { conditions?: { value?: string[] }[] } })?.filter;
        const fingerprint = filter?.conditions?.[0]?.value?.[0];
        response = { code: 0, data: { items: fingerprint ? state.rows.filter(row => row.fields["导入指纹"] === fingerprint) : state.rows, has_more: false } };
      } else if (request.url.endsWith("/records")) { state.creates++; if (options.unknownCreate) { const e = new Error("mock timeout"); Object.assign(e, { code: "ETIMEDOUT" }); throw e; } const row = { record_id: `rec-${state.creates}`, fields: (data as { fields: Record<string, unknown> }).fields }; state.rows.push(row); response = { code: 0, data: { record: row } }; }
      else if (request.url.includes("/medias/upload")) { state.uploads++; response = { code: 0, data: { file_token: `file-${state.uploads}` } }; }
      else if (request.url.includes("/teams")) response = { data: [{ id: "fixture-team", name: "fixture-team" }] };
      else if (request.url === "/v2/platform/accounts") response = { data: { data: [{ id: "dy-1", platformName: "抖音", platformAccountName: "抖音甲" }], totalSize: 1 } };
      else if (request.url.endsWith("/music/category")) response = { data: { dataList: [{ id: "category-1", text: "纯音乐" }] } };
      else if (request.url.endsWith("/music")) response = { data: { dataList: [{ yixiaoerId: "music-1", yixiaoerName: "纯音乐", raw: { source: "fixture" } }], nextPage: 2 } };
      else throw new Error("未授权的mock网络路径: " + request.url);
      return { data: response, status: 200, statusText: "OK", headers: {}, config: request };
    } });
    if (options.fakeScheduler) {
      let running = false;
      runtime.authorization = () => ({ xiaohongshu: ["账号甲"] });
      runtime.status = () => ({ running, activePlatforms: running ? ["xiaohongshu"] : [], nextCheck: null, scheduledCount: 0, scheduledTasks: [], schedule: {}, recentLogs: [], currentProgress: null });
      runtime.getScheduler = () => ({ start() { running = true; }, stop() { running = false; }, async manualPublishNow() { state.published++; }, async publishSpecificRecord() { state.published++; } });
      runtime.dispose = () => { running = false; };
    }
    return runtime;
  };
  const service = new ZhifaIntegrationService({ dataRoot: root, getProjectRoot: async id => { assert.ok(["p1", "p2"].includes(id)); return path.join(root, id); }, getRuntimeConfig: async () => runtimeConfig, runtimeFactory });
  return { service, root, state, setConfig(value: ZhifaRuntimeConfig) { runtimeConfig = value; } };
}
async function prepare(f: Awaited<ReturnType<typeof fixture>>) {
  const source = await f.service.registerSource("p1", "materials"); const scan = await f.service.scan("p1", [source.sourceId]);
  assert.equal(scan.topics.length, 1); const note = scan.topics[0].notes[0]; assert.ok(note.images[0].url.startsWith("/api/zhifa/media?")); assert.equal("path" in note.images[0], false);
  await f.service.saveWorkspaceState("p1", 0, workspace([source.sourceId]));
  const input: ZhifaImportInput = { sourceId: source.sourceId, noteKey: note.noteKey, platform: "xiaohongshu", accountName: "账号甲", scheduledAt: "2026-11-01T09:00+08:00", title: "主题甲", body: "资料正文", tags: ["语文"] };
  return { source, scan, note, input };
}
async function finished(service: ZhifaIntegrationService, jobId: string) { for (let i = 0; i < 100; i++) { const job = await service.importJob("p1", jobId); if (job.state !== "running") return job; await new Promise(resolve => setTimeout(resolve, 10)); } throw new Error("mock导入没有结束"); }

test("冻结原服务：预览只读、确认幂等、导入不自动设待发布", async () => {
  const f = await fixture(); const { input } = await prepare(f);
  const preview = await f.service.previewImport("p1", [input]); assert.equal(preview.summary.ready, 1, JSON.stringify(preview)); assert.equal(f.state.uploads, 0); assert.equal(f.state.creates, 0);
  assert.ok(f.state.requests.every(r => !r.url.endsWith("/fields") || r.method === "get"));
  const [one, two] = await Promise.all([f.service.confirmImport("p1", preview.previewId), f.service.confirmImport("p1", preview.previewId)]); assert.equal(one.jobId, two.jobId);
  const job = await finished(f.service, one.jobId); assert.equal(job.state, "completed", JSON.stringify(job)); assert.equal(job.results[0].status, "created"); assert.equal(f.state.creates, 1);
  assert.equal(f.state.rows[0].fields["小红书发布状态"], undefined); assert.equal(f.state.rows[0].fields["发布状态"], undefined);
  const repeated = await f.service.previewImport("p1", [input]); assert.equal(repeated.summary.skipped, 1); assert.equal(f.state.creates, 1);
  assert.equal((await f.service.status("p1")).scheduler.running, false);
  await fs.writeFile(path.join(f.root, "receipt.json"), JSON.stringify({ previewReadOnly: true, uniqueJob: one.jobId, importedRecord: job.results[0].recordId, platformPublishTriggered: false })); await f.service.dispose();
});
test("建单结果未知不自动重试，指纹查询失败不视为空成功", async () => {
  const f = await fixture({ unknownCreate: true }); const { input } = await prepare(f); const preview = await f.service.previewImport("p1", [input]); assert.equal(preview.summary.ready, 1, JSON.stringify(preview));
  const { jobId } = await f.service.confirmImport("p1", preview.previewId); const job = await finished(f.service, jobId); assert.equal(job.results[0].status, "unknown"); assert.equal(f.state.creates, 1);
  const retry = await f.service.previewImport("p1", [input]); const next = await f.service.confirmImport("p1", retry.previewId); const retryJob = await finished(f.service, next.jobId); assert.equal(retryJob.results[0].status, "failed"); assert.equal(f.state.creates, 1);
  const broken = await fixture({ fingerprintError: true }); const p = await prepare(broken); const failed = await broken.service.previewImport("p1", [p.input]); assert.equal(failed.summary.ready, 0); assert.equal(failed.summary.failed, 1); assert.equal(broken.state.creates, 0);
});
test("工作草稿原子重开、版本冲突、跨项目与未知字段拒绝", async () => {
  const f = await fixture(); const source = await f.service.registerSource("p1", "materials"); const state = workspace([source.sourceId]);
  assert.deepEqual(await f.service.getWorkspaceState("p1"), { revision: 0, state: null });
  const saved = await f.service.saveWorkspaceState("p1", 0, state); assert.equal(saved.revision, 1); assert.deepEqual(await f.service.getWorkspaceState("p1"), saved);
  await assert.rejects(f.service.saveWorkspaceState("p1", 0, state), /其他窗口/); await assert.rejects(f.service.saveWorkspaceState("p2", 0, state), /其他项目/);
  await assert.rejects(f.service.saveWorkspaceState("p1", 1, { ...state, apiKey: "not-allowed" } as ZhifaWorkspaceState), /格式/);
  await fs.symlink(path.join(f.root, "p1", ".zhifa", "workspace.json"), path.join(f.root, "p2", ".zhifa", "workspace.json")); await assert.rejects(f.service.getWorkspaceState("p2"), /无法读取/);
});
test("上传逐文件限路径、大小写碰撞与归属，完成前不可扫描", async () => {
  const f = await fixture(); const session = await f.service.beginUpload("p1", "我的素材");
  const body = () => new Blob([new Uint8Array(png)]).stream();
  await assert.rejects(f.service.uploadFile("p1", session.uploadId, "../1.png", body()), /仅允许/); await assert.rejects(f.service.uploadFile("p1", session.uploadId, ".env", body()), /仅允许/);
  await assert.rejects(f.service.uploadFile("p2", session.uploadId, "1.png", body()), /不存在/);
  await f.service.uploadFile("p1", session.uploadId, "主题/1.png", body()); await assert.rejects(f.service.uploadFile("p1", session.uploadId, "主题/1.PNG", body()), /重复/);
  await assert.rejects(f.service.scan("p1", [session.sourceId]), /未在当前项目/); const source = await f.service.completeUpload("p1", session.uploadId); assert.equal(source.sourceId, session.sourceId); assert.ok((await f.service.scan("p1", [source.sourceId])).topics.length > 0);
});
test("真实资源工厂隔离、主机默认拒绝及跨项目调度互斥（调度器为mock）", async () => {
  const f = await fixture({ fakeScheduler: true });
  await assert.rejects(f.service.scheduler("p1", "start", { platforms: ["xiaohongshu"] }), /发布主机/); assert.equal(f.state.published, 0);
  const master = config(); master.schedule.isMasterPublisher = true; f.setConfig(master);
  await f.service.scheduler("p1", "start", { platforms: ["xiaohongshu"] }); await assert.rejects(f.service.scheduler("p2", "start", { platforms: ["xiaohongshu"] }), /另一个项目/);
  await f.service.scheduler("p1", "stop"); await f.service.scheduler("p2", "start", { platforms: ["xiaohongshu"] }); await f.service.dispose(); assert.equal(f.state.published, 0);
  assert.notEqual(f.state.configurations[0], f.state.configurations.at(-1));
});
test("原蚁小二HTTP响应转换账号与音乐DTO，账号读取不写映射", async () => {
  const f = await fixture(); const list = await f.service.accounts("p1"); assert.equal(list.accounts[0].id, "dy-1"); assert.deepEqual(list.authorization, { xiaohongshu: [], douyin: [] });
  await assert.rejects(fs.access(path.join(f.root, "p1/.zhifa/runtime/account-mappings.json")), /ENOENT/);
  assert.deepEqual(await f.service.music("p1", "categories", "dy-1"), [{ id: "category-1", text: "纯音乐" }]);
  const library = await f.service.music("p1", "library", "dy-1", { keyword: "纯音乐" }); assert.equal(library.list[0].yixiaoerId, "music-1"); assert.equal(library.nextPage, "2");
  assert.deepEqual(await f.service.music("p1", "validate", "dy-1", { music: { id: "music-1", text: "纯音乐" } }), { valid: true, music: { id: "music-1", text: "纯音乐" } });
});
