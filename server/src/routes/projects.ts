import { Hono } from "hono";
import { bodyLimit } from 'hono/body-limit';
import fs from 'node:fs/promises';
import { rongjingAction, rongjingMedia } from './rongjing.js';
import type { WorkbenchService } from "../../../packages/core/src/workbench-service.js";
import { listProjectContents, getProjectContent, saveProjectTextContent, confirmProjectContent, trashSavedProjectContent } from "../../../packages/core/src/project-content-store.js";

import { ProjectInitializer, ProjectInitializationConflict } from "../../../packages/core/src/project-initializer.js";

export function createProjectsRouter(svc: WorkbenchService, initializer?: ProjectInitializer) {
  const app = new Hono();
  if (initializer) {
    const initialization = async (c: import("hono").Context, run: () => Promise<unknown>) => {
      try { return c.json(await run()); }
      catch (error) { if (error instanceof ProjectInitializationConflict) return c.json({ error: error.message }, 409); throw error; }
    };
    app.post("/projects/:projectId/initialization/preview", c => initialization(c, () => initializer.preview(c.req.param("projectId"))));
    app.post("/projects/:projectId/initialization/confirm", async c => {
      const body = await c.req.json();
      return initialization(c, () => initializer.confirm(c.req.param("projectId"), body.previewId, body.confirm === true));
    });
    app.get("/projects/:projectId/initialization/receipt", c => initialization(c, () => initializer.latest(c.req.param("projectId"))));
  }
  const imageType=(file:string)=>({'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.bmp':'image/bmp','.tif':'image/tiff','.tiff':'image/tiff'}[file.slice(file.lastIndexOf('.')).toLowerCase()]??'application/octet-stream');
  const image = async (file:string) => new Response(new Uint8Array(await fs.readFile(file)), {headers:{'Content-Type':imageType(file),'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
  app.post('/projects/:projectId/rongjing/sources',bodyLimit({maxSize:28_000_256,onError:c=>c.json({error:'请选择 20 MB 以内的图片'},413)}),async c=>rongjingAction(c,async()=>{
    const binary=c.req.header('Content-Type')?.split(';')[0]==='application/octet-stream';
    if(binary&&Number(c.req.header('Content-Length'))>20*1024*1024)throw new Error('请选择 20 MB 以内的图片');
    const body=binary?undefined:await c.req.json() as {data?:unknown;name?:unknown};
    const data=binary?Buffer.from(await c.req.arrayBuffer()):body?.data;
    const name=typeof (binary?c.req.query('name'):body?.name)==='string'?String(binary?c.req.query('name'):body?.name):undefined;
    return c.json(await svc.rongjingWorkspace.uploadSource(c.req.param('projectId'),data as string|Buffer,name),201);
  }));
  app.get('/projects/:projectId/rongjing/sources/:sourceId',async c=>rongjingAction(c,async()=>image(await svc.rongjingWorkspace.sourceFile(c.req.param('projectId'),c.req.param('sourceId')))));
  app.post('/projects/:projectId/rongjing/jobs',async c=>rongjingAction(c,async()=>c.json(await svc.rongjingWorkspace.start(c.req.param('projectId'),await c.req.json()),201)));
  app.get('/projects/:projectId/rongjing/jobs',async c=>rongjingAction(c,async()=>c.json(await svc.rongjingWorkspace.history(c.req.param('projectId')))));
  app.get('/projects/:projectId/rongjing/jobs/:jobId',async c=>rongjingAction(c,async()=>c.json(await svc.rongjingWorkspace.readJob(c.req.param('projectId'),c.req.param('jobId')))));
  app.post('/projects/:projectId/rongjing/jobs/:jobId/copy',async c=>rongjingAction(c,async()=>{const body=await c.req.json().catch(()=>({}));return c.json(await svc.rongjingWorkspace.copyResults(c.req.param('projectId'),c.req.param('jobId'),String((body as {directory?:unknown}).directory??'')));}));
  app.post('/projects/:projectId/rongjing/jobs/:jobId/cancel',async c=>rongjingAction(c,async()=>c.json(svc.rongjingWorkspace.cancel(c.req.param('projectId'),c.req.param('jobId')))));
  app.get('/projects/:projectId/rongjing/jobs/:jobId/results/:index',async c=>rongjingAction(c,async()=>{
    const ids=[c.req.param('projectId'),c.req.param('jobId'),Number(c.req.param('index'))] as const;
    const direct=await svc.rongjingWorkspace.readDirectBackground(...ids);
    if(direct)return new Response(new Uint8Array(direct.bytes),{headers:{'Content-Type':direct.contentType,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
    return rongjingMedia(await svc.rongjingWorkspace.resultFile(...ids),c.req.header('Range'));
  }));
  app.post('/projects/:projectId/rongjing/operations',async c=>rongjingAction(c,async()=>c.json(await svc.rongjingWorkspace.operation(c.req.param('projectId'),await c.req.json()),201)));
  app.post('/projects/:projectId/rongjing/assets',async c=>rongjingAction(c,async()=>c.json(await svc.rongjingWorkspace.uploadAsset(c.req.param('projectId'),c.req.raw.body,c.req.query('kind')??'',c.req.query('name')??'',c.req.raw.signal),201)));
  app.post('/projects/:projectId/rongjing/music',async c=>rongjingAction(c,async()=>c.json(await svc.rongjingWorkspace.importMusic(c.req.param('projectId'),(await c.req.json()).assetId))));
  app.get('/projects/:projectId/rongjing/ai-history',async c=>rongjingAction(c,async()=>c.json(await svc.rongjingWorkspace.aiHistory(c.req.param('projectId')))));
  app.post('/projects/:projectId/rongjing/jobs/:jobId/results/:index/background',async c=>rongjingAction(c,async()=>c.json(await svc.rongjingWorkspace.useResultAsBackground(c.req.param('projectId'),c.req.param('jobId'),Number(c.req.param('index'))))));
  app.post('/projects/:projectId/rongjing/preview-jobs',async c=>rongjingAction(c,async()=>c.json(await svc.rongjingWorkspace.startPreview(c.req.param('projectId'),await c.req.json()),201)));
  app.get('/projects/:projectId/rongjing/preview-jobs/:previewId',async c=>rongjingAction(c,async()=>c.json(svc.rongjingWorkspace.previewJob(c.req.param('projectId'),c.req.param('previewId')))));
  app.post('/projects/:projectId/rongjing/preview-jobs/:previewId/cancel',async c=>rongjingAction(c,async()=>c.json(await svc.rongjingWorkspace.cancelPreview(c.req.param('projectId'),c.req.param('previewId')))));
  app.post('/projects/:projectId/rongjing/preview-jobs/:previewId/lease',async c=>rongjingAction(c,async()=>c.json(await svc.rongjingWorkspace.leasePreview(c.req.param('projectId'),c.req.param('previewId'),(await c.req.json()).playing))));
  app.post("/projects/:projectId/local-plans/preview", async (c) => c.json(await svc.previewLocalPlan(c.req.param("projectId"), await c.req.json())));
  app.post("/projects/:projectId/local-plans", async (c) => c.json(await svc.saveLocalPlan(c.req.param("projectId"), await c.req.json()), 201));
  app.get("/projects/:projectId/local-plans", async (c) => c.json(await svc.listLocalPlans(c.req.param("projectId"))));
  app.get("/projects/:projectId/local-plans/:planId", async (c) => c.json(await svc.readLocalPlan(c.req.param("projectId"), c.req.param("planId"))));
  app.post("/projects/:projectId/local-drafts/preview", async (c) => c.json(await svc.previewLocalDraft(c.req.param("projectId"), await c.req.json())));
  app.post("/projects/:projectId/local-drafts", async (c) => c.json(await svc.saveLocalDraft(c.req.param("projectId"), await c.req.json()), 201));
  app.get("/projects/:projectId/local-drafts", async (c) => c.json(await svc.listLocalDrafts(c.req.param("projectId"), c.req.query("artifactId") ?? "")));
  app.get("/projects/:projectId/local-drafts/:draftId", async (c) => c.json(await svc.readLocalDraft(c.req.param("projectId"), c.req.param("draftId"))));
  app.get("/projects/:projectId/rongjing/templates", async (c) => c.json(await svc.listRongjingTemplates(c.req.param("projectId"))));
  app.post("/projects/:projectId/rongjing/backgrounds", async (c) => {
    const body = await c.req.json();
    return c.json(await svc.uploadRongjingBackground(c.req.param("projectId"), body.data));
  });
  app.post("/projects/:projectId/rongjing/templates", async (c) => c.json(await svc.createRongjingTemplate(c.req.param("projectId"), await c.req.json(), c.req.raw.signal)));
  app.post("/projects/:projectId/rongjing/compose", async (c) => c.json(await svc.composeRongjingImage(c.req.param("projectId"), await c.req.json(), c.req.raw.signal)));

  // POST /api/projects — 新建项目
  app.post("/projects", async (c) => {
    const body = await c.req.json();
    const input = {
      name: body.name ?? "未命名项目",
      primaryLanguage: body.primaryLanguage ?? "zh",
      description: body.description
    };
    const project = await svc.createProject(input);
    return c.json({ project }, 201);
  });

  app.delete("/projects/:projectId", async (c) => {
    const projectId = c.req.param("projectId");
    const removedProject = await svc.removeProject(projectId);
    return c.json({ ok: true, removedProject });
  });

  // 真删除：项目从索引移除 + 项目文件夹移入废纸篓（可恢复，与上面的「移除」区分）
  app.post("/projects/:projectId/trash", async (c) => {
    const projectId = c.req.param("projectId");
    const deletedProject = await svc.deleteProject(projectId);
    return c.json({ ok: true, deletedProject });
  });

  // ── 分组 CRUD ─────────────────────────────────────────────────────
  app.get("/groups", async (c) => {
    const groups = await svc.listProjectGroups();
    return c.json(groups);
  });

  app.post("/groups", async (c) => {
    const { name } = await c.req.json();
    const group = await svc.createProjectGroup(name);
    return c.json(group, 201);
  });

  app.patch("/groups/:id/rename", async (c) => {
    const id = c.req.param("id");
    const { name } = await c.req.json();
    await svc.renameProjectGroup(id, name);
    return c.json({ ok: true });
  });

  app.delete("/groups/:id", async (c) => {
    const id = c.req.param("id");
    await svc.deleteProjectGroup(id);
    return c.json({ ok: true });
  });

  app.post("/projects/:projectId/move-group", async (c) => {
    const projectId = c.req.param("projectId");
    const { groupId } = await c.req.json();
    await svc.moveProjectToGroup(projectId, groupId);
    return c.json({ ok: true });
  });

  // ── 内容摄入 ─────────────────────────────────────────────────────
  app.post("/projects/:projectId/ingest", async (c) => {
    const projectId = c.req.param("projectId");
    const body = await c.req.json();
    const result = await svc.ingestSource({ ...body, projectId });
    return c.json(result);
  });

  // ── 整理 & 翻译 ──────────────────────────────────────────────────
  app.post("/projects/:projectId/enhance", async (c) => {
    const projectId = c.req.param("projectId");
    const body = await c.req.json();
    const result = await svc.enhanceContent({ ...body, projectId });
    return c.json(result);
  });

  app.post("/projects/:projectId/translate", async (c) => {
    const projectId = c.req.param("projectId");
    const body = await c.req.json();
    const result = await svc.translateProject({ ...body, projectId });
    return c.json(result);
  });

  // ── 视觉生成 ─────────────────────────────────────────────────────
  app.post("/projects/:projectId/visual", async (c) => {
    const projectId = c.req.param("projectId");
    const body = await c.req.json();
    const result = await svc.generateVisual({ ...body, projectId });
    return c.json(result);
  });

  app.post("/projects/:projectId/visual-catalog", async (c) => {
    const projectId = c.req.param("projectId");
    const body = await c.req.json();
    const result = await svc.runCatalogVisualSkill({ ...body, projectId });
    return c.json(result);
  });

  app.post("/projects/:projectId/ai-images", async (c) => {
    const projectId = c.req.param("projectId");
    const body = await c.req.json();
    const result = await svc.generateAiImages({ ...body, projectId });
    return c.json(result);
  });

  // ── 历史记录（内容做图产物） ─────────────────────────────────────
  app.get("/projects/:projectId/artifacts", async (c) => {
    const projectId = c.req.param("projectId");
    const artifacts = await svc.listProjectArtifacts(projectId);
    return c.json({ artifacts });
  });

  app.get("/projects/:projectId/contents", async (c) => {
    const project = await svc.getProject(c.req.param("projectId"));
    return c.json({ items: await listProjectContents(project.path) });
  });

  app.get("/projects/:projectId/contents/:contentId", async (c) => {
    const project = await svc.getProject(c.req.param("projectId"));
    return c.json(await getProjectContent(project.path, c.req.param("contentId")));
  });

  app.post("/projects/:projectId/contents", async (c) => {
    const project = await svc.getProject(c.req.param("projectId"));
    const body = await c.req.json();
    const item = await saveProjectTextContent(project.path, body);
    return c.json({ item }, 201);
  });

  app.post("/projects/:projectId/contents/:contentId/confirm", async (c) => {
    const project = await svc.getProject(c.req.param("projectId"));
    return c.json({ item: await confirmProjectContent(project.path, c.req.param("contentId")) });
  });

  app.post("/projects/:projectId/contents/:contentId/trash", async (c) => {
    const project = await svc.getProject(c.req.param("projectId"));
    return c.json(await trashSavedProjectContent(project.path, c.req.param("contentId")));
  });

  // ── 发布文字产物 ──────────────────────────────────────────────────
  app.get("/projects/:projectId/text-tool-artifacts", async (c) => {
    const projectId = c.req.param("projectId");
    const artifacts = await svc.listProjectTextToolArtifacts(projectId);
    return c.json({ artifacts });
  });

  // 发布正文仅通过项目作用域读取文字产物；不复用通用文件读取入口。
  app.get("/projects/:projectId/text-tool-artifacts/read", async (c) => {
    const projectId = c.req.param("projectId");
    const filePath = c.req.query("path");
    if (!filePath) return c.json({ error: "path required" }, 400);
    const content = await svc.readProjectTextToolArtifact(projectId, filePath);
    return c.text(content);
  });

  app.post("/projects/:projectId/artifacts/trash", async (c) => {
    const projectId = c.req.param("projectId");
    const body = await c.req.json();
    const result = await svc.trashProjectArtifact({ projectId, paths: body.paths ?? [] });
    return c.json(result);
  });

  // ── 导出 ─────────────────────────────────────────────────────────
  app.post("/projects/:projectId/export-html", async (c) => {
    const projectId = c.req.param("projectId");
    const body = await c.req.json();
    const result = await svc.exportHtml({ ...body, projectId });
    return c.json(result);
  });

  app.post("/projects/:projectId/export-pptx", async (c) => {
    const projectId = c.req.param("projectId");
    const body = await c.req.json();
    const result = await svc.exportPptx({ ...body, projectId });
    return c.json(result);
  });

  // ── Skill 系统 ───────────────────────────────────────────────────
  app.post("/projects/:projectId/run-skill", async (c) => {
    const projectId = c.req.param("projectId");
    const body = await c.req.json();
    if(typeof body?.skillId === "string" && !body.skillName) return c.json(await svc.runSkill({skillId:body.skillId,projectId}));
    const result = await svc.runContentTool({ ...body, projectId });
    return c.json(result);
  });

  // ── 发布 ─────────────────────────────────────────────────────────
  app.post("/projects/:projectId/publish", async (c) => {
    const projectId = c.req.param("projectId");
    const body = await c.req.json();
    const result = await svc.publishToPlatform({ ...body, projectId });
    return c.json(result);
  });

  // ── Demo 流程 ────────────────────────────────────────────────────
  app.post("/demo/run", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const result = await svc.runDemoFlow(body);
    return c.json(result);
  });

  app.post("/projects/:projectId/seed-demo", async (c) => {
    const projectId = c.req.param("projectId");
    const result = await svc.seedDemoProject(projectId);
    return c.json(result);
  });

  return app;
}
