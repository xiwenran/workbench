/// <reference path="./zhifa-preparation-runtime.d.ts" />
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { confinedFile } from "./rongjing-worker.js";
import type { LocalDraft } from "./zhifa-preparation.js";

export interface PlanEntry { draftId: string; account: { label: string; platform: "xiaohongshu" | "douyin"; storeGroup: string }; scheduledAt: string }
export interface PlanInput { entries: PlanEntry[] }
export interface ScheduleValidation { ok: true; approvals: { message?: string; [key: string]: unknown }[]; stats: { warnings: string[]; [key: string]: unknown }; [key: string]: unknown }
export interface PlanPreview { entries: PlanEntry[]; sourceDrafts: string[]; validation: ScheduleValidation }
export interface LocalPlan extends PlanPreview { schemaVersion: 1; id: string; projectId: string; status: "local"; createdAt: string }
interface PlanningRuntime { validateImportSchedule(input: unknown, constraints: unknown): ScheduleValidation; constraints: unknown }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function loadPlanning(preparationModulePath?: string): Promise<PlanningRuntime> {
  if (preparationModulePath) {
    const require = createRequire(import.meta.url);
    const source = path.dirname(path.resolve(preparationModulePath));
    const runtime = require(path.join(source, "scheduler-allocator.js"));
    const constraints = JSON.parse(await fs.readFile(path.join(source, "schedule-constraints.json"), "utf8"));
    return { validateImportSchedule: runtime.validateImportSchedule, constraints };
  }
  try { return await import("tuyan:zhifa-planning"); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const message = error instanceof Error ? error.message : "";
    const unresolved = code === "ERR_UNSUPPORTED_ESM_URL_SCHEME" && message.includes("tuyan:") || code === "ERR_MODULE_NOT_FOUND" && message.includes("tuyan:zhifa-planning");
    if (!import.meta.url.endsWith("/zhifa-planning.ts") || !unresolved) throw error;
    try { return await import(new URL("../../../vendor/zhifa/integration-runtime.mjs", import.meta.url).href) as PlanningRuntime; }
    catch (cause) { throw new Error("当前版本的本地排期校验资源缺失或损坏", { cause }); }
  }
}

function label(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 100 || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`${field}不正确`);
  return value.normalize("NFKC").trim().replace(/\s+/g, " ");
}
function scheduledAt(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::00)?\+08:00$/.test(value)) throw new Error("排期时间须为北京时间，精确到分钟（+08:00）");
  const minute = value.slice(0, 16);
  const date = new Date(`${minute}:00+08:00`);
  if (!Number.isFinite(date.getTime()) || new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 16) !== minute) throw new Error("排期日期或时间不正确");
  return `${minute}:00+08:00`;
}

export async function previewLocalPlan(input: PlanInput, readDraft: (id: string) => Promise<LocalDraft>, preparationModulePath?: string): Promise<PlanPreview> {
  if (!input || !Array.isArray(input.entries) || !input.entries.length || input.entries.length > 500) throw new Error("计划须包含 1 至 500 条排期");
  const entries: PlanEntry[] = input.entries.map((entry) => {
    if (!entry || typeof entry.draftId !== "string" || !UUID.test(entry.draftId)) throw new Error("草稿编号无效");
    if (!["xiaohongshu", "douyin"].includes(entry.account?.platform)) throw new Error("请选择小红书或抖音");
    return { draftId: entry.draftId, account: { label: label(entry.account.label, "账号名称"), platform: entry.account.platform, storeGroup: label(entry.account.storeGroup, "店铺分组") }, scheduledAt: scheduledAt(entry.scheduledAt) };
  });
  const sourceDrafts = [...new Set(entries.map((entry) => entry.draftId))];
  const drafts = new Map(await Promise.all(sourceDrafts.map(async (id) => [id, await readDraft(id)] as const)));
  const accountGroups: Record<string, string> = Object.create(null);
  for (const entry of entries) {
    const key = entry.account.label.toLowerCase();
    if (accountGroups[key] && accountGroups[key] !== entry.account.storeGroup) throw new Error("同一账号名称的店铺分组须一致");
    accountGroups[key] = entry.account.storeGroup;
  }
  // 主题和素材身份由服务端草稿生成，导入中的图片、文字与校验结果均不参与。
  const noteKey = (draft: LocalDraft) => `${draft.artifactId}/${draft.id}`;
  const runtime = await loadPlanning(preparationModulePath);
  const validation = runtime.validateImportSchedule({
    schedule: entries.map((entry) => ({ platform: entry.account.platform, account: entry.account.label, noteKey: noteKey(drafts.get(entry.draftId)!), publishTime: entry.scheduledAt })),
    currentItems: [...drafts.values()].map((draft) => ({ noteKey: noteKey(draft), topicKey: draft.artifactId })),
    accountGroups, existingReservations: [], coverageStrategy: "minimum",
  }, runtime.constraints);
  if (validation?.ok !== true || !Array.isArray(validation.approvals) || !Array.isArray(validation.stats?.warnings)) throw new Error("本地排期校验结果不完整");
  validation.stats.warnings.push("本地草稿没有可信模板身份，且未核对历史排期；本次校验不覆盖同选题同模板的 7 天间隔。请在正式导入时完成模板与历史校验。");
  return { entries, sourceDrafts, validation };
}

async function directory(root: string, create: boolean) {
  const base = await fs.realpath(root);
  const target = path.join(base, ".zhifa", "plans");
  for (const part of [path.dirname(target), target]) {
    if (create) { try { await fs.mkdir(part); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; } }
    if (await fs.realpath(part) !== part) throw new Error("计划目录包含符号链接");
  }
  return target;
}
export async function saveLocalPlan(root: string, projectId: string, preview: PlanPreview): Promise<LocalPlan> {
  const plan: LocalPlan = { ...preview, schemaVersion: 1, id: randomUUID(), projectId, status: "local", createdAt: new Date().toISOString() };
  const dir = await directory(root, true);
  await fs.writeFile(path.join(dir, `${plan.id}.json`), JSON.stringify(plan, null, 2), { flag: "wx" });
  return plan;
}
export async function readLocalPlan(root: string, projectId: string, id: string): Promise<LocalPlan> {
  if (!UUID.test(id)) throw new Error("计划编号无效");
  const dir = await directory(root, false);
  const file = await confinedFile(dir, path.join(dir, `${id}.json`));
  const plan = JSON.parse(await fs.readFile(file, "utf8")) as LocalPlan;
  if (plan.id !== id || plan.projectId !== projectId || plan.status !== "local" || plan.schemaVersion !== 1 || !Array.isArray(plan.entries)) throw new Error("计划归属或内容不正确");
  return plan;
}
export async function listLocalPlans(root: string, projectId: string) {
  let dir: string;
  try { dir = await directory(root, false); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const plans = await Promise.all((await fs.readdir(dir)).filter((name) => name.endsWith(".json")).map((name) => readLocalPlan(root, projectId, name.slice(0, -5))));
  return plans.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
