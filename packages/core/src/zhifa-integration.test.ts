import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ZhifaIntegrationService, type ZhifaIntegrationOptions, type ZhifaRuntime, type ZhifaRuntimeConfig, type ZhifaWorkspaceState, type ZhifaImportInput, type ZhifaSchedulerStatus } from "./zhifa-integration.js";
import { PublishingAccountCadence } from "./publishing-account-cadence.js";

const output = path.resolve(".tmp/full-integration-20261017/zhifa");
const runtimeModule = await import(pathToFileURL(path.resolve("vendor/zhifa/integration-runtime.mjs")).href);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Xs8AAAAASUVORK5CYII=", "base64");
const config = (): ZhifaRuntimeConfig => ({ feishu: { appId: "fixture-app", appSecret: "fixture-secret", appToken: "fixture-base", tableId: "fixture-table", tables: { xiaohongshu: { appToken: null, tableId: "" }, douyin: { appToken: null, tableId: "" } } }, yixiaoer: { teamId: "fixture-team", clientId: "", apiKey: "fixture-key" }, schedule: { periods: [], isMasterPublisher: false }, defaultMusic: null });
function workspace(sourceIds: string[]): ZhifaWorkspaceState { return { schemaVersion: 1, sourceIds, activeTopic: "", selectedNoteKey: "", accounts: [{ label: "账号甲", platform: "xiaohongshu", storeGroup: "店铺甲" }], windows: [{ start: "09:00", end: "18:00" }], intervalMin: 30, startDate: "2026-11-01", assignments: {}, topicOverrides: {}, noteDrafts: {} }; }
async function fixture(options: { releaseUploadCopies?: boolean; releaseProduction?: ZhifaIntegrationOptions["releaseProduction"]; bitbrowser?: ZhifaIntegrationOptions["bitbrowser"]; unknownCreate?: boolean; lostCreateResponse?: boolean; fingerprintError?: boolean; fakeScheduler?: boolean; schedulerStatus?: Partial<ZhifaSchedulerStatus>; slowUploadMs?: number; beforeUpload?: (files: string[]) => Promise<void>; cadence?: (root: string) => PublishingAccountCadence } = {}) {
  await fs.mkdir(output, { recursive: true }); const root = await fs.mkdtemp(path.join(output, "fixture-"));
  await fs.mkdir(path.join(root, "p1", "materials", "主题甲", "模板1"), { recursive: true }); await fs.mkdir(path.join(root, "p2"));
  await fs.writeFile(path.join(root, "p1", "materials", "主题甲", "模板1", "1.png"), png);
  const state = { requests: [] as { url: string; method: string; data: unknown }[], creates: 0, uploads: 0, published: 0, uploadedFiles: [] as { path: string; bytes: Buffer; mode: number }[], rows: [] as { record_id: string; fields: Record<string, unknown> }[], configurations: [] as Record<string, unknown>[] };
  let runtimeConfig = config();
  let fakeScheduler: ReturnType<ZhifaRuntime["getScheduler"]> | undefined;
  const accountCadence = options.cadence?.(root);
  const runtimeFactory: NonNullable<ZhifaIntegrationOptions["runtimeFactory"]> = args => {
    state.configurations.push(args.config);
    const runtime: ZhifaRuntime = runtimeModule.createZhifaRuntime({ ...args, axiosAdapter: async (request: { url: string; method: string; data?: string }) => {
      const data = typeof request.data === "string" ? JSON.parse(request.data) : request.data;
      state.requests.push({ url: request.url, method: request.method, data });
      let response: unknown;
      if (request.url.includes("tenant_access_token")) response = { tenant_access_token: "fixture-access", expire: 3600 };
      else if (request.url.endsWith("/fields")) response = { code: 0, data: { items: ["导入指纹", "标题", "正文", "素材", "小红书发布状态", "小红书发布渠道"].map(field_name => ({ field_name })), has_more: false } };
      else if (request.url.includes("/records/search")) {
        if (options.fingerprintError && (data as { filter?: unknown })?.filter) throw new Error("mock fingerprint unavailable");
        const filter = (data as { filter?: { conditions?: { value?: string[] }[] } })?.filter;
        const fingerprint = filter?.conditions?.[0]?.value?.[0];
        response = { code: 0, data: { items: fingerprint ? state.rows.filter(row => row.fields["导入指纹"] === fingerprint) : state.rows, has_more: false } };
      } else if (request.url.endsWith("/records")) {
        state.creates++;
        const row = { record_id: `rec-${state.creates}`, fields: (data as { fields: Record<string, unknown> }).fields };
        if (!options.unknownCreate) state.rows.push(row);
        if (options.unknownCreate || options.lostCreateResponse) throw Object.assign(new Error("mock timeout"), { code: "ETIMEDOUT" });
        response = { code: 0, data: { record: row } };
      }
      else if (request.url.includes("/medias/upload")) { if (options.slowUploadMs) await new Promise(resolve => setTimeout(resolve, options.slowUploadMs)); state.uploads++; response = { code: 0, data: { file_token: `file-${state.uploads}` } }; }
      else if (request.url.includes("/teams")) response = { data: [{ id: "fixture-team", name: "fixture-team" }] };
      else if (request.url === "/v2/platform/accounts") response = { data: { data: [{ id: "dy-1", platformName: "抖音", platformAccountName: "抖音甲", status: 2, isFreeze: true }], totalSize: 1 } };
      else if (request.url.endsWith("/music/category")) response = { data: { dataList: [{ yixiaoerId: "category-1", yixiaoerName: "纯音乐" }] } };
      else if (request.url.endsWith("/music")) response = { data: { dataList: [{ yixiaoerId: "music-1", yixiaoerName: "纯音乐", raw: { source: "fixture" } }], nextPage: 2 } };
      else throw new Error("未授权的mock网络路径: " + request.url);
      return { data: response, status: 200, statusText: "OK", headers: {}, config: request };
    } });
    const upload = runtime.feishu.uploadLocalImagesToFeishu.bind(runtime.feishu);
    runtime.feishu.uploadLocalImagesToFeishu = async (files, uploadOptions) => {
      await options.beforeUpload?.(files);
      for (const file of files) state.uploadedFiles.push({ path: file, bytes: await fs.readFile(file), mode: (await fs.stat(file)).mode & 0o777 });
      return upload(files, uploadOptions);
    };
    if (options.fakeScheduler) {
      let running = false;
      runtime.authorization = () => ({ xiaohongshu: ["账号甲"] });
      runtime.status = () => ({ running, activePlatforms: running ? ["xiaohongshu"] : [], nextCheck: null, scheduledCount: 0, scheduledTasks: [], schedule: {}, recentLogs: [], currentProgress: null, ...options.schedulerStatus });
      runtime.activity = () => ({ running, publishing: false, scanning: false, queued: 0 });
      const scheduler: ReturnType<ZhifaRuntime["getScheduler"]> = {
        start() { running = true; }, stop() { running = false; },
        async manualPublishNow() { state.published++; }, async publishSpecificRecord() { state.published++; },
        async processSingleRecord() { state.published++; return { published: 0, failed: 0, submitted: 1 }; },
        async refreshRecordForPublish(record) { return record; },
        getPublishScope(record) { return record.recordId; },
        publishAttempts: { read() { return { attempts: {} }; } },
      };
      runtime.getScheduler = () => { fakeScheduler = scheduler; return scheduler; };
      runtime.dispose = () => { running = false; };
    }
    return runtime;
  };
  const openService = () => new ZhifaIntegrationService({ releaseUploadCopies: options.releaseUploadCopies, releaseProduction: options.releaseProduction, bitbrowser: options.bitbrowser, accountCadence, dataRoot: root, getProjectRoot: async id => { assert.ok(["p1", "p2"].includes(id)); return path.join(root, id); }, getRuntimeConfig: async () => runtimeConfig, runtimeFactory });
  return { service: openService(), openService, root, state, accountCadence, scheduler: () => fakeScheduler, setConfig(value: ZhifaRuntimeConfig) { runtimeConfig = value; } };
}
async function prepare(f: Awaited<ReturnType<typeof fixture>>) {
  const source = await f.service.registerSource("p1", "materials"); const scan = await f.service.scan("p1", [source.sourceId]);
  assert.equal(scan.topics.length, 1); const note = scan.topics[0].notes[0]; assert.ok(note.images[0].url.startsWith("/api/zhifa/media?")); assert.equal("path" in note.images[0], false);
  await f.service.saveWorkspaceState("p1", 0, workspace([source.sourceId]));
  const input: ZhifaImportInput = { sourceId: source.sourceId, noteKey: note.noteKey, platform: "xiaohongshu", accountName: "账号甲", scheduledAt: "2026-11-01T09:00+08:00", title: "主题甲", body: "资料正文", tags: ["语文"] };
  return { source, scan, note, input };
}

test("恢复确认只能用于明确记录的补发，非法参数不会调用发布器", async () => {
  const f = await fixture({ fakeScheduler: true });
  const recovery = { token: "12345678-1234-1234-1234-123456789abc", confirmUnpublished: true };
  try {
    await assert.rejects(f.service.scheduler("p1", "publish", { recovery }), /唯一记录/);
    await assert.rejects(f.service.scheduler("p1", "start", { recordId: "r1", recovery }), /唯一记录/);
    await assert.rejects(f.service.scheduler("p1", "publish", { recordId: "r1", recovery: { ...recovery, confirmExisting: true } }), /唯一记录/);
    assert.equal(f.state.published, 0);
  } finally { await f.service.dispose(); }
});

test("知发原账号范围在不同项目直接沿用，调度器仍拒绝范围外账号", async () => {
  const f = await fixture();
  await fs.writeFile(path.join(f.root, "accounts.json"), JSON.stringify({ xiaohongshu: { default: ["账号甲"] }, douyin: { default: [] } }));
  try {
    for (const id of ["p1", "p2"]) {
      await fs.mkdir(path.join(f.root, id, ".zhifa/runtime"), { recursive: true });
      await fs.writeFile(path.join(f.root, id, ".zhifa/runtime/account-mappings.json"), JSON.stringify({ accountMapping: { xiaohongshu: { "账号甲": id } } }));
    }
    for (const result of await Promise.all([f.service.accounts("p1"), f.service.accounts("p2")])) assert.deepEqual(result.authorization, { xiaohongshu: ["账号甲"], douyin: [] });
    for (const id of ["p1", "p2"]) assert.equal(JSON.parse(await fs.readFile(path.join(f.root, id, ".zhifa/runtime/account-mappings.json"), "utf8")).accountMapping.xiaohongshu["账号甲"], id);
    const cfg = config();
    const runtime = runtimeModule.createZhifaRuntime({ root: path.join(f.root, "p1/.zhifa/runtime"), publishFactsRoot: path.join(f.root, "publish-facts"), config: { feishu: cfg.feishu, yixiaoer: cfg.yixiaoer, schedule: cfg.schedule } });
    try {
      const scheduler = runtime.getScheduler(); scheduler.activePlatforms = ["xiaohongshu"];
      assert.equal(scheduler.isAutoPublishAllowed("xiaohongshu", "账号甲"), true);
      assert.equal(scheduler.isAutoPublishAllowed("xiaohongshu", "范围外账号"), false);
      assert.equal(scheduler.filterAutoPublishRecord({ xiaohongshuAccount: "账号甲", xiaohongshuStatus: "待处理" }), null);
      assert.equal(scheduler.filterAutoPublishRecord({
        xiaohongshuAccount: "账号甲", xiaohongshuStatus: "待发布", xiaohongshuPublishChannel: "比特浏览器", recordId: "rec-bit-skip",
      }), null);
      assert.equal(scheduler.filterAutoPublishRecord({
        xiaohongshuAccount: "范围外账号", xiaohongshuStatus: "待发布", xiaohongshuPublishChannel: "蚁小二", recordId: "rec-deny",
      }), null);
      assert.equal(scheduler.filterAutoPublishRecord({
        xiaohongshuAccount: "账号甲", xiaohongshuStatus: "待发布", xiaohongshuPublishChannel: "蚁小二", recordId: "rec-ok",
      })?.xiaohongshuAccount, "账号甲");
    } finally { runtime.dispose(); }
    assert.equal(f.state.published, 0);
  } finally { await f.service.dispose(); }
});

test("迁入的空账号缓存补齐平台分组，保留已有映射和缓存", async () => {
  const f = await fixture();
  try {
    for (const [id, cache] of [["p1", {}], ["p2", { douyin: { "dy-old": { aliases: ["旧账号"] } } }]] as const) {
      const dir = path.join(f.root, id, ".zhifa/runtime");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "account-mappings.json"), JSON.stringify({ accountMapping: { xiaohongshu: { "账号甲": "xhs-old" } }, yixiaoerAccountCache: cache }));
      await f.service.accounts(id);
      const runtimeConfig = f.state.configurations.at(-1)!;
      const accountCache = runtimeConfig.yixiaoerAccountCache as Record<string, Record<string, unknown>>;
      assert.deepEqual(accountCache.xiaohongshu, {});
      assert.deepEqual(accountCache.douyin, "douyin" in cache ? cache.douyin : {});
      assert.deepEqual(runtimeConfig.accountMapping, { xiaohongshu: { "账号甲": "xhs-old" } });
      const runtime = runtimeModule.createZhifaRuntime({ root: dir, publishFactsRoot: path.join(f.root, "publish-facts"), config: runtimeConfig,
        axiosAdapter: async (request: { url: string }) => {
          assert.equal(request.url, "/v2/platform/accounts");
          return { data: { data: { data: [{ id: "xhs-old", platformName: "小红书", platformAccountName: "账号甲" }], totalSize: 1 } }, status: 200, statusText: "OK", headers: {}, config: request };
        } });
      try {
        await runtime.getScheduler().syncAccountMappingsForRecords([{ recordId: "fixture-row", xiaohongshuStatus: "待发布", xiaohongshuAccount: "账号甲" }]);
        const persisted = JSON.parse(await fs.readFile(path.join(dir, "account-mappings.json"), "utf8"));
        assert.ok(persisted.yixiaoerAccountCache.xiaohongshu["xhs-old"]);
        assert.deepEqual(persisted.yixiaoerAccountCache.douyin, "douyin" in cache ? cache.douyin : {});
      } finally { runtime.dispose(); }
    }
  } finally { await f.service.dispose(); }
});

test("accounts.json 只加法并入白名单，不覆盖已有额外账号", async () => {
  const f = await fixture();
  await fs.mkdir(path.join(f.root, "p1", ".zhifa", "runtime"), { recursive: true });
  await fs.writeFile(path.join(f.root, "p1", ".zhifa", "runtime", "authorization.json"), JSON.stringify({ xiaohongshu: ["账号甲", "额外账号"], douyin: [] }) + "\n");
  await fs.writeFile(path.join(f.root, "accounts.json"), JSON.stringify({ xiaohongshu: { default: ["账号甲", "accounts新增"] }, douyin: { default: [] } }));
  try {
    const result = await f.service.accounts("p1");
    assert.deepEqual(result.authorization.xiaohongshu, ["账号甲", "额外账号", "accounts新增"]);
    assert.deepEqual(result.authorization.douyin, []);
    const persisted = JSON.parse(await fs.readFile(path.join(f.root, "p1", ".zhifa", "runtime", "authorization.json"), "utf8"));
    assert.deepEqual(persisted.xiaohongshu, ["账号甲", "额外账号", "accounts新增"]);
  } finally { await f.service.dispose(); }
});

test("迁入账号配置损坏时明确停止，不自动放开全部账号", async () => {
  const f = await fixture();
  try {
    for (const malformed of [null, false, 0, "", { xiaohongshu: { default: "错误类型" }, douyin: { default: [] } }]) {
      await fs.writeFile(path.join(f.root, "accounts.json"), JSON.stringify(malformed));
      await assert.rejects(f.service.accounts("p1"), /知发账号配置无效/);
    }
  }
  finally { await f.service.dispose(); }
});
async function finished(service: ZhifaIntegrationService, jobId: string) { for (let i = 0; i < 100; i++) { const job = await service.importJob("p1", jobId); if (job.state !== "running") return job; await new Promise(resolve => setTimeout(resolve, 10)); } throw new Error("mock导入没有结束"); }

test("预览只读、确认幂等、小红书建档为待处理且不传主题", async () => {
  const f = await fixture(); const { input } = await prepare(f);
  const preview = await f.service.previewImport("p1", [input]); assert.equal(preview.summary.ready, 1, JSON.stringify(preview)); assert.equal(f.state.uploads, 0); assert.equal(f.state.creates, 0);
  assert.ok(f.state.requests.every(r => !r.url.endsWith("/fields") || r.method === "get"));
  const [one, two] = await Promise.all([f.service.confirmImport("p1", preview.previewId), f.service.confirmImport("p1", preview.previewId)]); assert.equal(one.jobId, two.jobId);
  const job = await finished(f.service, one.jobId); assert.equal(job.state, "completed", JSON.stringify(job)); assert.equal(job.results[0].status, "created"); assert.equal(f.state.creates, 1);
  assert.equal(f.state.rows[0].fields["标题"], input.title); assert.equal(f.state.rows[0].fields["正文"], input.body); assert.equal(f.state.rows[0].fields["标签"], input.tags!.join("\n"));
  assert.equal(f.state.rows[0].fields["小红书发布状态"], "待处理");
  assert.equal("笔记主题" in f.state.rows[0].fields, false);
  assert.equal("抖音发布状态" in f.state.rows[0].fields, false);
  const repeated = await f.service.previewImport("p1", [input]); assert.equal(repeated.summary.skipped, 1); assert.equal(f.state.creates, 1);
  assert.equal((await f.service.status("p1")).scheduler.running, false);
  await fs.writeFile(path.join(f.root, "receipt.json"), JSON.stringify({ previewReadOnly: true, uniqueJob: one.jobId, importedRecord: job.results[0].recordId, platformPublishTriggered: false })); await f.service.dispose();
});
test("不同预览含相同内容并发导入时只建一条记录", async () => {
  const f = await fixture({ slowUploadMs: 50 }); const { input } = await prepare(f);
  const first = await f.service.previewImport("p1", [input]); const second = await f.service.previewImport("p1", [input]);
  assert.notEqual(first.previewId, second.previewId); assert.equal(first.summary.ready, 1); assert.equal(second.summary.ready, 1);
  const [a, b] = await Promise.all([f.service.confirmImport("p1", first.previewId), f.service.confirmImport("p1", second.previewId)]);
  const jobs = await Promise.all([finished(f.service, a.jobId), finished(f.service, b.jobId)]);
  assert.equal(f.state.creates, 1, JSON.stringify(jobs));
  assert.equal(jobs.flatMap(job => job.results).filter(result => result.status === "created").length, 1);
  await f.service.dispose();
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
test("蚁小二自动扫描与比特共用账号计数，人工处理沿用原入口", async () => {
  let now = 1_800_000_000_000;
  const f = await fixture({ fakeScheduler: true, cadence: root => new PublishingAccountCadence(path.join(root, "cadence.json"), () => now) });
  try {
    const master = config();
    master.schedule.isMasterPublisher = true;
    f.setConfig(master);
    const bit = await f.accountCadence!.acquire("账号甲");
    assert.ok(bit.allowed);
    await bit.finish(true);
    await f.service.scheduler("p1", "start", { platforms: ["xiaohongshu"] });
    const scheduler = f.scheduler()!;
    const record = { recordId: "rec-ant", title: "测试稿", xiaohongshuAccount: "账号甲" };
    assert.equal((await scheduler.processSingleRecord!(record)).submitted, 1);
    assert.equal((await scheduler.processSingleRecord!({ ...record, recordId: "rec-third" })).deferred, 1);
    assert.equal(f.state.published, 1);
    assert.equal((await scheduler.processSingleRecord!({ ...record, recordId: "rec-manual" }, { recoverBeforePublish: true })).submitted, 1);
    now += 30 * 60_000;
    assert.equal((await scheduler.processSingleRecord!({ ...record, recordId: "rec-third" })).submitted, 1);
  } finally { await f.service.dispose(); }
});

test("失败后改回待发布且版本变化时按当前记录补发，已发布任务不重发", async () => {
  const root = await fs.mkdtemp(path.join(output, "pending-retry-"));
  const account = "fixture-account", name = "账号甲", publishTimeMs = Date.now() - 86_400_000;
  const record = { recordId: "rec-retry", title: "待发布重试", description: "原文", tags: [] as string[], attachments: [], videoCover: [], contentType: "图文", xiaohongshuAccount: name, xiaohongshuStatus: "待发布", xiaohongshuPublishChannel: "蚁小二", publishTime: new Date(publishTimeMs).toISOString(), serverModifiedTime: 1 };
  const runtime = runtimeModule.createZhifaRuntime({
    root,
    publishFactsRoot: path.join(root, "facts"),
    config: { feishu: { appId: "fixture-app", appSecret: "fixture-secret", appToken: "fixture-base", tableId: "fixture-table" }, yixiaoer: {}, isMasterPublisher: true, accountMapping: { xiaohongshu: { [name]: account } } },
    axiosAdapter: () => { throw new Error("此测试禁止网络"); },
  });
  try {
    runtime.authorize("xiaohongshu", [name], { [name]: account });
    const scheduler = runtime.getScheduler() as unknown as {
      activePlatforms: string[];
      loadCurrentPendingRecord: (id?: string) => Promise<typeof record>;
      feishu: { downloadAllAttachments: (...args: unknown[]) => Promise<unknown> };
      publishAttempts: {
        observeRecord(scope: unknown, record: unknown): { permitId: string };
        claim(scope: unknown, permitId: string, snapshot: unknown): { attemptId: string };
        beginSubmission(scope: unknown, attemptId: string, snapshot: unknown): void;
        recordAccepted(scope: unknown, attemptId: string, task: { taskId: string }): void;
        recordFinalOutcome(scope: unknown, attemptId: string, result: { taskId: string; outcome: string }): void;
        read(scope: unknown): { currentPermitId: string; attempts: Record<string, { snapshot: { contentHash: string } }> };
      };
      getPublishScope(record: unknown, platform: "xiaohongshu"): unknown;
      publishRecords(records: unknown[], reason?: string): Promise<{ published?: number; submitted?: number; deferred?: number }>;
      syncAttemptResult(): Promise<void>;
      processSingleRecord(value: typeof record, options: Record<string, unknown>): Promise<{ published?: number; submitted?: number }>;
    };
    const publisher = runtime.publisher as ZhifaRuntime["publisher"] & {
      computeContentHash(record: unknown): string;
      getAllPublishTasks: () => Promise<unknown[]>;
      publishRecord: (item: typeof record) => Promise<unknown[]>;
    };
    let current = { ...record, serverModifiedTime: 2, tags: ["新标签"], description: "改后的正文" };
    scheduler.activePlatforms = ["xiaohongshu"];
    scheduler.loadCurrentPendingRecord = async () => structuredClone(current);
    scheduler.feishu.downloadAllAttachments = async () => [];
    const scope = scheduler.getPublishScope(record, "xiaohongshu");
    const snapshot = { status: "待发布", accountId: account, accountName: name, contentHash: publisher.computeContentHash(record), publishTimeMs, observedVersion: 1 };
    const permit = scheduler.publishAttempts.observeRecord(scope, { status: "待发布", modifiedTime: 1 });
    const attempt = scheduler.publishAttempts.claim(scope, permit.permitId, snapshot);
    scheduler.publishAttempts.beginSubmission(scope, attempt.attemptId, snapshot);
    scheduler.publishAttempts.recordAccepted(scope, attempt.attemptId, { taskId: "old-task" });
    scheduler.publishAttempts.recordFinalOutcome(scope, attempt.attemptId, { taskId: "old-task", outcome: "failed_confirmed" });
    let submits = 0;
    publisher.getAllPublishTasks = async () => [{ id: "old-task", title: record.title, platformAccountId: account, taskSetStatus: "allfailed" }];
    publisher.publishRecord = async item => {
      submits++;
      const nextSnapshot = { status: "待发布", accountId: account, accountName: item.xiaohongshuAccount, contentHash: publisher.computeContentHash(item), publishTimeMs: new Date(item.publishTime).getTime(), observedVersion: item.serverModifiedTime ?? null };
      const fresh = scheduler.publishAttempts.claim(scope, scheduler.publishAttempts.read(scope).currentPermitId, nextSnapshot);
      scheduler.publishAttempts.beginSubmission(scope, fresh.attemptId, nextSnapshot);
      scheduler.publishAttempts.recordAccepted(scope, fresh.attemptId, { taskId: "new-task" });
      return [{ scope, attemptId: fresh.attemptId }];
    };
    scheduler.syncAttemptResult = async () => {};
    const options = { recoverBeforePublish: true, recoveryRun: { tasks: null }, generation: (scheduler as { workGeneration?: number }).workGeneration, revalidate: true };
    assert.equal((await scheduler.processSingleRecord!(structuredClone(current), options)).submitted, 1);
    assert.equal(submits, 1);
    assert.notEqual(scheduler.publishAttempts.read(scope).attempts[attempt.attemptId].snapshot.contentHash, publisher.computeContentHash(current));
    current = { ...record, recordId: "rec-published", serverModifiedTime: 9, tags: ["改过"] };
    const publishedScope = scheduler.getPublishScope(current, "xiaohongshu");
    const publishedSnapshot = { status: "待发布", accountId: account, accountName: name, contentHash: publisher.computeContentHash(record), publishTimeMs, observedVersion: 1 };
    const publishedPermit = scheduler.publishAttempts.observeRecord(publishedScope, { status: "待发布", modifiedTime: 1 });
    const publishedAttempt = scheduler.publishAttempts.claim(publishedScope, publishedPermit.permitId, publishedSnapshot);
    scheduler.publishAttempts.beginSubmission(publishedScope, publishedAttempt.attemptId, publishedSnapshot);
    scheduler.publishAttempts.recordAccepted(publishedScope, publishedAttempt.attemptId, { taskId: "published-task" });
    publisher.getAllPublishTasks = async () => [{ id: "published-task", title: current.title, platformAccountId: account, taskSetStatus: "allsuccessful" }];
    assert.equal((await scheduler.processSingleRecord!(structuredClone(current), { ...options, recoveryRun: { tasks: null } })).published, 1);
    assert.equal(submits, 1);
  } finally { runtime.dispose(); }
});

test("关闭发布主机停止活动租约，关闭期间新发布被拒绝", async () => {
  const f = await fixture({ fakeScheduler: true });
  const current = config(); current.schedule.isMasterPublisher = true; f.setConfig(current);
  await f.service.scheduler("p1", "start", { platforms: ["xiaohongshu"] });
  assert.equal((await f.service.status("p1")).scheduler.running, true);
  f.setConfig({ ...current, schedule: { ...current.schedule, isMasterPublisher: false } });
  f.service.stopPublisher();
  assert.equal((await f.service.status("p1")).scheduler.running, false);
  await assert.rejects(f.service.scheduler("p1", "publish"), /发布主机/);
  assert.equal(f.state.published, 0);
  await f.service.dispose();
});
test("原蚁小二HTTP响应转换账号与音乐DTO，账号读取不写映射", async () => {
  const f = await fixture(); const list = await f.service.accounts("p1"); assert.equal(list.accounts[0].id, "dy-1"); assert.deepEqual(list.authorization, { xiaohongshu: [], douyin: [] });
  assert.equal(list.accounts[0].loginStatus, 2); assert.equal(list.accounts[0].frozen, true);
  await assert.rejects(fs.access(path.join(f.root, "p1/.zhifa/runtime/account-mappings.json")), /ENOENT/);
  assert.deepEqual(await f.service.music("p1", "categories", "dy-1"), [{ yixiaoerId: "category-1", yixiaoerName: "纯音乐" }]);
  const library = await f.service.music("p1", "library", "dy-1", { keyword: "纯音乐" }); assert.equal(library.list[0].yixiaoerId, "music-1"); assert.equal(library.nextPage, "2");
  assert.deepEqual(await f.service.music("p1", "validate", "dy-1", { music: { id: "music-1", text: "纯音乐" } }), { valid: true, music: { id: "music-1", text: "纯音乐" } });
});

function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
interface SharedAttemptStore {
  observeRecord(scope: unknown, record: unknown, options: unknown): unknown;
  read(scope: unknown): { currentPermitId: string };
  claim(scope: unknown, permitId: string, snapshot: unknown): { attemptId: string };
  beginSubmission(scope: unknown, attemptId: string, snapshot: unknown): void;
  recordUnknown(scope: unknown, attemptId: string, error: string): void;
  recordAccepted(scope: unknown, attemptId: string, task: { taskId: string }): void;
  recordFinalOutcome(scope: unknown, attemptId: string, result: { taskId: string; outcome: string }): void;
}
async function publishingFixture() {
  await fs.mkdir(output, { recursive: true }); const root = await fs.mkdtemp(path.join(output, "publishing-"));
  for (const id of ["p1", "p2"]) await fs.mkdir(path.join(root, id));
  const gates = new Map<string, ReturnType<typeof deferred>>(); const unknown = new Set<string>(); const submissions: string[] = []; const factsRoots: string[] = [];
  let cfg = config(); cfg.schedule.isMasterPublisher = true;
  const options: ZhifaIntegrationOptions = { dataRoot: path.join(root, "app-owned"), getProjectRoot: async id => { assert.ok(["p1", "p2"].includes(id)); return path.join(root, id); }, getRuntimeConfig: async () => cfg, runtimeFactory: args => {
    factsRoots.push(args.publishFactsRoot);
    const runtime: ZhifaRuntime = runtimeModule.createZhifaRuntime({ ...args, axiosAdapter: () => { throw new Error("此测试禁止网络"); } });
    const originalScheduler = runtime.getScheduler.bind(runtime);
    const publisher = runtime.publisher as ZhifaRuntime["publisher"] & { markAsPublished(id: string, platform: string): void; appendHistory(id: string, platform: string, item: unknown): void };
    let running = false; let publishing = false;
    const publish = async (id = "shared-record") => {
      publishing = true;
      try {
        // 使用冻结原Scheduler创建原PublishAttemptsStore；不调用真实start/发布方法。
        const store = (originalScheduler() as unknown as { publishAttempts: SharedAttemptStore }).publishAttempts;
        const scope = { baseToken: "fixture-base", tableId: "fixture-table", recordId: id, platform: "xiaohongshu" };
        const snapshot = { status: "待发布", publishTimeMs: Date.now() - 60000, accountId: "fixture-account", accountName: "账号甲", contentHash: `hash-${id}`, observedVersion: 123 };
        store.observeRecord(scope, { status: "待发布", modifiedTime: 123 }, { legacyPublished: false });
        const attempt = store.claim(scope, store.read(scope).currentPermitId, snapshot);
        store.beginSubmission(scope, attempt.attemptId, snapshot);
        submissions.push(id); // 仅模拟外部HTTP计数，测试始终不发网络请求。
        await gates.get(id)?.promise;
        if (unknown.has(id)) { store.recordUnknown(scope, attempt.attemptId, "mock response unknown"); throw new Error("mock response unknown"); }
        const taskId = `fixture-task-${id}`;
        store.recordAccepted(scope, attempt.attemptId, { taskId }); store.recordFinalOutcome(scope, attempt.attemptId, { taskId, outcome: "published" });
        publisher.markAsPublished(id, "小红书"); publisher.appendHistory(id, "小红书", { accountName: "账号甲", accountId: "fixture-account", contentHash: snapshot.contentHash, at: new Date().toISOString(), taskId });
      } finally { publishing = false; }
    };
    runtime.activity = () => ({ running, publishing, scanning: false, queued: 0 });
    runtime.status = () => ({ running, activePlatforms: running ? ["xiaohongshu"] : [], nextCheck: null, scheduledCount: 0, scheduledTasks: [], schedule: {}, recentLogs: [], currentProgress: { active: publishing, stage: publishing ? "publishing" : "idle" } });
    runtime.getScheduler = () => ({ start() { running = true; }, stop() { running = false; }, manualPublishNow: () => publish(), publishSpecificRecord: publish });
    runtime.dispose = () => { running = false; };
    return runtime;
  } };
  const service = new ZhifaIntegrationService(options);
  for (const id of ["p1", "p2"]) { await service.status(id); await fs.writeFile(path.join(root, id, ".zhifa/runtime/authorization.json"), JSON.stringify({ xiaohongshu: ["账号甲"], douyin: [] })); }
  return { service, options, root, gates, unknown, submissions, factsRoots, setConfig(value: ZhifaRuntimeConfig) { cfg = value; } };
}
async function until(work: () => boolean) { for (let i = 0; i < 100; i++) { if (work()) return; await new Promise(resolve => setTimeout(resolve, 5)); } throw new Error("deferred fixture未进入在途阶段"); }

test("发布租约：A1在途时A2与B拒绝，stop/draining不放行，顺序共享事实不丢失", async () => {
  const f = await publishingFixture(); const gate = deferred(); f.gates.set("record-A", gate);
  const a1 = f.service.scheduler("p1", "publish", { recordId: "record-A" }); await until(() => f.submissions.length === 1);
  await assert.rejects(f.service.scheduler("p1", "publish", { recordId: "record-A" }), /已有发布任务/);
  await assert.rejects(f.service.scheduler("p2", "publish", { recordId: "record-A" }), /另一个项目/);
  const changed = config(); changed.schedule.isMasterPublisher = true; changed.yixiaoer.clientId = "changed-while-busy"; f.setConfig(changed);
  await assert.rejects(f.service.status("p1"), /等待收尾/);
  const stopped = await f.service.scheduler("p1", "stop"); assert.equal(stopped.running, false); assert.equal(stopped.currentProgress?.active, true);
  await assert.rejects(f.service.scheduler("p2", "publish", { recordId: "record-A" }), /另一个项目/);
  gate.resolve(); await a1;
  await f.service.scheduler("p2", "publish", { recordId: "record-B" });
  assert.deepEqual(f.submissions, ["record-A", "record-B"]);
  assert.equal(new Set(f.factsRoots).size, 1);
  const facts = path.join(f.root, "app-owned", "publish-facts");
  const ledger = JSON.parse(await fs.readFile(path.join(facts, "ledger.json"), "utf8")); const history = JSON.parse(await fs.readFile(path.join(facts, "history.json"), "utf8"));
  assert.equal(Object.keys(ledger).length, 2); assert.deepEqual(Object.keys(history).sort(), ["record-A", "record-B"]);
  await assert.rejects(fs.access(path.join(f.root, "p1/.zhifa/runtime/ledger.json")), /ENOENT/);
  await f.service.dispose();
});
test("发布租约：未知结果重启/切项目读取同scope事实，拒绝第二次模拟HTTP", async () => {
  const f = await publishingFixture(); f.unknown.add("uncertain-record");
  await assert.rejects(f.service.scheduler("p1", "publish", { recordId: "uncertain-record" }), /unknown/); await f.service.dispose();
  const reopened = new ZhifaIntegrationService(f.options);
  await assert.rejects(reopened.scheduler("p2", "publish", { recordId: "uncertain-record" }), /许可已占用|先前发布结果/);
  assert.deepEqual(f.submissions, ["uncertain-record"]);
  const directories = await fs.readdir(path.join(f.root, "app-owned/publish-facts/publish-attempts"));
  const scopeDir = directories.find(name => /^[a-f0-9]{64}$/.test(name)); assert.ok(scopeDir);
  const state = JSON.parse(await fs.readFile(path.join(f.root, "app-owned/publish-facts/publish-attempts", scopeDir, "state.json"), "utf8"));
  assert.equal(state.scope.recordId, "uncertain-record"); assert.ok(Object.values(state.attempts).some((attempt: unknown) => (attempt as { state: string }).state === "unknown")); await reopened.dispose();
});
test("发布租约：调度实例中的manual被stop后保留占用至实际idle", async () => {
  const f = await publishingFixture(); await f.service.scheduler("p1", "start", { platforms: ["xiaohongshu"] });
  const gate = deferred(); f.gates.set("scheduler-manual", gate);
  const current = f.service.scheduler("p1", "publish", { recordId: "scheduler-manual" }); await until(() => f.submissions.length === 1);
  const stopped = await f.service.scheduler("p1", "stop"); assert.equal(stopped.running, false); assert.equal(stopped.currentProgress?.active, true);
  await assert.rejects(f.service.scheduler("p2", "start", { platforms: ["xiaohongshu"] }), /另一个项目/);
  gate.resolve(); await current; await f.service.scheduler("p2", "start", { platforms: ["xiaohongshu"] }); await f.service.dispose();
});
test("发布租约：旧项目事实仅阻断发布，启动沿用原调度逻辑，准备阶段同步占位", async () => {
  const f = await publishingFixture();
  await fs.writeFile(path.join(f.root, "p1/.zhifa/runtime/ledger.json"), JSON.stringify({ legacyRecord: "unknown" }));
  assert.equal((await f.service.status("p1")).scheduler.running, false);
  await assert.rejects(f.service.scheduler("p1", "publish", { recordId: "legacy-record" }), /旧发布事实/); assert.equal(f.submissions.length, 0);
  await fs.writeFile(path.join(f.root, "p2/.zhifa/runtime/authorization.json"), JSON.stringify({ xiaohongshu: [], douyin: [] }));
  await f.service.scheduler("p2", "start", { platforms: ["xiaohongshu"] });
  await f.service.scheduler("p2", "stop"); assert.equal(f.submissions.length, 0);
  const first = f.service.scheduler("p1", "publish", { recordId: "anything" });
  const second = f.service.scheduler("p2", "publish", { recordId: "anything" });
  await assert.rejects(second, /另一个项目/); await assert.rejects(first, /旧发布事实/); await f.service.dispose();
});

test("发布数据根：拒绝自身/祖先/事实目录链接且不写目标，合法缺失根逐层创建", async () => {
  await fs.mkdir(output, { recursive: true }); const root = await fs.realpath(await fs.mkdtemp(path.join(output, "root-links-")));
  await fs.mkdir(path.join(root, "project")); await fs.mkdir(path.join(root, "target"));
  const create = (dataRoot: string) => new ZhifaIntegrationService({ dataRoot, getProjectRoot: async () => path.join(root, "project"), getRuntimeConfig: async () => config(), runtimeFactory: args => runtimeModule.createZhifaRuntime(args) });
  const selfLink = path.join(root, "owned-link"); await fs.symlink(path.join(root, "target"), selfLink);
  await assert.rejects(create(selfLink).status("p1"), /数据根或祖先目录包含异常链接/); assert.deepEqual(await fs.readdir(path.join(root, "target")), []);
  await assert.rejects(create(path.join(selfLink, "new-owned")).status("p1"), /数据根或祖先目录包含异常链接/); assert.deepEqual(await fs.readdir(path.join(root, "target")), []);
  const owned = path.join(root, "owned"); await fs.mkdir(owned); await fs.symlink(path.join(root, "target"), path.join(owned, "publish-facts"));
  await assert.rejects(create(owned).status("p1"), /数据根或祖先目录包含异常链接/); assert.deepEqual(await fs.readdir(path.join(root, "target")), []);
  const missing = path.join(root, "new-parent", "owned"); const valid = create(missing); assert.equal((await valid.status("p1")).scheduler.running, false);
  assert.equal((await fs.lstat(path.join(missing, "publish-facts"))).isDirectory(), true); await valid.dispose();
});


test("同recordId导入回执恢复历史模板：前后10079分钟拒绝，10080允许，客户端历史无效", async () => {
  const f = await fixture(); const { input } = await prepare(f);
  const preview = await f.service.previewImport("p1", [input]);
  const { jobId } = await f.service.confirmImport("p1", preview.previewId);
  const job = await finished(f.service, jobId);
  assert.equal(job.results[0].status, "created");
  f.state.rows[0].fields["小红书发布状态"] = "已发布";
  const timestamp = Date.parse(input.scheduledAt);
  const request = (minutes: number) => ({
    schedule: [{ noteKey: input.noteKey, platform: input.platform, account: input.accountName, publishTime: new Date(timestamp + (minutes + 480) * 60000).toISOString().slice(0, 16) + ":00+08:00" }],
    existingReservations: [], currentItems: [{ noteKey: input.noteKey, topicKey: "伪造其他选题" }], allowPartialSchedule: true,
  });
  for (const minutes of [-10079, 10079]) await assert.rejects(f.service.validateSchedule("p1", request(minutes)), /10080/);
  for (const minutes of [-10080, 10080]) assert.equal((await f.service.validateSchedule("p1", request(minutes))).ok, true);
  const state = await f.service.getWorkspaceState("p1");
  await f.service.saveWorkspaceState("p1", state.revision, { ...state.state!, topicOverrides: { "主题甲": "其他选题" } });
  assert.equal((await f.service.validateSchedule("p1", request(10079))).ok, true);
  await f.service.dispose();
});

test("旧job同recordId可恢复模板，错recordId与无关联旧回执在相关7天窗口保守拒绝", async () => {
  const f = await fixture(); const { input } = await prepare(f);
  f.state.rows.push({ record_id: "record-history", fields: { "笔记主题": "主题甲", "小红书账号": "账号甲", "小红书发布状态": "待发布", "发布时间": Date.parse(input.scheduledAt) } });
  const runtimeRoot = path.join(f.root, "p1", ".zhifa", "runtime");
  const jobPath = path.join(runtimeRoot, "job-00000000-0000-4000-8000-000000000001.json");
  const schedule = [{ noteKey: input.noteKey, platform: input.platform, account: input.accountName, publishTime: "2026-11-08T08:59:00+08:00" }];
  await fs.writeFile(jobPath, JSON.stringify({ projectId: "p1", results: [{ recordId: "different-record", noteKey: input.noteKey, status: "created" }] }));
  await assert.rejects(f.service.validateSchedule("p1", { schedule, allowPartialSchedule: true, existingReservations: [{ noteKey: "伪造/不同模板" }] }), /模板未知/);
  // 同recordId旧job是合法身份来源；另一模板不触发同模板7天约束。
  await fs.writeFile(jobPath, JSON.stringify({ projectId: "p1", results: [{ recordId: "record-history", noteKey: "历史来源/主题甲/其他模板", status: "created" }] }));
  assert.equal((await f.service.validateSchedule("p1", { schedule, allowPartialSchedule: true })).ok, true);
  // 恢复未知身份后，边界满7天放行并明确提示覆盖限制。
  await fs.writeFile(jobPath, JSON.stringify({ projectId: "p1", results: [] }));
  const result = await f.service.validateSchedule("p1", { schedule: [{ ...schedule[0], publishTime: "2026-11-08T09:00:00+08:00" }], allowPartialSchedule: true });
  assert.equal(result.ok, true);
  assert.ok(result.stats.warnings.some(warning => String(warning).includes("可信模板身份")));
  await f.service.dispose();
});

test("发布集成不暴露写作能力，缺文案明确退回会话且不生成或建单", async () => {
  const f = await fixture();
  try {
    const { input } = await prepare(f);
    assert.equal("writing" in f.service, false); assert.equal("testWriting" in f.service, false);
    const status = await f.service.status("p1");
    assert.equal("writing" in status.capabilities, false); assert.equal("writing" in status.configured, false);
    assert.ok(f.state.configurations.every(config => !("aiWriting" in config)));
    for (const patch of [{ title: "" }, { body: "  " }]) {
      const preview = await f.service.previewImport("p1", [{ ...input, ...patch }]);
      assert.equal(preview.summary.ready, 0); assert.equal(preview.summary.failed, 1);
      assert.match(preview.records[0].error!, /回工作台会话.*补齐/);
    }
    assert.equal(f.state.uploads, 0); assert.equal(f.state.creates, 0);
    const runtime = runtimeModule.createZhifaRuntime({ root: path.join(f.root, "isolated-runtime"), publishFactsRoot: path.join(f.root, "facts"), config: {} });
    try { assert.equal("write" in runtime, false); assert.equal("testWriting" in runtime, false); assert.equal("runAiWriting" in runtime.getScheduler(), false); }
    finally { runtime.dispose(); }
  } finally { await f.service.dispose(); }
});

async function approvalFixture(options: Parameters<typeof fixture>[0] = {}) {
  const f = await fixture(options); const { source, input } = await prepare(f);
  await fs.mkdir(path.join(f.root, "p1/materials/主题甲/模板2"));
  await fs.writeFile(path.join(f.root, "p1/materials/主题甲/模板2/1.png"), png);
  const scan = await f.service.scan("p1", [source.sourceId]);
  const second = scan.topics[0].notes.find(note => note.folderName === "模板2")!;
  assert.ok(second);
  const state = await f.service.getWorkspaceState("p1");
  await f.service.saveWorkspaceState("p1", state.revision, { ...state.state!, accounts: [...state.state!.accounts, { label: "账号乙", platform: "xiaohongshu", storeGroup: "店铺甲" }] });
  const records: ZhifaImportInput[] = [input, { ...input, noteKey: second.noteKey, accountName: "账号乙", scheduledAt: "2026-11-02T10:00+08:00" }];
  return { ...f, records };
}
async function noImportWrites(f: Awaited<ReturnType<typeof fixture>>) {
  assert.equal(f.state.uploads, 0); assert.equal(f.state.creates, 0);
  assert.equal((await f.service.status("p1")).imports.length, 0);
  assert.equal((await fs.readdir(path.join(f.root, "p1/.zhifa/runtime"))).filter(name => /^(job-|import-)/.test(name)).length, 0);
}

test("同店同主题审批：缺失或错误指纹零写入，精确批准只启动唯一任务", async () => {
  const f = await approvalFixture();
  try {
    const preview = await f.service.previewImport("p1", f.records);
    assert.equal(preview.summary.ready, 2, JSON.stringify(preview)); assert.equal(preview.approvals?.length, 1);
    assert.match(preview.approvalFingerprint!, /^[a-f0-9]{64}$/);
    for (const fingerprint of [undefined, "wrong"]) {
      await assert.rejects(f.service.confirmImport("p1", preview.previewId, fingerprint), /需要明确确认/);
      await noImportWrites(f);
    }
    const [one, two] = await Promise.all([f.service.confirmImport("p1", preview.previewId, preview.approvalFingerprint), f.service.confirmImport("p1", preview.previewId, preview.approvalFingerprint)]);
    assert.equal(one.jobId, two.jobId);
    const job = await finished(f.service, one.jobId);
    assert.equal(job.state, "completed", JSON.stringify(job)); assert.equal(f.state.creates, 2);
    assert.equal((await f.service.status("p1")).imports.length, 1);
    assert.equal((await f.service.confirmImport("p1", preview.previewId, preview.approvalFingerprint)).jobId, one.jobId);
  } finally { await f.service.dispose(); }
});

test("审批绑定独立预览及排期，新预览不能复用旧指纹", async () => {
  const f = await approvalFixture();
  try {
    const first = await f.service.previewImport("p1", f.records);
    for (const records of [f.records, [f.records[0], { ...f.records[1], scheduledAt: "2026-11-03T10:00+08:00" }]]) {
      const next = await f.service.previewImport("p1", records);
      assert.notEqual(next.approvalFingerprint, first.approvalFingerprint);
      await assert.rejects(f.service.confirmImport("p1", next.previewId, first.approvalFingerprint), /需要明确确认/);
    }
    await noImportWrites(f);
  } finally { await f.service.dispose(); }
});

test("审批集合增加或清空均使原批准失效", async t => {
  for (const change of ["增加", "清空"]) await t.test(change, async () => {
    const f = await approvalFixture();
    try {
      const preview = await f.service.previewImport("p1", f.records);
      const validate = f.service.validateSchedule.bind(f.service);
      t.mock.method(f.service, "validateSchedule", async (...args: Parameters<typeof validate>) => {
        const result = await validate(...args);
        return { ...result, approvals: change === "清空" ? [] : [...result.approvals, { rule: "new-conflict" }] };
      });
      await assert.rejects(f.service.confirmImport("p1", preview.previewId, preview.approvalFingerprint), /审批内容已变化/);
      await noImportWrites(f);
    } finally { await f.service.dispose(); }
  });
});

test("工作区、跨项目及后一条素材变化均在创建任务前拒绝旧批准", async t => {
  for (const change of ["工作区", "跨项目", "素材"]) await t.test(change, async () => {
    const f = await approvalFixture();
    try {
      const preview = await f.service.previewImport("p1", f.records);
      if (change === "工作区") {
        const state = await f.service.getWorkspaceState("p1");
        await f.service.saveWorkspaceState("p1", state.revision, { ...state.state!, activeTopic: "主题甲" });
      } else if (change === "素材") await fs.writeFile(path.join(f.root, "p1/materials/主题甲/模板2/1.png"), Buffer.concat([png, Buffer.from("changed")]));
      await assert.rejects(f.service.confirmImport(change === "跨项目" ? "p2" : "p1", preview.previewId, preview.approvalFingerprint), /已变化|发生变化|预览已过期/);
      await noImportWrites(f);
    } finally { await f.service.dispose(); }
  });
});

test("批准不能绕过同账号间隔及跨店铺主题硬限制", async t => {
  for (const change of ["同账号", "跨店铺"]) await t.test(change, async () => {
    const f = await approvalFixture();
    try {
      const approved = await f.service.previewImport("p1", f.records);
      if (change === "跨店铺") {
        const state = await f.service.getWorkspaceState("p1");
        await f.service.saveWorkspaceState("p1", state.revision, { ...state.state!, accounts: state.state!.accounts.map(a => a.label === "账号乙" ? { ...a, storeGroup: "店铺乙" } : a) });
      }
      const records = change === "同账号" ? [f.records[0], { ...f.records[1], accountName: "账号甲", scheduledAt: "2026-11-01T09:01+08:00" }] : f.records;
      const blocked = await f.service.previewImport("p1", records);
      assert.equal(blocked.summary.ready, 0); assert.equal(blocked.summary.failed, 2);
      assert.match(blocked.records[0].error!, /间隔|跨店铺/);
      await assert.rejects(f.service.confirmImport("p1", blocked.previewId, approved.approvalFingerprint), /失败项/);
      await noImportWrites(f);
    } finally { await f.service.dispose(); }
  });
});

test("预览后新增远端时间占用仍在确认时硬拒绝批准", async () => {
  const f = await approvalFixture();
  try {
    const preview = await f.service.previewImport("p1", f.records);
    f.state.rows.push({ record_id: "new-reservation", fields: { "小红书账号": "账号甲", "小红书发布状态": "待发布", "发布时间": Date.parse(f.records[0].scheduledAt) + 60000 } });
    await assert.rejects(f.service.confirmImport("p1", preview.previewId, preview.approvalFingerprint), /间隔/);
    await noImportWrites(f);
  } finally { await f.service.dispose(); }
});

test("最终主题用于审批：不同扫描主题经input.topic或工作区覆盖合并后仍需批准", async t => {
  for (const mode of ["input.topic", "topicOverrides"]) await t.test(mode, async () => {
    const f = await approvalFixture();
    try {
      await fs.mkdir(path.join(f.root, "p1/materials/主题乙/模板3"), { recursive: true });
      await fs.writeFile(path.join(f.root, "p1/materials/主题乙/模板3/1.png"), png);
      const scan = await f.service.scan("p1", [f.records[0].sourceId]);
      const second = scan.topics.find(topic => topic.topic === "主题乙")!.notes[0];
      const records = [f.records[0], { ...f.records[1], noteKey: second.noteKey }];
      if (mode === "input.topic") for (const record of records) record.topic = "统一最终主题";
      else {
        const state = await f.service.getWorkspaceState("p1");
        await f.service.saveWorkspaceState("p1", state.revision, { ...state.state!, topicOverrides: { "主题甲": "统一最终主题", "主题乙": "统一最终主题" } });
      }
      const preview = await f.service.previewImport("p1", records);
      assert.equal(preview.summary.ready, 2, JSON.stringify(preview)); assert.equal(preview.approvals?.length, 1);
      assert.equal(preview.approvals![0].topicKey, "统一最终主题");
      await assert.rejects(f.service.confirmImport("p1", preview.previewId), /需要明确确认/);
      await noImportWrites(f);
      const { jobId } = await f.service.confirmImport("p1", preview.previewId, preview.approvalFingerprint);
      assert.equal((await finished(f.service, jobId)).state, "completed");
      assert.ok(f.state.rows.every(row => !("笔记主题" in row.fields)));
    } finally { await f.service.dispose(); }
  });
});

test("服务重启后从本地恢复最终主题，拦截跨店铺同课排期", async t => {
  for (const lostCreateResponse of [false, true]) await t.test(lostCreateResponse ? "建档成功但回执超时" : "建档正常返回", async () => {
    const f = await fixture({ lostCreateResponse });
    const reopened = f.openService();
    try {
      const { input } = await prepare(f);
      await fs.mkdir(path.join(f.root, "p1/materials/主题乙/模板2"), { recursive: true });
      await fs.writeFile(path.join(f.root, "p1/materials/主题乙/模板2/1.png"), png);
      const state = await f.service.getWorkspaceState("p1");
      await f.service.saveWorkspaceState("p1", state.revision, {
        ...state.state!,
        accounts: [...state.state!.accounts, { label: "账号乙", platform: "xiaohongshu", storeGroup: "店铺乙" }],
      });
      const first = await f.service.previewImport("p1", [{ ...input, topic: "同课最终主题" }]);
      const { jobId } = await f.service.confirmImport("p1", first.previewId);
      assert.equal((await finished(f.service, jobId)).results[0].status, lostCreateResponse ? "unknown" : "created");
      await f.service.dispose();
      const row = f.state.rows[0];
      assert.equal(row.fields["小红书发布状态"], "待处理");
      assert.equal("笔记主题" in row.fields, false);
      // 飞书查询可能用富文本返回指纹。
      row.fields["导入指纹"] = { value: [{ text: row.fields["导入指纹"] }] };
      const scan = await reopened.scan("p1", [input.sourceId]);
      const second = scan.topics.find(topic => topic.topic === "主题乙")!.notes[0];
      const next = { ...input, noteKey: second.noteKey, accountName: "账号乙", scheduledAt: "2026-11-01T09:01+08:00" };
      const blocked = await reopened.previewImport("p1", [{ ...next, topic: "同课最终主题" }]);
      assert.equal(blocked.summary.failed, 1);
      assert.match(blocked.records[0].error!, /跨店铺同主题.*间隔/);
      assert.equal((await reopened.previewImport("p1", [next])).summary.ready, 1);
      assert.equal(f.state.creates, 1);
    } finally {
      await f.service.dispose();
      await reopened.dispose();
    }
  });
});

test("复制冻结副本期间源文件变化：哈希不符在任务创建前拒绝", async t => {
  const f = await approvalFixture();
  try {
    const preview = await f.service.previewImport("p1", f.records);
    const copy = fs.copyFile.bind(fs);
    t.mock.method(fs, "copyFile", async (...args: Parameters<typeof copy>) => {
      if (String(args[0]).includes("模板2")) await fs.writeFile(args[0], Buffer.concat([png, Buffer.from("copy-race")]));
      return copy(...args);
    });
    await assert.rejects(f.service.confirmImport("p1", preview.previewId, preview.approvalFingerprint), /素材发生变化/);
    await noImportWrites(f);
    assert.deepEqual((await fs.readdir(path.join(f.root, "p1/.zhifa/runtime"))).filter(name => name.startsWith("preview-")), []);
  } finally { await f.service.dispose(); }
});

test("运行期间修改源素材仍只上传本预览已批准的独立只读副本", async () => {
  let changed = false; let materialRoot = "";
  const f = await approvalFixture({ beforeUpload: async () => {
    if (changed) return; changed = true;
    for (const template of ["模板1", "模板2"]) await fs.writeFile(path.join(materialRoot, template, "1.png"), Buffer.concat([png, Buffer.from("during-upload")]));
  } });
  materialRoot = path.join(f.root, "p1/materials/主题甲");
  try {
    const preview = await f.service.previewImport("p1", f.records);
    const unrelated = path.join(f.root, "p1/.zhifa/runtime/preview-unrelated");
    await fs.mkdir(unrelated); await fs.writeFile(path.join(unrelated, "keep.txt"), "other-run");
    const { jobId } = await f.service.confirmImport("p1", preview.previewId, preview.approvalFingerprint);
    const job = await finished(f.service, jobId);
    assert.equal(job.state, "completed", JSON.stringify(job)); assert.equal(f.state.uploadedFiles.length, 2);
    for (const file of f.state.uploadedFiles) {
      assert.ok(file.path.includes(`/preview-${preview.previewId}-`));
      assert.ok(!file.path.includes("/materials/")); assert.deepEqual(file.bytes, png);
      assert.equal(file.mode, 0o400);
      await assert.rejects(fs.stat(file.path), { code: "ENOENT" });
    }
    assert.notDeepEqual(await fs.readFile(path.join(materialRoot, "模板1/1.png")), png);
    assert.equal(f.state.creates, 2);
    assert.equal(job.materialSnapshot?.state, "released");
    await assert.rejects(fs.stat(job.materialSnapshot!.root), { code: "ENOENT" });
    assert.equal(await fs.readFile(path.join(unrelated, "keep.txt"), "utf8"), "other-run");
    const receipt = JSON.parse(await fs.readFile(path.join(f.root, `p1/.zhifa/runtime/job-${jobId}.json`), "utf8"));
    assert.equal(receipt.materialSnapshot.state, "released");
  } finally { await f.service.dispose(); }
});

test("失败或unknown任务保留自己冻结副本并将路径归属写入任务回执", async t => {
  for (const state of ["failed", "unknown"]) await t.test(state, async () => {
    const f = await approvalFixture(state === "unknown" ? { unknownCreate: true } : { beforeUpload: async () => { throw new Error("mock upload failure"); } });
    try {
      const preview = await f.service.previewImport("p1", f.records);
      const { jobId } = await f.service.confirmImport("p1", preview.previewId, preview.approvalFingerprint);
      const job = await finished(f.service, jobId);
      assert.equal(job.state, "failed"); assert.equal(job.results[0].status, state);
      assert.equal(job.materialSnapshot?.state, "retained");
      assert.equal(job.materialSnapshot?.previewId, preview.previewId);
      assert.ok(job.materialSnapshot!.root.includes(`/preview-${preview.previewId}-`));
      assert.deepEqual(await fs.readFile(path.join(job.materialSnapshot!.root, "0/image-0.png")), png);
      assert.deepEqual(await fs.readFile(path.join(f.root, "p1/materials/主题甲/模板1/1.png")), png);
      const receipt = JSON.parse(await fs.readFile(path.join(f.root, `p1/.zhifa/runtime/job-${jobId}.json`), "utf8"));
      assert.deepEqual(receipt.materialSnapshot, job.materialSnapshot);
      assert.equal(receipt.projectId, "p1");
    } finally { await f.service.dispose(); }
  });
});

test("工作区主题映射变化保持既有导入身份，老记录仍跳过且不重复建档", async () => {
  const f = await fixture();
  try {
    const { input } = await prepare(f);
    const preview = await f.service.previewImport("p1", [input]);
    const { jobId } = await f.service.confirmImport("p1", preview.previewId);
    assert.equal((await finished(f.service, jobId)).state, "completed");
    const fingerprint = preview.records[0].fingerprint;
    for (const topic of ["新主题映射", "再次修改主题映射"]) {
      const state = await f.service.getWorkspaceState("p1");
      await f.service.saveWorkspaceState("p1", state.revision, { ...state.state!, topicOverrides: { "主题甲": topic } });
      const repeated = await f.service.previewImport("p1", [input]);
      assert.equal(repeated.summary.skipped, 1); assert.equal(repeated.summary.ready, 0);
      assert.equal(repeated.records[0].fingerprint, fingerprint);
      assert.equal(repeated.records[0].recordId, "rec-1");
      assert.equal(f.state.creates, 1);
    }
  } finally { await f.service.dispose(); }
});

test("比特渠道按已确认字段建档并关联草稿，既有蚁小二导入不受影响", async () => {
  let attached=0,validated=0;
  const f=await fixture({bitbrowser:{validateImport:async()=>{validated++;},attach:async(_project,entry)=>{attached++;assert.equal(entry.fields["小红书发布渠道"],"比特浏览器");assert.equal(entry.fields["小红书发布状态"],"待处理");assert.equal(entry.images.length,1);return "local-bit-task";}}});
  try {
    const {input}=await prepare(f);
    input.channel="bitbrowser";input.bitbrowser={bindingId:"fixture-binding",review:{rightsConfirmed:true,factsConfirmed:true,platformRulesConfirmed:true,aiGenerated:false,commercial:false}};
    const preview=await f.service.previewImport("p1",[input]);assert.equal(preview.summary.failed,0);
    const {jobId}=await f.service.confirmImport("p1",preview.previewId);
    let job=await f.service.importJob("p1",jobId);
    for(let i=0;i<200&&job.state==="running";i++){await new Promise(resolve=>setTimeout(resolve,10));job=await f.service.importJob("p1",jobId);}
    assert.equal(job.state,"completed");assert.equal(job.results[0]!.feishuTaskId,"local-bit-task");assert.equal(attached,1);assert.ok(validated>=1);
    assert.equal(f.state.rows[0]!.fields["小红书发布渠道"],"比特浏览器");assert.equal(f.state.published,0);
  } finally {await f.service.dispose();}
});
test("比特预检缺绑定能力时拒绝，未上传素材或创建飞书记录", async()=>{
 const f=await fixture();try{
  const {input}=await prepare(f);input.channel="bitbrowser";
  const result=await f.service.previewImport("p1",[input]);assert.equal(result.summary.failed,1);assert.equal(f.state.uploads,0);assert.equal(f.state.creates,0);
 }finally{await f.service.dispose();}
});

test("飞书已建档但关联失败，再预览只恢复原关联，不重传素材或重复建档",async()=>{
 let attach=0;const f=await fixture({bitbrowser:{validateImport:async()=>{},attach:async()=>{attach++;if(attach===1)throw Error("mock link failure");return "recovered-local-task";}}});
 try{
  const {input}=await prepare(f);input.channel="bitbrowser";input.bitbrowser={bindingId:"fixture-binding",review:{rightsConfirmed:true,factsConfirmed:true,platformRulesConfirmed:true,aiGenerated:false,commercial:false}};
  const run=async()=>{const preview=await f.service.previewImport("p1",[input]);assert.equal(preview.summary.ready,1);const {jobId}=await f.service.confirmImport("p1",preview.previewId);let job=await f.service.importJob("p1",jobId);for(let i=0;i<200&&job.state==="running";i++){await new Promise(r=>setTimeout(r,10));job=await f.service.importJob("p1",jobId);}return job;};
  const first=await run();assert.equal(first.state,"failed");assert.equal(first.results[0]!.recordId,"rec-1");assert.equal(f.state.creates,1);const uploads=f.state.uploads;
  const recovery=await f.service.previewImport("p1",[input]);assert.equal(recovery.records[0]!.recordId,"rec-1");
  const original=f.state.rows[0]!;
  f.state.rows[0]={record_id:"rec-other",fields:{...original.fields,"发布时间":Date.parse(input.scheduledAt)+86_400_000}};
  const changed=await finished(f.service,(await f.service.confirmImport("p1",recovery.previewId)).jobId);
  assert.equal(changed.state,"failed");assert.match(changed.results[0]!.error!,/原飞书记录已变化/);
  assert.equal(attach,1);assert.equal(f.state.creates,1);assert.equal(f.state.uploads,uploads);
  f.state.rows[0]=original;
  const second=await run();assert.equal(second.state,"completed");assert.equal(second.results[0]!.feishuTaskId,"recovered-local-task");assert.equal(f.state.creates,1);assert.equal(f.state.uploads,uploads);
 }finally{await f.service.dispose();}
});

test('原总览合并比特运行与队列，按原记录去重并保留旧扫描时间和日志',async()=>{
 const old={recordId:'rec-shared',title:'旧渠道标题',publishTime:100,remainingMs:50};
 let running=true,reads=0;
 const f=await fixture({fakeScheduler:true,schedulerStatus:{running:false,activePlatforms:['douyin'],nextCheck:'2030-01-01T01:00:00Z',scheduledCount:2,scheduledTasks:[old,old],recentLogs:[{level:'info',message:'原扫描日志'}],currentProgress:{active:true,title:'原渠道任务'}},
  bitbrowser:{status:async project=>{assert.equal(project,'p1');reads++;return {running,scheduledTasks:[{...old,title:'比特原篇',publishTime:200},{recordId:'rec-bit',title:'比特下一篇',publishTime:300,remainingMs:250},{recordId:'rec-bit',title:'比特下一篇',publishTime:300,remainingMs:250}]};},validateImport:async()=>{throw Error('状态查询不建档');},attach:async()=>{throw Error('状态查询不接管任务');}}
 });
 try{
  const status=(await f.service.status('p1')).scheduler;
  assert.deepEqual(status.channels,{yixiaoer:{running:false,scheduledCount:1},bitbrowser:{running:true,scheduledCount:2}});
  assert.equal(status.running,true);assert.deepEqual(status.activePlatforms,['douyin','xiaohongshu']);assert.equal(status.scheduledCount,2);
  assert.deepEqual(status.scheduledTasks?.map(x=>[x.recordId,x.title]),[['rec-shared','比特原篇'],['rec-bit','比特下一篇']]);
  assert.equal(status.nextCheck,'2030-01-01T01:00:00Z');assert.deepEqual(status.recentLogs,[{level:'info',message:'原扫描日志'}]);assert.deepEqual(status.currentProgress,{active:true,title:'原渠道任务'});
  running=false;const stopped=(await f.service.status('p1')).scheduler;assert.equal(stopped.running,false);assert.deepEqual(stopped.activePlatforms,['douyin']);
  assert.equal(reads,2);assert.equal(f.state.requests.length,0);assert.equal(f.state.uploads,0);assert.equal(f.state.creates,0);assert.equal(f.state.published,0);
 }finally{await f.service.dispose();}
});

async function importOnce(f: Awaited<ReturnType<typeof fixture>>, sourceId: string, productionJobIds?: string[]) {
  const scan = await f.service.scan("p1", [sourceId]); const note = scan.topics[0].notes[0];
  const current = await f.service.getWorkspaceState("p1");
  await f.service.saveWorkspaceState("p1", current.revision, workspace([sourceId]));
  const preview = await f.service.previewImport("p1", [{ sourceId, noteKey: note.noteKey, platform: "xiaohongshu", accountName: "账号甲", scheduledAt: "2026-11-01T09:00+08:00", title: "主题甲", body: "资料正文", tags: ["语文"], productionJobIds }]);
  assert.equal(preview.summary.ready, 1, JSON.stringify(preview));
  const { jobId } = await f.service.confirmImport("p1", preview.previewId);
  return finished(f.service, jobId);
}
async function uploadSource(f: Awaited<ReturnType<typeof fixture>>) {
  const session = await f.service.beginUpload("p1", "上传副本");
  await f.service.uploadFile("p1", session.uploadId, "主题甲/模板1/1.png", new Blob([new Uint8Array(png)]).stream());
  await f.service.uploadFile("p1", session.uploadId, "主题甲/模板1/2.png", new Blob([new Uint8Array(png)]).stream());
  const source = await f.service.completeUpload("p1", session.uploadId);
  return { source, uploadRoot: path.join(f.root, "p1", source.relativePath) };
}
test("引用模式按原路径登记外部笔记目录，建档后原文件保留且不复制进项目", async () => {
  const f = await fixture();
  const external = path.join(f.root, "外部笔记", "批次一");
  await fs.mkdir(path.join(external, "主题甲", "模板1"), { recursive: true });
  await fs.writeFile(path.join(external, "主题甲", "模板1", "1.png"), png);
  await assert.rejects(f.service.registerSource("p1", "/"), /范围过大/);
  await assert.rejects(f.service.registerSource("p1", path.join(f.root, "不存在")), /不存在/);
  const source = await f.service.registerSource("p1", external);
  assert.equal(source.absolutePath, await fs.realpath(external)); assert.equal(source.relativePath, "");
  assert.equal((await f.service.registerSource("p1", external)).sourceId, source.sourceId);
  const job = await importOnce(f, source.sourceId);
  assert.equal(job.state, "completed"); assert.equal(job.results[0].status, "created");
  assert.equal(job.uploadCopyCleanup?.state, "none");
  assert.equal(job.materialSnapshot, undefined);
  assert.ok(await fs.stat(path.join(external, "主题甲", "模板1", "1.png")));
  await assert.rejects(fs.stat(path.join(f.root, "p1", "zhifa-imports")), /ENOENT/);
  assert.ok(f.state.uploadedFiles.length >= 1);
  for (const file of f.state.uploadedFiles) {
    assert.match(file.path, /workbench-attachment-/);
    assert.deepEqual(file.bytes, png);
    await assert.rejects(fs.stat(file.path), /ENOENT/);
  }
});
test("重新扫描已移走的项目素材时提示选择目录，保留原草稿设置", async () => {
  const f = await fixture();
  try {
    const { source } = await prepare(f);
    const before = await f.service.getWorkspaceState("p1");
    await fs.rename(path.join(f.root, "p1", "materials"), path.join(f.root, "moved-materials"));
    await assert.rejects(f.service.scan("p1", [source.sourceId]), /原素材目录已不存在/);
    assert.deepEqual(await f.service.getWorkspaceState("p1"), before);
  } finally { await f.service.dispose(); }
});
test("引用目录在附件上传期间变化时不创建飞书记录", async () => {
  let firstImage = "";
  const f = await fixture({ beforeUpload: async () => { await fs.appendFile(firstImage, "changed"); } });
  const external = path.join(f.root, "外部笔记", "批次变化");
  const note = path.join(external, "主题甲", "模板1");
  await fs.mkdir(note, { recursive: true });
  firstImage = path.join(note, "1.png");
  await fs.writeFile(firstImage, png);
  await fs.writeFile(path.join(note, "2.png"), png);
  const source = await f.service.registerSource("p1", external);
  const job = await importOnce(f, source.sourceId);
  assert.equal(job.state, "failed");
  assert.match(job.results[0]!.error!, /素材发生变化/);
  assert.equal(f.state.creates, 0);
  assert.equal(job.materialSnapshot, undefined);
});
test("上传副本建档全部成功后自动删除该笔记副本并记录日志，上传目录与其他内容保留", async () => {
  const f = await fixture();
  const { source, uploadRoot } = await uploadSource(f);
  const job = await importOnce(f, source.sourceId);
  assert.equal(job.state, "completed");
  assert.equal(job.uploadCopyCleanup?.state, "released");
  assert.deepEqual(job.uploadCopyCleanup?.removed, [path.join(source.relativePath, "主题甲", "模板1")]);
  await assert.rejects(fs.stat(path.join(uploadRoot, "主题甲")), /ENOENT/);
  assert.ok((await fs.stat(uploadRoot)).isDirectory());
  const log = await fs.readFile(path.join(f.root, "p1", ".zhifa", "runtime", "upload-copy-cleanup.log"), "utf8");
  assert.match(log, /"state":"released"/);
});
test("上传副本在建档未全部成功或关闭开关时保留", async () => {
  const off = await fixture({ releaseUploadCopies: false });
  const kept = await uploadSource(off);
  const keptJob = await importOnce(off, kept.source.sourceId);
  assert.equal(keptJob.uploadCopyCleanup?.state, "kept");
  assert.ok(await fs.stat(path.join(kept.uploadRoot, "主题甲", "模板1", "1.png")));
  const broken = await fixture({ unknownCreate: true });
  const pending = await uploadSource(broken);
  const failedJob = await importOnce(broken, pending.source.sourceId);
  assert.equal(failedJob.state, "failed"); assert.equal(failedJob.uploadCopyCleanup?.state, "kept");
  assert.ok(await fs.stat(path.join(pending.uploadRoot, "主题甲", "模板1", "2.png")));
});
test("整批制作副本只在原上传任务全部成功后进入清理", async () => {
  const ids = ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"];
  const calls: { jobIds: string[]; files: string[] }[] = [];
  const release: NonNullable<ZhifaIntegrationOptions["releaseProduction"]> = async (jobIds, files) => {
    calls.push({ jobIds, files });
    return { state: "released", removed: files };
  };
  const ok = await fixture({ releaseProduction: release });
  const source = await uploadSource(ok);
  const job = await importOnce(ok, source.source.sourceId);
  assert.equal(job.state, "completed");
  assert.deepEqual(calls.map(call => call.jobIds), [[]]);
  assert.equal(calls[0].files.length, 2);
  const fail = await fixture({ releaseProduction: release, unknownCreate: true });
  const pending = await uploadSource(fail);
  assert.equal((await importOnce(fail, pending.source.sourceId, ids)).state, "failed");
  assert.equal(calls.length, 1);
});
test("上传副本目录混有其他内容时不删除", async () => {
  const f = await fixture();
  const { source, uploadRoot } = await uploadSource(f);
  await fs.writeFile(path.join(uploadRoot, "主题甲", "模板1", "说明.txt"), "keep");
  const job = await importOnce(f, source.sourceId);
  assert.equal(job.uploadCopyCleanup?.state, "partial");
  assert.ok(await fs.stat(path.join(uploadRoot, "主题甲", "模板1", "1.png")));
});
