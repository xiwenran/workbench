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
  options: { port: number; sessionToken?: string }
) {
  const app = new Hono();

  app.use("/conversations", localSessionGuard(options));
  app.use("/conversations/*", localSessionGuard(options));
  app.use("/conversations/*", bodyLimit({ maxSize: 2 * 1024 * 1024 }));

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
    try{return c.json(await service.readFilePreview(c.req.param('id'),c.req.query('path')??''));}
    catch{return c.json({error:'文件无法预览，请确认它是当前项目内可读取的普通文本，且不超过 512 KB。'},400);}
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
