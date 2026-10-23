import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { WorkbenchService } from "./workbench-service.js";
import { createProjectsRouter } from "../../../server/src/routes/projects.js";
import type { PlanEntry } from "./zhifa-planning.js";

test("工作台传递显式北京时间，在 UTC 和纽约夏令时边界使用同一时间轴", { skip: !process.env.TUYAN_ZHIFA_PREPARATION_MODULE }, () => {
  const script = `
    import { previewLocalPlan } from './packages/core/src/zhifa-planning.ts';
    const ids = ['00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002'];
    const entries = ids.map((draftId,index)=>({draftId,account:{label:'local',platform:'xiaohongshu',storeGroup:'store'},scheduledAt:index?'2027-03-14T07:00:00+08:00':'2027-03-14T00:30:00+08:00'}));
    const result = await previewLocalPlan({entries}, async id=>({id,artifactId:'topic'}),process.env.TUYAN_ZHIFA_PREPARATION_MODULE);
    console.log(JSON.stringify({ok:result.validation.ok, times:result.entries.map(x=>x.scheduledAt)}));
  `;
  const results = ["UTC", "America/New_York"].map((TZ) => JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: process.cwd(), env: { ...process.env, TZ }, encoding: "utf8" })));
  assert.deepEqual(results[0], results[1]);
  assert.equal(results[0].ok, true);
  assert.deepEqual(results[0].times, ["2027-03-14T00:30:00+08:00", "2027-03-14T07:00:00+08:00"]);
});

test("真实知发规则→只读预览→唯一计划保存→服务重开与路由回读，拒绝伪造输入", { skip: !process.env.TUYAN_ZHIFA_PREPARATION_MODULE }, async () => {
  const run = path.resolve(".tmp/zhifa-local-plan-20261017/ui", `business-${Date.now()}`);
  const options = { appDataDir: path.join(run, "app-data"), projectsRoot: path.join(run, "projects"), zhifaPreparationModulePath: process.env.TUYAN_ZHIFA_PREPARATION_MODULE };
  const svc = new WorkbenchService(options);
  const project = await svc.createProject({ name: "本地计划合验", primaryLanguage: "zh" });
  const other = await svc.createProject({ name: "计划归属负例", primaryLanguage: "zh" });
  const images = path.join(project.path, "text-tools", "images");
  await fs.mkdir(images, { recursive: true });
  await fs.writeFile(path.join(images, "page-1700000000000.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlS8AAAAASUVORK5CYII=", "base64"));
  const artifact = (await svc.listProjectArtifacts(project.id))[0]!;
  const draft = await svc.saveLocalDraft(project.id, { artifactId: artifact.id, title: "已有标题", body: "已有正文" });
  const secondDraft = await svc.saveLocalDraft(project.id, { artifactId: artifact.id, title: "另一份已有文字", body: "正文二" });
  const entry: PlanEntry = { draftId: draft.id, account: { label: "本地目标A", platform: "xiaohongshu", storeGroup: "本地店铺" }, scheduledAt: "2026-11-01T10:00:00+08:00" };
  const input = { entries: [entry], validation: { ok: true }, images: ["/outside.png"] };
  await assert.rejects(svc.saveLocalPlan(other.id, input));
  for (const bad of [
    { ...entry, draftId: "../../outside" },
    { ...entry, account: { ...entry.account, label: " " } },
    { ...entry, account: { ...entry.account, label: "a\nadmin" } },
    { ...entry, account: { ...entry.account, platform: "unknown" } },
    { ...entry, scheduledAt: "2026-11-01T10:00:00Z" },
    { ...entry, scheduledAt: "2026-02-30T10:00:00+08:00" },
  ]) await assert.rejects(svc.saveLocalPlan(project.id, { entries: [bad] } as typeof input));
  const sameMinute = { ...entry, draftId: secondDraft.id };
  await assert.rejects(svc.saveLocalPlan(project.id, { entries: [entry, sameMinute] }), /排期校验未通过/);
  await assert.rejects(fs.access(path.join(project.path, ".zhifa", "plans")), /ENOENT/);
  const preview = await svc.previewLocalPlan(project.id, input);
  assert.equal(preview.validation.ok, true);
  await assert.rejects(fs.access(path.join(project.path, ".zhifa", "plans")), /ENOENT/);
  // 同店铺、同主题、不同目标账号：保留人工审批，不能冒充已批准。
  const approvalEntry = { ...sameMinute, account: { ...entry.account, label: "本地目标B" }, scheduledAt: "2026-11-01T18:00:00+08:00" };
  const plan = await svc.saveLocalPlan(project.id, { entries: [entry, approvalEntry] });
  assert.equal(plan.status, "local");
  assert.ok(plan.validation.approvals.length > 0);
  assert.equal((plan as unknown as Record<string, unknown>).images, undefined);
  const reopened = new WorkbenchService(options);
  assert.deepEqual(await reopened.readLocalPlan(project.id, plan.id), plan);
  assert.equal((await reopened.listLocalPlans(project.id)).length, 1);
  const app = createProjectsRouter(reopened);
  const response = await app.request(`/projects/${project.id}/local-plans/${plan.id}`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), plan);
  const planPath = path.join(project.path, ".zhifa", "plans", `${plan.id}.json`);
  assert.deepEqual(await fs.readdir(path.dirname(planPath)), [`${plan.id}.json`]);
  await assert.rejects(reopened.readLocalPlan(project.id, "../../outside"), /编号无效/);
  await assert.rejects(reopened.readLocalPlan(other.id, plan.id));
  const draftFile = path.join(project.path, ".zhifa", "drafts", `${draft.id}.json`);
  await fs.writeFile(draftFile, JSON.stringify({ ...draft, images: [{ ...draft.images[0], path: path.join(run, "outside.png") }] }));
  await fs.writeFile(path.join(run, "outside.png"), "outside");
  await assert.rejects(reopened.saveLocalPlan(project.id, input), /范围|作品/);
  await fs.writeFile(draftFile, JSON.stringify(draft));
  await fs.writeFile(path.join(run, "receipt.json"), JSON.stringify({ projectId: project.id, planId: plan.id, planPath, status: plan.status, approvals: plan.validation.approvals.length, assertions: "非法草稿/时间/账号/跨项目输入拒绝，现有规则真实拒绝同分钟，校验错误不保存，只读预览无计划目录，审批保留，唯一计划保存/重开/路由回读，篡改图片拒绝", boundaries: "未核对远端已有排期，未上传，未创建远端记录" }, null, 2));
  console.log(`本地计划实物：${planPath}`);
});


test("本地草稿不将draft编号冒充模板，显式披露模板与历史未覆盖", async () => {
  const { previewLocalPlan } = await import("./zhifa-planning.js");
  const draftId = "00000000-0000-4000-8000-000000000001";
  const draft = { schemaVersion: 1 as const, id: draftId, projectId: "p1", artifactId: "作品甲", createdAt: "2026-10-23T00:00:00Z", title: "标题", body: "正文", images: [], coverIndex: 0 };
  const result = await previewLocalPlan({ entries: [{ draftId, account: { label: "账号甲", platform: "xiaohongshu", storeGroup: "店铺甲" }, scheduledAt: "2026-11-01T09:00:00+08:00" }] }, async () => draft);
  assert.equal(result.validation.ok, true);
  assert.ok(result.validation.stats.warnings.some(warning => warning.includes("没有可信模板身份") && warning.includes("不覆盖")));
});
