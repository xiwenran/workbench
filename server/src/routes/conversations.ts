import type { AuxWorkerService } from "../../../packages/core/src/aux-worker-service.js";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import path from "node:path";
import { streamSSE } from "hono/streaming";
import { localSessionGuard } from "../local-session.js";
import { InvalidConversationPreferencesError, InvalidWorkspaceDirectoryError, InvalidSkillRegistrationError, InvalidSkillConfigError, SkillConfigReadOnlyError, SkillConfigVerificationError, type ConversationService } from "../../../packages/core/src/conversation-service.js";
import type { ConversationApprovalInput, ConversationStartInput, ConversationTurnInput, ConversationSteerInput } from "../../../packages/core/src/conversation-types.js";
import type { WorkbenchService } from "../../../packages/core/src/workbench-service.js";
import { SourceCodexSessionError } from "../../../packages/core/src/source-codex-session-store.js";
import type { SourceCodexImportInput } from "../../../packages/core/src/conversation-types.js";

export function createConversationsRouter(
  service: ConversationService,
  workbench: WorkbenchService,
  options: { port: number; sessionToken?: string },
  auxWorkers?: AuxWorkerService
) {
  const app = new Hono();

  app.use("/conversations", localSessionGuard(options));
  app.use("/conversations/*", localSessionGuard(options));
  app.use("/conversations/*", bodyLimit({ maxSize: 2 * 1024 * 1024 }));

  app.get('/conversations/:id/publishing-preview', c => c.json(service.getPublishingImportPreview(c.req.param('id'))));
  app.post('/conversations/:id/publishing-preview/confirm', async c => {
    const input = await c.req.json().catch(() => null);
    if (input?.confirmed !== true || typeof input.previewId !== 'string') return c.json({ error: '请明确确认当前的发布预览' }, 400);
    try { return c.json(await service.confirmPublishingImport(c.req.param('id'), input.previewId)); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : '飞书建档未确认' }, 409); }
  });

  app.get("/conversations/recovery", async c => {
    try { return c.json(await service.recoveryCandidates()); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "会话恢复清单不可用" }, 503); }
  });
  app.post("/conversations/recovery/dismiss", async c => {
    const input = await c.req.json().catch(() => null);
    if (input?.confirmed !== true) return c.json({ error: "请先确认要忽略的提醒" }, 400);
    try { return c.json(await service.dismissRecovery(input.ids)); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "提醒未确认忽略" }, 409); }
  });
  app.post("/conversations/recovery/:id", async c => {
    const input = await c.req.json().catch(() => null);
    if (input?.confirmed !== true) return c.json({ error: "请先确认要恢复的会话" }, 400);
    try { return c.json(await service.resumeRecovery(c.req.param("id")), 201); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "会话未确认恢复" }, 409); }
  });

  const aux = () => { if (!auxWorkers) throw new Error("辅助执行器服务尚未连接"); return auxWorkers; };
  app.get("/conversations/aux-workers/status", async c => {
    try { return c.json(await aux().status()); } catch (error) { return c.json({ error: String(error) }, 400); }
  });
  app.put("/conversations/aux-workers/connection", async c => {
    try { const input = await c.req.json(); return c.json(await aux().connect(input.worker, input.executorPath)); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "连接未保存" }, 400); }
  });
  app.get("/conversations/:id/aux-workers", async c => {
    const threadId = c.req.param("id");
    try {
      await service.assertThreadExists(threadId);
      return c.json({ jobs: await aux().list(threadId), request: await aux().userRequest(threadId, c.req.query("turnId") ?? "") });
    }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "回执不可读取" }, 400); }
  });
  app.post("/conversations/:id/aux-workers/prepare", async c => {
    try {
      const input = await c.req.json(); const current = await service.read(c.req.param("id"));
      if (!current.link?.projectId) throw new Error("请在当前项目会话准备任务");
      const project = await workbench.getProject(current.link.projectId);
      if (path.resolve(project.path) !== path.resolve(current.thread.cwd ?? "") || path.resolve(current.link.cwd) !== path.resolve(project.path)) throw new Error("当前会话与项目目录不匹配");
      const source = await aux().userRequest(c.req.param("id"), input.turnId);
      if (!source) throw new Error("此回合没有已核对的本人辅助执行请求");
      return c.json(await aux().prepare(c.req.param("id"), project.id, {...source, nonSensitive: true}, source.sourceKey, source.mode));
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : "任务预览未生成" }, 400); }
  });
  for (const action of ["confirm", "stop", "collect"] as const) app.post(`/conversations/:id/aux-workers/:runId/${action}`, async c => {
    try {
      const threadId = c.req.param("id"), runId = c.req.param("runId");
      const current = await service.read(threadId); const job = await aux().read(runId, threadId);
      if (current.link?.projectId !== job.projectId) throw new Error("任务项目归属已变化");
      return c.json(action === "confirm" ? await aux().confirm(runId, threadId, await c.req.json()) : action === "collect" ? await aux().collect(runId, threadId) : await aux().stop(runId, threadId));
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : "任务操作失败" }, 400); }
  });

  app.get("/conversations/sources", async (c) => {
    try { return c.json(await service.listSources(c.req.query("cursor"))); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "原记录列表不可读取" }, error instanceof SourceCodexSessionError ? error.status : 500); }
  });
  app.get("/conversations/sources/:sourceKey/page", async (c) => {
    try { return c.json(await service.readSourcePage(c.req.param("sourceKey"), c.req.query("revision") ?? "", c.req.query("cursor"))); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "原记录不可读取" }, error instanceof SourceCodexSessionError ? error.status : 500); }
  });
  app.post("/conversations/sources/:sourceKey/import", async (c) => {
    let input: SourceCodexImportInput;
    try { input = await c.req.json<SourceCodexImportInput>(); }
    catch { return c.json({ error: "来源导入必须是有效 JSON" }, 400); }
    try {
      if (input?.projectId) {
        const project = await workbench.getProject(input.projectId);
        if (typeof input.cwd !== "string" || path.resolve(project.path) !== path.resolve(input.cwd)) return c.json({ error: "目标目录与内容项目不匹配" }, 400);
      }
      return c.json(await service.importSource(c.req.param("sourceKey"), input), 201);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : "来源导入失败；请检查会话列表后再操作" },
        error instanceof SourceCodexSessionError ? error.status : error instanceof InvalidWorkspaceDirectoryError ? 400 : 500);
    }
  });

  app.get("/conversations", async (c) => {
    const result = await service.list(c.req.query("cwd"), c.req.query("cursor"), c.req.query("scan") === "1", {
      ...(c.req.query("search") ? { searchTerm: c.req.query("search") } : {}),
      ...(c.req.query("archived") !== undefined ? { archived: c.req.query("archived") === "1" } : {})
    });
    return c.json(result);
  });
  app.get("/conversations/modes", async (c) => {
    try { return c.json(await service.modes()); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "模式目录不可用" }, 503); }
  });
  app.get('/conversations/:id/file-preview',async c=>{
    try{
      const result=await service.readFilePreview(c.req.param('id'),c.req.query('path')??'');
      if(result.image&&result.mimeType)return new Response(new Uint8Array(result.image),{headers:{'Content-Type':result.mimeType,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox"}});
      return c.json(result);
    }catch(error){return c.json({error:error instanceof Error?error.message:'文件无法预览，请稍后重试。'},400);}
  });
  app.get("/conversations/native-capabilities", (c) => c.json({ actions: service.nativeCapabilities() }));
  app.get("/conversations/approval-requirements", async (c) => {
    try { return c.json(await service.approvalRequirements()); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "审批要求不可用" }, 503); }
  });
  app.get("/conversations/client-state", async (c) => {
    try { return c.json(await service.clientState()); } catch (error) { return c.json({ error: error instanceof Error ? error.message : "草稿读取失败" }, 500); }
  });
  app.put("/conversations/client-state", async (c) => {
    try { const body = await c.req.json(); return c.json(await service.saveClientState(body.key, body.value)); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "草稿保存失败" }, 400); }
  });
  app.post("/conversations/:id/native/:action", async (c) => {
    try { return c.json(await service.nativeAction(c.req.param("id"), c.req.param("action"), await c.req.json())); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "原生会话操作失败" }, 400); }
  });
  app.post("/conversations/:id/review", async (c) => {
    try { return c.json(await service.review(c.req.param("id"), await c.req.json())); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "原生审查失败" }, 400); }
  });
  app.post("/conversations/:id/realtime/:action", async (c) => {
    try {
      const action = c.req.param("action");
      if (action !== "start" && action !== "stop") return c.json({ error: "语音操作无效" }, 400);
      const body = await c.req.json();
      await service.realtime(c.req.param("id"), action, body.sdp);
      return c.json({ accepted: true });
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : "当前账号或引擎未启用语音会话" }, 400); }
  });

  app.get("/conversations/preferences", async (c) => {
    try { return c.json(await service.getPreferences()); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "会话偏好读取失败" }, 500); }
  });

  app.put("/conversations/preferences", async (c) => {
    let body: unknown;
    try { body = await c.req.json(); }
    catch { return c.json({ error: "会话偏好必须是有效 JSON" }, 400); }
    try { return c.json(await service.setPreferences(body)); }
    catch (error) {
      if (error instanceof InvalidConversationPreferencesError) return c.json({ error: error.message }, 400);
      return c.json({ error: "会话偏好保存失败" }, 500);
    }
  });

  app.get("/conversations/skills", async (c) => {
    const cwd = c.req.query("cwd");
    if (!cwd) return c.json({ error: "cwd required" }, 400);
    try { return c.json(await service.skillInventory(cwd, c.req.query("forceReload") === "1", c.req.query("threadId"))); }
    catch (error) {
      return c.json({ error: error instanceof Error ? error.message : "原生技能清单读取失败" },
        error instanceof InvalidWorkspaceDirectoryError ? 400 : 500);
    }
  });

  app.get("/conversations/skill-registrations", async (c) => {
    try { return c.json({ registrations: await service.listSkillRegistrations() }); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "技能登记读取失败" }, 500); }
  });

  app.post("/conversations/skills/config", async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ error: "技能启停请求必须是有效 JSON" }, 400); }
    try { return c.json(await service.setSkillEnabled(body)); }
    catch (error) {
      return c.json({ error: error instanceof Error ? error.message : "技能启停失败" },
        error instanceof InvalidSkillConfigError || error instanceof InvalidWorkspaceDirectoryError ? 400 :
        error instanceof SkillConfigReadOnlyError ? 403 : error instanceof SkillConfigVerificationError ? 409 : 500);
    }
  });

  app.post("/conversations/skills/trash", async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ error: "删除技能请求必须是有效 JSON" }, 400); }
    try { return c.json(await service.trashSkill(body)); }
    catch (error) {
      return c.json({ error: error instanceof Error ? error.message : "删除技能失败" },
        error instanceof InvalidSkillConfigError || error instanceof InvalidWorkspaceDirectoryError ? 400 : error instanceof SkillConfigVerificationError ? 409 : 500);
    }
  });

  for (const method of ["post", "delete"] as const) {
    app[method]("/conversations/skill-registrations", async (c) => {
      let body: unknown;
      try { body = await c.req.json(); }
      catch { return c.json({ error: "技能登记必须是有效 JSON" }, 400); }
      try {
        const registrations = method === "post" ? await service.registerSkill(body) : await service.unregisterSkill(body);
        return c.json({ registrations }, method === "post" ? 201 : 200);
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : "技能登记保存失败" },
          error instanceof InvalidSkillRegistrationError ? 400 : 500);
      }
    });
  }

  app.get("/conversations/directories", async (c) => {
    try { return c.json({ directories: await service.listDirectories() }); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "目录登记读取失败" }, 500); }
  });

  for (const method of ["post", "delete"] as const) {
    app[method]("/conversations/directories", async (c) => {
      let body: unknown;
      try { body = await c.req.json(); }
      catch { return c.json({ error: "目录登记必须是有效 JSON" }, 400); }
      try {
        const directories = method === "post" ? await service.registerDirectory(body) : await service.unregisterDirectory(body);
        return c.json({ directories }, method === "post" ? 201 : 200);
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : "目录登记保存失败" },
          error instanceof InvalidWorkspaceDirectoryError ? 400 : 500);
      }
    });
  }

  app.post("/conversations", async (c) => {
    const body = await c.req.json<ConversationStartInput>();
    if (!body.cwd) return c.json({ error: "cwd required" }, 400);
    if (body.projectId) await workbench.getProject(body.projectId);
    try { return c.json(await service.start(body), 201); }
    catch (error) {
      if (error instanceof InvalidWorkspaceDirectoryError) return c.json({ error: error.message }, 400);
      if (body.mode !== undefined || body.preparation !== undefined) return c.json({ error: error instanceof Error ? error.message : "只读准备创建失败" }, 400);
      throw error;
    }
  });

  // Dedicated application inputs stay separate from native/model tool calls.
  app.get("/conversations/:id/collaboration", async (c) => {
    try { return c.json(await service.readCollaboration(c.req.param("id"))); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "协作记录读取失败" }, collaborationErrorStatus(error)); }
  });
  app.get("/conversations/:id/collaboration/previews/:previewId", async (c) => {
    try { return c.json(await service.readCollaborationPreview(c.req.param("id"), c.req.param("previewId"))); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "确认卡读取失败" }, collaborationErrorStatus(error)); }
  });
  app.get("/conversations/:id/collaboration/outcomes", async (c) => {
    try { return c.json(await service.listCollaborationOutcomes(c.req.param("id"))); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "成果记录读取失败" }, collaborationErrorStatus(error)); }
  });
  for (const action of ["prepare", "save"] as const) app.post(`/conversations/:id/collaboration/tasks/:taskId/outcomes/${action}`, async c => {
    let value: unknown;
    try { value = await c.req.json(); } catch { return c.json({ error: "成果请求必须是有效 JSON" }, 400); }
    try {
      const threadId = c.req.param("id"), taskId = c.req.param("taskId");
      return action === "prepare" ? c.json(await service.prepareCollaborationOutcome(threadId, taskId, value as Parameters<ConversationService["prepareCollaborationOutcome"]>[2])) : c.json(await service.saveCollaborationOutcome(threadId, taskId, value as Parameters<ConversationService["saveCollaborationOutcome"]>[2]));
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : "成果记录处理失败" }, collaborationErrorStatus(error)); }
  });
  app.post("/conversations/:id/collaboration/claim-preview",async c=>{
    try{return c.json(await service.claimCollaborationPreview(c.req.param("id"),await c.req.json()));}
    catch(error){return c.json({error:error instanceof Error?error.message:"范围卡领取未核实"},collaborationErrorStatus(error));}
  });
  app.post("/conversations/:id/collaboration/cancel-preview", async c => {
    try { return c.json(await service.cancelCollaborationPreview(c.req.param("id"), await c.req.json())); }
    catch(error) { return c.json({error:error instanceof Error ? error.message : "取消范围卡失败"},collaborationErrorStatus(error)); }
  });
  const collaborationRoutes = [
    ["prepare", "prepareCollaboration", ["action", "operationId", "contract", "sourceMessage", "taskId", "expectedRevision", "summary", "nextStep", "unresolvedOperations"]],
    ["confirm", "confirmCollaboration", ["operationId", "previewId", "expectedContractHash", "confirmed", "consent"]],
    ["tasks/:taskId/messages", "sendCollaboration", ["operationId", "expectedRevision", "contractHash", "text"]],
    ["tasks/:taskId/stop", "stopCollaboration", ["operationId", "expectedRevision", "expectedTurnId"]],
    ["questions/:questionId/answer", "answerCollaboration", ["operationId", "expectedRevision", "answers"]],
    ["tasks/:taskId/verify", "verifyCollaboration", ["operationId", "expectedRevision", "accepted", "evidenceRefs"]]
  ] as const;
  for (const [suffix, action, fields] of collaborationRoutes) {
    app.post(`/conversations/:id/collaboration/${suffix}`, async (c) => {
      let input: unknown;
      try { input = await c.req.json(); }
      catch { return c.json({ error: "协作请求必须是有效 JSON" }, 400); }
      if (!hasOnlyFields(input, fields)) return c.json({ error: "协作请求包含无效或额外字段" }, 400);
      const handoff = action === "prepareCollaboration" && (input.action === "executor-handoff" || input.action === "controller-handoff");
      if (handoff && (!hasOnlyFields(input, ["action", "operationId", "taskId", "expectedRevision", "summary", "nextStep", "unresolvedOperations"]) || typeof input.summary !== "string" || typeof input.nextStep !== "string" || !Array.isArray(input.unresolvedOperations) || input.unresolvedOperations.some((v: unknown) => typeof v !== "string"))) return c.json({ error: "交接请求格式无效" }, 400);
      if (action === "prepareCollaboration" && !handoff && (!hasOnlyFields(input, ["action", "operationId", "contract", "sourceMessage"]) || input.action !== undefined && input.action !== "create" || !hasOnlyFields(input.contract, ["name", "goal", "references", "writableFiles", "completionCriteria", "resultLocations"]))) {
        return c.json({ error: "协作合同包含无效或额外字段" }, 400);
      }
      if (action === "prepareCollaboration" && input.sourceMessage !== undefined) {
        const source = input.sourceMessage;
        if (!hasOnlyFields(source, ["turnId", "itemId", "textSha256"]) ||
          ["turnId", "itemId", "textSha256"].some((key) => typeof source[key] !== "string")) {
          return c.json({ error: "协作来源消息格式无效" }, 400);
        }
      }
      if (action === "answerCollaboration" && (!isRecord(input.answers) ||
        Object.values(input.answers).some((value) => !hasOnlyFields(value, ["answers"]) || !Array.isArray(value.answers) || value.answers.some((answer: unknown) => typeof answer !== "string")))) {
        return c.json({ error: "协作答案格式无效" }, 400);
      }
      try {
        const threadId = c.req.param("id");
        switch (action) {
          case "prepareCollaboration": return c.json(await service.prepareCollaboration(threadId, input as unknown as Parameters<ConversationService["prepareCollaboration"]>[1]));
          case "confirmCollaboration": return c.json(await service.confirmCollaboration(threadId, input as unknown as Parameters<ConversationService["confirmCollaboration"]>[1]));
          case "sendCollaboration": return c.json(await service.sendCollaboration(threadId, c.req.param("taskId")!, input as unknown as Parameters<ConversationService["sendCollaboration"]>[2]));
          case "stopCollaboration": return c.json(await service.stopCollaboration(threadId, c.req.param("taskId")!, input as unknown as Parameters<ConversationService["stopCollaboration"]>[2]));
          case "answerCollaboration": return c.json(await service.answerCollaboration(threadId, c.req.param("questionId")!, input as unknown as Parameters<ConversationService["answerCollaboration"]>[2]));
          case "verifyCollaboration": return c.json(await service.verifyCollaboration(threadId, c.req.param("taskId")!, input as unknown as Parameters<ConversationService["verifyCollaboration"]>[2]));
        }
      } catch (error) { return c.json({ error: error instanceof Error ? error.message : "协作操作失败" }, collaborationErrorStatus(error)); }
    });
  }

  app.get("/conversations/:id", async (c) => c.json(await service.read(c.req.param("id"))));
  app.post("/conversations/:id/capture-draft", async (c) => {
    try { return c.json(await service.saveCaptureDraft(c.req.param("id"), await c.req.json())); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "项目草稿交接失败" }, 400); }
  });
  app.post("/conversations/:id/capture-plan", async (c) => {
    try { return c.json(await service.prepareCapturePlan(c.req.param("id"), await c.req.json())); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "捕获计划生成失败" }, 400); }
  });
  app.get("/conversations/:id/capture-suggestion", async (c) => {
    try { return c.json(await service.readCaptureSuggestion(c.req.param("id"), { turnId: c.req.query("turnId"), itemId: c.req.query("itemId"), expectedTextSha256: c.req.query("expectedTextSha256") })); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "分类建议不可读取" }, 400); }
  });
  app.get("/conversations/:id/maintenance-suggestion", async (c) => {
    try { return c.json(await service.readMaintenanceSuggestion(c.req.param("id"), { turnId: c.req.query("turnId"), itemId: c.req.query("itemId"), expectedTextSha256: c.req.query("expectedTextSha256") })); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "维护建议不可读取" }, 400); }
  });
  app.post("/conversations/:id/capture-plan/cancel", async (c) => {
    try { return c.json(await service.cancelCapturePlan(c.req.param("id"), await c.req.json())); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "捕获预览释放失败" }, 400); }
  });
  app.get("/conversations/:id/usage", async (c) => {
    try { return c.json(await service.readUsage(c.req.param("id"))); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "本地用量不可读取" }, 409); }
  });
  app.get("/conversations/:id/sync-audit", async (c) => {
    try { return c.json(await service.readSyncAudit(c.req.param("id"))); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "同步审计不可读取" }, 409); }
  });
  app.get("/conversations/:id/page", async (c) => c.json(await service.readPage(c.req.param("id"), c.req.query("cursor"))));
  app.get("/conversations/:id/turns/:turnId/items/:itemId", async (c) => {
    const offset = Number(c.req.query("offset") ?? "0");
    try { return c.json(await service.readItemDetail(c.req.param("id"), c.req.param("turnId"), c.req.param("itemId"), offset)); }
    catch (error) {
      const message = error instanceof Error ? error.message : "详情不可读取";
      return c.json({ error: message }, message.startsWith("回合仍在执行") ? 409 : 400);
    }
  });
  app.get("/conversations/:id/media/:itemId", async (c) => {
    try {
      const media = await service.readMedia(c.req.param("id"), c.req.param("itemId"));
      return new Response(new Uint8Array(media.bytes), { headers: {
        "Content-Type": media.contentType, "Content-Length": String(media.bytes.length),
        "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"
      } });
    } catch { return c.json({ error: "图片不可预览" }, 404); }
  });

  app.post("/conversations/:id/turns", async (c) => {
    const input = await c.req.json<ConversationTurnInput>();
    return c.json(await service.startTurn(c.req.param("id"), input), 201);
  });

  app.post("/conversations/:id/steer", async (c) => {
    let input: ConversationSteerInput;
    try { input = await c.req.json<ConversationSteerInput>(); }
    catch { return c.json({ error: "追加要求必须是有效 JSON" }, 400); }
    try { return c.json(await service.steer(c.req.param("id"), input)); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "追加要求失败" }, 400); }
  });

  app.post("/conversations/:id/compact", async (c) => {
    try { return c.json(await service.compact(c.req.param("id"))); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "压缩请求失败" }, 400); }
  });
  app.get("/conversations/:id/queue", (c) => c.json({ queued: service.queued(c.req.param("id")) }));
  app.post("/conversations/:id/queue", async (c) => {
    try { const body = await c.req.json(); return c.json(await service.queue(c.req.param("id"), body.expectedTurnId, body.input)); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "下一轮排队失败" }, 400); }
  });
  app.delete("/conversations/:id/queue", (c) => c.json(service.cancelQueue(c.req.param("id"))));

  app.post("/conversations/:id/interrupt", async (c) => {
    const body = await c.req.text();
    let expectedTurnId: string | undefined;
    if (body) {
      try { const parsed = JSON.parse(body); if (typeof parsed.expectedTurnId !== "string") return c.json({ error: "回合标识无效" }, 400); expectedTurnId = parsed.expectedTurnId; }
      catch { return c.json({ error: "中断参数无效" }, 400); }
    }
    await service.interrupt(c.req.param("id"), expectedTurnId);
    return c.json({ ok: true });
  });

  app.get("/conversations/:id/events", (c) => streamSSE(c, async (stream) => {
    const threadId = c.req.param("id");
    const unsubscribe = service.onEvent(threadId, (event) => {
      void stream.writeSSE({ data: JSON.stringify(event), id: event.eventId,
        ...(event.method === "conversation/eventsGap" ? { event: "gap" } : {}) });
    }, c.req.header("last-event-id") ?? c.req.query("after"));
    const keepalive = setInterval(() => { void stream.writeSSE({ data: "{}", event: "keepalive" }); }, 15_000);
    try {
      await new Promise<void>((resolve) => {
        stream.onAbort(resolve);
        if (stream.aborted || c.req.raw.signal.aborted) resolve();
        else c.req.raw.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    } finally {
      clearInterval(keepalive);
      unsubscribe();
    }
  }));

  app.post("/conversations/:id/approvals/:requestId", async (c) => {
    const input = await c.req.json<ConversationApprovalInput>();
    try {
      await service.approve(c.req.param("id"), c.req.param("requestId"), input);
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  return app;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyFields(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).every((key) => fields.includes(key));
}

function collaborationErrorStatus(error: unknown): 400 | 403 | 404 | 409 | 500 | 503 {
  const status = error !== null && typeof error === "object" && "status" in error ? error.status : undefined;
  return status === 400 || status === 403 || status === 404 || status === 409 || status === 503 ? status : 500;
}
