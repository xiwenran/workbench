/// <reference path="./zhifa-preparation-runtime.d.ts" />
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { confinedFile } from "./rongjing-worker.js";

export interface DraftImage { artifactId: string; imageIndex: number; path: string; name: string }
export interface LocalDraft { schemaVersion: 1; id: string; projectId: string; artifactId: string; createdAt: string; title: string; body: string; images: DraftImage[]; coverIndex: number }
export interface DraftInput { artifactId: string; imageIndexes?: number[]; title?: string; body?: string; coverIndex?: number }
export interface PreparationModule { orderAttachmentsForDownload<T extends { name: string }>(images: T[]): T[] }
export async function loadPreparation(modulePath?: string): Promise<PreparationModule> {
  if (modulePath) return createRequire(import.meta.url)(path.resolve(modulePath)) as PreparationModule;
  try { return await import("tuyan:zhifa-preparation"); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const message = error instanceof Error ? error.message : "";
    const unresolved = code === "ERR_UNSUPPORTED_ESM_URL_SCHEME" && message.includes("tuyan:") || code === "ERR_MODULE_NOT_FOUND" && message.includes("tuyan:zhifa-preparation");
    if (!import.meta.url.endsWith("/zhifa-preparation.ts") || !unresolved) throw error;
    try { return await import(new URL("../../../vendor/zhifa/integration-runtime.mjs", import.meta.url).href) as PreparationModule; }
    catch (cause) { throw new Error("当前版本的本地草稿整理资源缺失或损坏", { cause }); }
  }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
async function directory(root: string, create: boolean) {
  const base = await fs.realpath(root);
  const target = path.join(base, ".zhifa", "drafts");
  // 逐层检查，符号链接不能把写入引到项目外。
  for (const part of [path.dirname(target), target]) {
    if (create) { try { await fs.mkdir(part); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; } }
    if (await fs.realpath(part) !== part) throw new Error("草稿目录包含符号链接");
  }
  return target;
}
export async function saveLocalDraft(root: string, projectId: string, input: DraftInput, images: DraftImage[]) {
  if (!images.length) throw new Error("请选择当前项目的图片作品");
  if ((input.title !== undefined && typeof input.title !== "string") || (input.body !== undefined && typeof input.body !== "string")) throw new Error("草稿文字格式不正确");
  const coverIndex = input.coverIndex ?? 0;
  if (!Number.isInteger(coverIndex) || coverIndex < 0 || coverIndex >= images.length) throw new Error("请选择有效封面");
  const draft: LocalDraft = { schemaVersion: 1, id: randomUUID(), projectId, artifactId: input.artifactId, createdAt: new Date().toISOString(), title: input.title ?? "", body: input.body ?? "", images, coverIndex };
  const dir = await directory(root, true);
  await fs.writeFile(path.join(dir, `${draft.id}.json`), JSON.stringify(draft, null, 2), { flag: "wx" });
  return draft;
}
export async function readLocalDraft(root: string, projectId: string, id: string): Promise<LocalDraft> {
  if (!UUID.test(id)) throw new Error("草稿编号无效");
  const dir = await directory(root, false);
  const file = await confinedFile(dir, path.join(dir, `${id}.json`));
  const draft = JSON.parse(await fs.readFile(file, "utf8")) as LocalDraft;
  if (draft.schemaVersion !== 1 || draft.id !== id || draft.projectId !== projectId || !Array.isArray(draft.images) || !draft.images.length || typeof draft.title !== "string" || typeof draft.body !== "string" || !Number.isInteger(draft.coverIndex) || !draft.images[draft.coverIndex]) throw new Error("草稿归属或内容不正确");
  for (const image of draft.images) await confinedFile(root, image.path);
  return draft;
}
export async function listLocalDrafts(root: string, projectId: string, artifactId: string) {
  let dir: string;
  try { dir = await directory(root, false); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const drafts: LocalDraft[] = [];
  for (const name of await fs.readdir(dir)) if (name.endsWith(".json")) { const draft = await readLocalDraft(root, projectId, name.slice(0, -5)); if (!artifactId || draft.artifactId === artifactId) drafts.push(draft); }
  return drafts.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
