import type { KnowledgeRadarService } from '../../../packages/core/src/knowledge-radar-service.js';
import type { KnowledgeRelationsService } from '../../../packages/core/src/knowledge-relations-service.js';
import type { EchoPipelineReviewService, PipelineSource } from '../../../packages/core/src/echo-pipeline-review.js';
import type { KnowledgeAttachmentService } from '../../../packages/core/src/knowledge-attachments.js';
import { createHash } from 'node:crypto';
import type { KnowledgeCompositeSaveService } from '../../../packages/core/src/knowledge-composite-save.js';
import type { EchoMaintenanceSource } from '../../../packages/core/src/echo-maintenance-source.js';
import { Hono, type Context } from "hono";
import { KnowledgeLibraryError, type KnowledgeLibrary } from "../../../packages/core/src/knowledge-library.js";
import { localSessionGuard, type LocalSessionOptions } from "../local-session.js";
import { KnowledgeWorkflowRules, KnowledgeWorkflowRuleError } from "../../../packages/core/src/knowledge-workflow-rules.js";
import { KnowledgeInitializer, KnowledgeInitializerError } from "../../../packages/core/src/knowledge-initializer.js";
import { KnowledgeLintService } from "../../../packages/core/src/knowledge-lint-service.js";
import { KnowledgeSaveError, type KnowledgeSaveService } from "../../../packages/core/src/knowledge-save-service.js";
import { KnowledgeIngestError, type KnowledgeIngestService } from "../../../packages/core/src/knowledge-ingest-service.js";
import { KnowledgeIntakeError, type KnowledgeIntakeService } from "../../../packages/core/src/knowledge-intake-service.js";
import type { EchoSyncWriteService } from "../../../packages/core/src/echo-sync-write-service.js";
import type { KnowledgeReaderStore } from '../../../packages/core/src/knowledge-reader-store.js';
import type { KnowledgePageEditor } from '../../../packages/core/src/knowledge-page-editor.js';

export function createKnowledgeRouter(library: KnowledgeLibrary, options: LocalSessionOptions, rules = new KnowledgeWorkflowRules(), initializer = new KnowledgeInitializer(), lint = new KnowledgeLintService(library), saver?: KnowledgeSaveService, ingest?: KnowledgeIngestService, intake?: KnowledgeIntakeService, sync?: EchoSyncWriteService, runtimeResources?: { available: boolean; reason?: string }, reader?: KnowledgeReaderStore, editor?: KnowledgePageEditor, composite?: KnowledgeCompositeSaveService, maintenance?: EchoMaintenanceSource, attachments?: KnowledgeAttachmentService, pipelineReview?: EchoPipelineReviewService, relations?: KnowledgeRelationsService, radar?: KnowledgeRadarService) {
  const app = new Hono();
  app.use("/knowledge/*", localSessionGuard(options));
  app.use('/knowledge/*', async (c, next) => {
    const action = c.req.path.split('/knowledge/')[1]?.split('/')[0] ?? '';
    if (runtimeResources && !runtimeResources.available && !['status', 'register', 'remove', 'list', 'directory', 'search', 'read', 'asset', 'reader', 'usage-rules', 'libraries', 'reference', 'maintenance-source', 'sort-preference'].includes(action)) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: runtimeResources.reason ?? '知识库运行资源不可用，请更新工作台', code: 'ECHO_RUNTIME_UNAVAILABLE' }, 503);
    }
    await next();
  });
  app.get("/knowledge/usage-rules", async (c) => {
    try { const source = c.req.query("source") ?? "obsidian"; return c.json({ rules: await library.usageRules(source as "obsidian" | "feishu") }); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "规则读取失败" }, 400); }
  });
  app.put("/knowledge/usage-rules", async (c) => {
    try { return c.json(await library.saveUsageRules(await c.req.json())); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "规则未保存" }, 400); }
  });
  app.use("/knowledge/*", async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
  const checked = (handler: (c: Context) => Promise<Response>) => async (c: Context) => {
    try { return await handler(c); }
    catch (error) {
      if (error instanceof KnowledgeIntakeError) return c.json({ error: error.message, code: error.code }, error.status);
      if (error instanceof KnowledgeIngestError) return c.json({ error: error.message, code: error.code, target: error.target }, error.status);
      if (error instanceof KnowledgeSaveError) return c.json({ error: error.message, code: error.code, partialCreatedPaths: error.partialCreatedPaths, target: error.target, stage: error.stage }, error.status);
      if (error instanceof KnowledgeLibraryError) return c.json({ error: error.message, code: error.code }, error.status);
      if (error instanceof KnowledgeWorkflowRuleError) return c.json({ error: error.message, code: error.code }, error.status);
      if (error instanceof KnowledgeInitializerError) return c.json({ error: error.message, code: error.code, partialCreatedPaths: error.partialCreatedPaths, ...(error.target ? { target: error.target } : {}) },
        error.partialCreatedPaths.length ? 500 : error.code === "TARGET_EXISTS" || error.code === "PREVIEW_CHANGED" ? 409 :
        error.code.startsWith("SOURCE_") || error.code === "CREATE_FAILED" ? 500 : 400);
      return c.json({ error: "知识库操作失败，请检查本机存储权限", code: "KNOWLEDGE_IO_ERROR" }, 500);
    }
  };
  for (const action of ['prepare', 'status', 'stage'] as const) app.post(`/knowledge/relations/${action}`, checked(async c => {
    if (!relations) throw new KnowledgeLibraryError('关系审阅所需运行资源未就绪', 'RELATIONS_UNAVAILABLE', 503);
    return c.json(await relations[action](await c.req.json()));
  }));
  app.post('/knowledge/pipeline/preview', checked(async c => {
    if (!pipelineReview) throw new KnowledgeLibraryError('管线审阅服务不可用', 'PIPELINE_UNAVAILABLE', 500);
    return c.json(await pipelineReview.prepare(await c.req.json() as PipelineSource));
  }));
  app.get('/knowledge/pipeline/constraint', checked(async c => {
    if (!pipelineReview) throw new KnowledgeLibraryError('管线审阅服务不可用', 'PIPELINE_UNAVAILABLE', 500);
    const projectId = c.req.query('projectId'), contentId = c.req.query('contentId');
    if (!projectId || !contentId || Object.keys(c.req.query()).some(k => !['projectId', 'contentId'].includes(k))) throw new KnowledgeLibraryError('请选择项目稿件', 'PIPELINE_REQUEST_INVALID');
    return c.json(await pipelineReview.constraint(projectId, contentId));
  }));
  app.post('/knowledge/pipeline/draft', checked(async c => {
    if (!pipelineReview) throw new KnowledgeLibraryError('管线审阅服务不可用', 'PIPELINE_UNAVAILABLE', 500);
    const body = await c.req.json();
    if (!body || Object.keys(body).join(',') !== 'reviewId' || typeof body.reviewId !== 'string') throw new KnowledgeLibraryError('请选择待审阅的管线结果', 'PIPELINE_REQUEST_INVALID');
    return c.json(await pipelineReview.materialize(body.reviewId));
  }));
  app.get('/knowledge/sort-preference', checked(async c => {
    if (Object.keys(c.req.query()).length) throw new KnowledgeLibraryError('排序设置不接受额外参数', 'INVALID_SORT_PREFERENCE');
    return c.json(await library.sortPreference());
  }));
  app.put('/knowledge/sort-preference', checked(async c => {
    if (Object.keys(c.req.query()).length) throw new KnowledgeLibraryError('排序设置不接受额外参数', 'INVALID_SORT_PREFERENCE');
    const body = await c.req.json().catch(() => { throw new KnowledgeLibraryError('排序设置必须为 JSON 对象', 'INVALID_SORT_PREFERENCE'); });
    return c.json(await library.saveSortPreference(body));
  }));
  app.get('/knowledge/attachments/download', checked(async c => {
    if (!attachments) throw new KnowledgeSaveError('附件读取资源不可用', 'ATTACHMENT_UNAVAILABLE', 503);
    if (Object.keys(c.req.query()).sort().join(',') !== 'path,scope' || c.req.queries('path')?.length !== 1 || c.req.queries('scope')?.length !== 1) throw new KnowledgeSaveError('附件读取只接受准确路径与原库范围', 'ATTACHMENT_INVALID');
    const file = await attachments.download({ path: c.req.query('path'), scope: c.req.query('scope') });
    c.header('Content-Type', file.contentType);
    c.header('Content-Disposition', `attachment; filename="document.${file.name.split('.').pop()}"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16))}`);
    c.header('X-Content-Type-Options', 'nosniff'); c.header('Content-Security-Policy', "sandbox; default-src 'none'");
    c.header('ETag', `"${file.sha256}"`);
    return c.body(new Uint8Array(file.data));
  }));
  for (const action of ['browse', 'preview', 'confirm', 'reconcile'] as const) app.post(`/knowledge/attachments/${action}`, checked(async c => {
    if (!attachments) throw new KnowledgeSaveError('附件保存资源不可用', 'ATTACHMENT_UNAVAILABLE', 503);
    if (Object.keys(c.req.query()).length) throw new KnowledgeSaveError('附件请求不接受查询参数', 'ATTACHMENT_INVALID');
    const input = await c.req.json().catch(() => { throw new KnowledgeSaveError('附件请求必须为 JSON', 'ATTACHMENT_INVALID'); });
    return c.json(await attachments[action](input));
  }));
  app.get('/knowledge/maintenance-source/status', checked(async c => {
    if (!maintenance) throw new KnowledgeSaveError('来源维护不可用', 'MAINTENANCE_UNAVAILABLE', 503);
    return c.json({ ...await maintenance.status(), captureTypes: await maintenance.captureTypes() });
  }));
  for (const action of ['setRoot', 'disconnect', 'context', 'prepare', 'reconcile'] as const) app.post(`/knowledge/maintenance-source/${action}`, checked(async c => {
    if (!maintenance) throw new KnowledgeSaveError('来源维护不可用', 'MAINTENANCE_UNAVAILABLE', 503);
    if (Object.keys(c.req.query()).length) throw new KnowledgeSaveError('来源请求不接受查询范围', 'MAINTENANCE_INVALID');
    const body = await c.req.json().catch(() => { throw new KnowledgeSaveError('来源请求必须为 JSON', 'MAINTENANCE_INVALID'); });
    if (action === 'disconnect') {
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) throw new KnowledgeSaveError('断开来源不接受参数', 'MAINTENANCE_INVALID');
      return c.json(await maintenance.disconnect());
    }
    return c.json(await maintenance[action](body));
  }));
  for (const action of ['prepare', 'confirm', 'pending', 'abandon'] as const) app.post(`/knowledge/composite/${action}`, checked(async c => {
    if (!composite) throw new KnowledgeSaveError('组合保存运行资源不可用', 'COMPOSITE_UNAVAILABLE', 503);
    if (Object.keys(c.req.query()).length) throw new KnowledgeSaveError('组合保存不接受查询范围', 'COMPOSITE_INVALID');
    const body = await c.req.json().catch(() => { throw new KnowledgeSaveError('组合保存请求必须为 JSON', 'COMPOSITE_INVALID'); });
    return c.json(await composite[action](body));
  }));
  app.get('/knowledge/composite/status', checked(async c => {
    if (!composite) throw new KnowledgeSaveError('组合保存运行资源不可用', 'COMPOSITE_UNAVAILABLE', 503);
    if (Object.keys(c.req.query()).join(',') !== 'previewId') throw new KnowledgeSaveError('只接受组合计划标识', 'COMPOSITE_INVALID');
    return c.json(await composite.status(c.req.query('previewId')!));
  }));
  app.get('/knowledge/reader/document', checked(async c => {
    if (!reader) throw new KnowledgeLibraryError('阅读记录服务不可用', 'READER_UNAVAILABLE', 500);
    if (Object.keys(c.req.query()).join(',') !== 'path') throw new KnowledgeLibraryError('阅读记录只接受库内路径', 'READER_INVALID');
    return c.json({ ...await reader.snapshot(c.req.query('path')), editingAvailable: !!editor, compositeAvailable: !!composite });
  }));
  app.post('/knowledge/reader/state', checked(async c => {
    if (!reader) throw new KnowledgeLibraryError('阅读记录服务不可用', 'READER_UNAVAILABLE', 500);
    const body = await c.req.json().catch(() => { throw new KnowledgeLibraryError('阅读记录请求必须为 JSON', 'READER_INVALID'); });
    return c.json(await reader.mutate(body));
  }));
  for (const operation of ['preview','confirm'] as const) app.post(`/knowledge/editor/${operation}`, checked(async c => {
    if (!editor) throw new KnowledgeSaveError('正文保存资源不可用，请更新工作台', 'EDITOR_UNAVAILABLE', 500);
    const body = await c.req.json().catch(() => { throw new KnowledgeSaveError('正文保存请求必须为 JSON', 'EDITOR_INVALID'); });
    return c.json(await editor[operation](body));
  }));
  app.get("/knowledge/sync/routes", checked(async c => {
    if (!sync) throw new KnowledgeSaveError("同步服务不可用", "SYNC_UNAVAILABLE", 500);
    if (Object.keys(c.req.query()).length) throw new KnowledgeSaveError("同步关系不接受额外参数", "SYNC_REQUEST_INVALID");
    return c.json(await sync.routes());
  }));
  for (const operation of ["preview", "confirm"] as const) app.post(`/knowledge/sync/${operation}`, checked(async c => {
    if (!sync) throw new KnowledgeSaveError("同步服务不可用", "SYNC_UNAVAILABLE", 500);
    if (Object.keys(c.req.query()).length) throw new KnowledgeSaveError("同步不接受额外参数", "SYNC_REQUEST_INVALID");
    const body = await c.req.json().catch(() => { throw new KnowledgeSaveError("同步请求必须为 JSON 对象", "SYNC_REQUEST_INVALID"); });
    return c.json(await sync[operation](body));
  }));
  app.get('/knowledge/radar/status', checked(async c => {
    if (!radar) throw new KnowledgeIntakeError('知识雷达不可用', 'RADAR_UNAVAILABLE', 500);
    return c.json(await radar.status());
  }));
  app.put('/knowledge/radar/config', checked(async c => {
    if (!radar) throw new KnowledgeIntakeError('知识雷达不可用', 'RADAR_UNAVAILABLE', 500);
    if (Object.keys(c.req.query()).length) throw new KnowledgeIntakeError('雷达不接受附加查询参数', 'RADAR_INVALID');
    return c.json(await radar.save(await c.req.json()));
  }));
  for (const operation of ['scan', 'handoff'] as const) app.post(`/knowledge/radar/${operation}`, checked(async c => {
    if (!radar) throw new KnowledgeIntakeError('知识雷达不可用', 'RADAR_UNAVAILABLE', 500);
    if (Object.keys(c.req.query()).length) throw new KnowledgeIntakeError('雷达不接受附加查询参数', 'RADAR_INVALID');
    return c.json(await radar[operation](await c.req.json()));
  }));
  const intakeFields = {
    snapshot: ["projectId", "sourceText", "sourceUrl", "intent", "requestFeishuSuggestion", "referencePaths"],
    start: ["projectId", "runId", "cwd"], review: ["projectId", "runId", "threadId"],
    save: ["projectId", "runId", "expectedReviewHash", "confirmed"]
  } as const;
  for (const operation of ["snapshot", "start", "review", "save"] as const) app.post(`/knowledge/intake/${operation}`, checked(async (c) => {
    if (!intake) throw new KnowledgeIntakeError("资料收件服务不可用", "INTAKE_UNAVAILABLE", 500);
    if (Object.keys(c.req.query()).length) throw new KnowledgeIntakeError("资料收件不接受额外路径或范围参数", "INVALID_INTAKE_REQUEST");
    const input: unknown = await c.req.json().catch(() => { throw new KnowledgeIntakeError("资料收件请求必须为 JSON 对象", "INVALID_INTAKE_REQUEST"); });
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !(intakeFields[operation] as readonly string[]).includes(key))) {
      throw new KnowledgeIntakeError("资料收件请求包含未知字段", "INVALID_INTAKE_REQUEST");
    }
    return c.json(await intake[operation](input));
  }));
  app.get("/knowledge/intake/list", checked(async (c) => {
    if (!intake) throw new KnowledgeIntakeError("资料收件服务不可用", "INTAKE_UNAVAILABLE", 500);
    if (Object.keys(c.req.query()).join(",") !== "projectId") throw new KnowledgeIntakeError("结果列表只接受项目引用", "INVALID_INTAKE_REQUEST");
    return c.json(await intake.list({ projectId: c.req.query("projectId") }));
  }));
  app.get("/knowledge/intake/run", checked(async (c) => {
    if (!intake) throw new KnowledgeIntakeError("资料收件服务不可用", "INTAKE_UNAVAILABLE", 500);
    if (Object.keys(c.req.query()).sort().join(",") !== "projectId,runId") throw new KnowledgeIntakeError("结果读取只接受项目与运行引用", "INVALID_INTAKE_REQUEST");
    return c.json(await intake.get({ projectId: c.req.query("projectId"), runId: c.req.query("runId") }));
  }));
  for (const operation of ["snapshot", "start", "review", "preview", "confirm", "cancel", "moc-preview", "moc-confirm", "inbox-preview", "inbox-confirm"] as const) app.post(`/knowledge/ingest/${operation}`, checked(async (c) => {
    if (!ingest) throw new KnowledgeIngestError("沉淀服务不可用", "INGEST_UNAVAILABLE", 500);
    if (Object.keys(c.req.query()).length) throw new KnowledgeIngestError("沉淀请求不接受额外路径或范围参数", "INVALID_INGEST_REQUEST");
    const input: unknown = await c.req.json().catch(() => { throw new KnowledgeIngestError("沉淀请求必须为 JSON 对象", "INVALID_INGEST_REQUEST"); });
    return c.json(await (operation === "inbox-preview" ? ingest.previewInbox(input) : operation === "inbox-confirm" ? ingest.confirmInbox(input) : operation === "moc-preview" ? ingest.previewMoc(input) : operation === "moc-confirm" ? ingest.confirmMoc(input) : ingest[operation](input)));
  }));
  app.get("/knowledge/ingest/list", checked(async (c) => {
    if (!ingest) throw new KnowledgeIngestError("沉淀服务不可用", "INGEST_UNAVAILABLE", 500);
    if (Object.keys(c.req.query()).join(",") !== "projectId") throw new KnowledgeIngestError("结果列表只接受项目引用", "INVALID_INGEST_REQUEST");
    return c.json(await ingest.list({ projectId: c.req.query("projectId") }));
  }));
  app.get("/knowledge/ingest/run", checked(async (c) => {
    if (!ingest) throw new KnowledgeIngestError("沉淀服务不可用", "INGEST_UNAVAILABLE", 500);
    if (Object.keys(c.req.query()).sort().join(",") !== "projectId,runId") throw new KnowledgeIngestError("结果读取只接受项目与运行引用", "INVALID_INGEST_REQUEST");
    return c.json(await ingest.get({ projectId: c.req.query("projectId"), runId: c.req.query("runId") }));
  }));
  app.get("/knowledge/save/sections", checked(async (c) => {
    if (!saver) throw new KnowledgeSaveError("知识页保存服务不可用", "SAVE_UNAVAILABLE", 500);
    if (Object.keys(c.req.query()).sort().join(",") !== "captureType,targetPath") throw new KnowledgeSaveError("章节读取只接受记录类型与目标路径", "INVALID_SAVE_REQUEST");
    return c.json(await saver.sections({ targetPath: c.req.query("targetPath"), captureType: c.req.query("captureType") }));
  }));
  for (const operation of ["preview", "confirm"] as const) app.post(`/knowledge/save/${operation}`, checked(async (c) => {
    if (!saver) throw new KnowledgeSaveError("知识页保存服务不可用", "SAVE_UNAVAILABLE", 500);
    if (Object.keys(c.req.query()).length) throw new KnowledgeSaveError("保存不接受额外路径或范围参数", "INVALID_SAVE_REQUEST");
    const input: unknown = await c.req.json().catch(() => { throw new KnowledgeSaveError("保存请求必须为 JSON 对象", "INVALID_SAVE_REQUEST"); });
    return c.json(operation === "preview" ? await saver.preview(input) : await saver.confirm(input));
  }));
  for (const operation of ["preview", "confirm"] as const) app.post(`/knowledge/moc/${operation}`, checked(async (c) => {
    if (!saver) throw new KnowledgeSaveError("知识页保存服务不可用", "SAVE_UNAVAILABLE", 500);
    if (Object.keys(c.req.query()).length) throw new KnowledgeSaveError("导航页操作不接受额外范围参数", "INVALID_MOC_REQUEST");
    const input: unknown = await c.req.json().catch(() => { throw new KnowledgeSaveError("请求必须为 JSON 对象", "INVALID_MOC_REQUEST"); });
    return c.json(operation === "preview" ? await saver.previewMoc(input) : await saver.confirmMoc(input));
  }));
  for (const operation of ["plan", "create"] as const) app.post(`/knowledge/initialize/${operation}`, checked(async (c) => {
    let input: unknown;
    try { input = await c.req.json(); } catch { throw new KnowledgeLibraryError("新库参数必须为 JSON 对象", "INVALID_INITIALIZATION"); }
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new KnowledgeLibraryError("新库参数必须为对象", "INVALID_INITIALIZATION");
    const body = input as Record<string, unknown>;
    const keys = operation === "plan" ? ["name", "parentDirectory"] : ["expectedPreviewHash", "name", "parentDirectory"];
    if (Object.keys(body).sort().join(",") !== keys.join(",") || typeof body.parentDirectory !== "string" || typeof body.name !== "string" ||
        (operation === "create" && (typeof body.expectedPreviewHash !== "string" || !/^[a-f0-9]{64}$/.test(body.expectedPreviewHash)))) {
      throw new KnowledgeLibraryError("新库参数需要父目录、名称，创建时需携带预览摘要", "INVALID_INITIALIZATION");
    }
    const target = { parentDirectory: body.parentDirectory, name: body.name };
    return c.json(operation === "plan" ? await initializer.plan(target) : await initializer.create({ ...target, expectedPreviewHash: body.expectedPreviewHash as string }));
  }));
  app.get("/knowledge/workflow-rules", checked(async (c) => {
    if (Object.keys(c.req.query()).length) throw new KnowledgeWorkflowRuleError("规则清单不接受自定义路径", "INVALID_RULE_REQUEST", 400);
    return c.json(await rules.list());
  }));
  app.get("/knowledge/workflow-rules/:id", checked(async (c) => {
    if (Object.keys(c.req.query()).length) throw new KnowledgeWorkflowRuleError("规则读取只接受固定流程标识", "INVALID_RULE_REQUEST", 400);
    return c.json(await rules.read(c.req.param("id")));
  }));
  app.get('/knowledge/libraries', checked(async c => {
    if (Object.keys(c.req.query()).length) throw new KnowledgeLibraryError('知识库清单不接受额外参数', 'INVALID_LIBRARY');
    return c.json(await library.libraries());
  }));
  app.post('/knowledge/libraries/register', checked(async c => c.json(await library.registerLibrary(await c.req.json()))));
  for (const action of ['activate', 'remove'] as const) app.post(`/knowledge/libraries/${action}`, checked(async c => {
    const body = await c.req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).join(',') !== 'id') throw new KnowledgeLibraryError('仅接受已登记知识库标识', 'INVALID_LIBRARY');
    return c.json(await (action === 'activate' ? library.activateLibrary(body.id) : library.removeLibrary(body.id)));
  }));
  app.post('/knowledge/reference', checked(async c => {
    const body = await c.req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).sort().join(',') !== 'authorizationRevision,libraryId,path') throw new KnowledgeLibraryError('引用仅接受原库身份、授权版本与库内路径', 'REFERENCE_CONTEXT_CHANGED');
    const result = await library.readFromLibrary(body.libraryId, body.authorizationRevision, body.path);
    return c.json({ ...result, sha256: createHash('sha256').update(result.content).digest('hex') });
  }));
  app.get("/knowledge/status", checked(async (c) => c.json(await library.status())));
  app.post("/knowledge/lint", checked(async (c) => {
    const body: unknown = await c.req.json().catch(() => { throw new KnowledgeLibraryError("巡检请求必须为 JSON 对象", "INVALID_LINT_REQUEST"); });
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length || Object.keys(c.req.query()).length) throw new KnowledgeLibraryError("巡检仅使用当前已授权目录，不接受自定义路径", "INVALID_LINT_REQUEST");
    return c.json(await lint.run());
  }));
  app.put("/knowledge/register", checked(async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { throw new KnowledgeLibraryError("连接参数必须为 JSON 对象", "INVALID_CONNECTION"); }
    return c.json(await library.register(body));
  }));
  app.delete("/knowledge/remove", checked(async (c) => c.json(await library.remove())));
  app.get('/knowledge/directory', checked(async c => {
    if (Object.keys(c.req.query()).some(key => !['directory', 'order', 'cursor', 'activationNonce'].includes(key)) || ['directory', 'order', 'cursor', 'activationNonce'].some(key => (c.req.queries(key)?.length ?? 0) > 1)) throw new KnowledgeLibraryError('目录分页参数无效', 'INVALID_DIRECTORY_PAGE');
    return c.json(await library.listPage(c.req.query('directory'), { order: c.req.query('order') as 'name' | 'modified', cursor: c.req.query('cursor'), activationNonce: c.req.query('activationNonce') }));
  }));
  app.get("/knowledge/list", checked(async (c) => c.json(await library.list(c.req.query("directory")))));
  app.get("/knowledge/search", checked(async (c) => c.json(await library.search(c.req.query("q")))));
  app.get("/knowledge/read", checked(async (c) => c.json(await library.read(c.req.query("path")))));
  app.get('/knowledge/asset', checked(async c => {
    if (!['path','path,scope'].includes(Object.keys(c.req.query()).sort().join(',')) || c.req.queries('path')?.length !== 1 || (c.req.queries('scope')?.length ?? 0) > 1) throw new KnowledgeLibraryError('图片读取只接受库内路径和来源范围', 'INVALID_ASSET_REQUEST');
    const result = await library.asset(c.req.query('path'), c.req.query('scope'));
    return c.body(new Uint8Array(result.data), 200, { 'Content-Type': result.contentType, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
  }));
  return app;
}
