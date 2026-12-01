import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { ZhifaConfig } from "./integration-settings-types.js";
import type { ZhifaSource, ZhifaWorkspaceState } from "./zhifa-integration-types.js";
import { validateIntegrationSettings } from "./integration-settings.js";
import { previewLocalPlan, type PlanInput } from "./zhifa-planning.js";
import type { LocalDraft } from "./zhifa-preparation.js";

type Files = Record<string, string>;
export interface ZhifaBackup { format: "tuyan.zhifa.backup"; version: 1; projectId: string; settings: ZhifaConfig; projectFiles: Files; publishFacts: Files }
export interface ZhifaBackupPreview { previewId: string; expiresAt: number; files: number; media: number; facts: number; warnings: string[]; blockers?: string[] }
export interface ZhifaBackupSettings { read(): Promise<ZhifaConfig>; apply(expected: string, value: ZhifaConfig): Promise<void> }
interface Project { root: string; factsRoot: string; sources: ZhifaSource[]; validate(state: ZhifaWorkspaceState, sources: ZhifaSource[]): void }
interface Options { project(id: string): Promise<Project>; settings: ZhifaBackupSettings; idle(): void; busy(value: boolean): void; invalidate(): void }
const limit = 128 * 1024 * 1024;
export const backupHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const media = /\.(png|jpe?g|webp|gif|mp4|mov|avi|mkv|pdf|pptx|docx)$/i;
const runtime = /^\.zhifa\/(workspace\.json|(?:drafts|plans)\/[a-f0-9-]{36}\.json|runtime\/(sources|account-mappings|import-recovery|writing-cache|job-[\w-]+|import-[a-f0-9]+)\.json)$/;
const draftImage = /\.(png|jpe?g|webp|gif|svg)$/i;
const approvedCardFact = /^approved-card-[a-f0-9]{64}\.json$/;
const fact = /^(ledger|history)\.json$|^publish-attempts\/(mutation\.lock|[a-f0-9]{64}\/state\.json)$/;
function safe(name: string) { if (!name || name.includes("\\") || name.includes("\0") || path.posix.normalize(name) !== name || name.startsWith("/") || name.split("/").some(part => [".", "..", "__proto__", "constructor", "prototype"].includes(part))) throw new Error("备份文件路径无效"); }
function visible(name: string) { safe(name); if (name.split("/").some(part => part.startsWith(".") || part === "node_modules")) throw new Error("素材路径包含隐藏目录或依赖目录"); }
async function checked(root: string, name: string) {
  safe(name); let target = root;
  if (await fs.realpath(root) !== root) throw new Error("备份根目录包含异常链接");
  for (const part of name.split("/")) { target = path.join(target, part); try { if ((await fs.lstat(target)).isSymbolicLink()) throw new Error("备份文件包含异常链接"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
  return target;
}
async function read(root: string, name: string): Promise<string | null> { const target = await checked(root, name); try { if (!(await fs.stat(target)).isFile()) throw new Error("备份目标不是文件"); return (await fs.readFile(target)).toString("base64"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; } }
async function walk(root: string, name: string, accept: (name: string) => boolean, result: Files) {
  const target = await checked(root, name);
  let entries; try { entries = await fs.readdir(target, { withFileTypes: true }); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = `${name}/${entry.name}`;
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    if (entry.isSymbolicLink()) throw new Error("备份目录包含异常链接，请先处理后重试");
    if (entry.isDirectory()) { if ([".git", ".zhifa", "node_modules"].includes(entry.name)) continue; await walk(root, relative, accept, result); }
    else if (entry.isFile() && accept(relative)) {
      const file = await checked(root, relative); const size = (await fs.stat(file)).size;
      if (size > limit || Object.values(result).reduce((sum, value) => sum + value.length, 0) + Math.ceil(size * 4 / 3) > limit) throw new Error("知发备份超过 128 MB，请拆分素材项目后重试；本次没有生成不完整备份");
      result[relative] = (await fs.readFile(file)).toString("base64");
    }
  }
}
function decode(value: string) { if (typeof value !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new Error("备份文件编码无效"); return Buffer.from(value, "base64"); }
function jsonFile(value: string) { return JSON.parse(decode(value).toString("utf8")); }
function validateFact(name: string, value: string) {
  if (name === "publish-attempts/mutation.lock") { if (decode(value).length > 65536) throw new Error("冻结记录过大"); return; }
  const data = jsonFile(value);
  if (!object(data)) throw new Error("发布事实格式无效");
  if (approvedCardFact.test(name)) {
    if (Object.keys(data).length !== 3 || typeof data.skuId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(data.skuId) ||
        typeof data.accountId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(data.accountId) ||
        typeof data.name !== 'string' || !data.name.trim() || data.name.length > 500) throw new Error("商品卡确认记录无效");
    return;
  }
  if (!name.startsWith("publish-attempts/")) return;
  if (data.schema !== 1 || !object(data.scope) || !object(data.permits) || !object(data.attempts)) throw new Error("发布尝试格式无效");
  const scope = Object.fromEntries(["baseToken", "tableId", "recordId", "platform"].map(key => [key, typeof (data.scope as Record<string, unknown>)[key] === "string" ? String((data.scope as Record<string, unknown>)[key]).trim() : ""]));
  if (Object.values(scope).some(value => !value) || backupHash(scope) !== name.split("/")[1]) throw new Error("发布尝试归属无效");
  const permits = data.permits, attempts = data.attempts;
  if (data.currentPermitId !== null && (typeof data.currentPermitId !== "string" || !Object.hasOwn(permits, data.currentPermitId))) throw new Error("发布许可无效");
  for (const [id, permit] of Object.entries(permits)) if (!object(permit) || permit.permitId !== id || !["initial", "baseline", "manual"].includes(String(permit.source)) || permit.attemptId && (typeof permit.attemptId !== "string" || !Object.hasOwn(attempts, permit.attemptId))) throw new Error("发布许可记录无效");
  for (const [id, attempt] of Object.entries(attempts)) if (!object(attempt) || attempt.attemptId !== id || typeof attempt.permitId !== "string" || !Object.hasOwn(permits, attempt.permitId) || !["claimed", "submitting", "accepted", "unknown", "published", "failed_confirmed"].includes(String(attempt.state))) throw new Error("发布尝试记录无效");
  if (data.baseline) { const baseline = data.baseline; if (!object(baseline) || !Number.isSafeInteger(baseline.version) || Number(baseline.version) <= 0 || typeof baseline.attemptId !== "string" || !object(attempts[baseline.attemptId]) || (attempts[baseline.attemptId] as Record<string, unknown>).state !== "published" || (attempts[baseline.attemptId] as Record<string, unknown>).permitId !== baseline.permitId || baseline.consumedByPermit && (typeof baseline.consumedByPermit !== "string" || !Object.hasOwn(permits, baseline.consumedByPermit))) throw new Error("发布事实基线无效"); }
}
function mergeFacts(current: unknown, incoming: unknown): unknown {
  if (backupHash(current) === backupHash(incoming)) return current;
  if (Array.isArray(current) && Array.isArray(incoming)) return [...new Map([...current, ...incoming].map(item => [backupHash(item), item])).values()];
  if (!object(current) || !object(incoming)) throw new Error("备份与本机发布事实冲突，请保留两份数据后人工核验");
  const result = { ...current };
  for (const [key, value] of Object.entries(incoming)) { if (["__proto__", "constructor", "prototype"].includes(key)) throw new Error("备份字段无效"); result[key] = Object.hasOwn(current, key) ? mergeFacts(current[key], value) : value; }
  return result;
}
async function write(root: string, name: string, value: string) {
  const target = await checked(root, name); await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await checked(root, name); const temp = `${target}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, decode(value), { flag: "wx", mode: 0o600 }); await fs.rename(temp, target);
}
export class ZhifaBackupService {
  #working = false;
  #plans = new Map<string, { projectId: string; backup: ZhifaBackup; before: string; targets: Record<string, string>; view: ZhifaBackupPreview }>();
  constructor(private options: Options) {}
  async #exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.#working) throw new Error("正在备份或恢复，请稍后重试");
    this.#working = true; try { return await work(); } finally { this.#working = false; }
  }
  export(projectId: string) { return this.#exclusive(() => this.#export(projectId)); }
  preview(projectId: string, input: unknown) { return this.#exclusive(() => this.#preview(projectId, input)); }
  restore(projectId: string, previewId: string, confirm: boolean, otherInstancesClosed: boolean) { return this.#exclusive(() => this.#restore(projectId, previewId, confirm, otherInstancesClosed)); }
  async #snapshot(projectId: string, project: Project): Promise<ZhifaBackup> {
    this.options.idle();
    const projectFiles: Files = {}, publishFacts: Files = {};
    await walk(project.root, ".zhifa", name => runtime.test(name), projectFiles);
    // 引用外部目录的素材登记不随备份迁移，只写入项目内登记。
    projectFiles[".zhifa/runtime/sources.json"] = Buffer.from(JSON.stringify(project.sources)).toString("base64");
    projectFiles[".zhifa/workspace.json"] ??= Buffer.from('{"revision":0,"state":null}').toString("base64");
    for (const [name, value] of Object.entries(projectFiles)) if (name.startsWith(".zhifa/drafts/")) {
      const draft = jsonFile(value);
      if (!object(draft) || draft.projectId !== projectId || !Array.isArray(draft.images)) throw new Error("本地整理草稿归属或格式无效");
      for (const image of draft.images) {
        if (!object(image) || typeof image.path !== "string") throw new Error("草稿图片路径无效");
        const relative = path.relative(project.root, image.path).split(path.sep).join("/"); visible(relative);
        if (!draftImage.test(relative)) throw new Error("草稿包含不支持的图片文件");
        const content = await read(project.root, relative); if (content === null) throw new Error("整理草稿的原图片缺失，请先恢复后备份");
        projectFiles[relative] = content; image.path = relative;
      }
      projectFiles[name] = Buffer.from(JSON.stringify(draft)).toString("base64");
    }
    for (const source of project.sources) { visible(source.relativePath); const directory = await checked(project.root, source.relativePath); if (!(await fs.stat(directory)).isDirectory()) throw new Error("已登记素材目录缺失，请先恢复素材目录后备份"); await walk(project.root, source.relativePath, name => media.test(name), projectFiles); }
    for (const name of ["ledger.json", "history.json"]) { const value = await read(project.factsRoot, name); if (value !== null) publishFacts[name] = value; }
    for (const name of (await fs.readdir(project.factsRoot)).filter(name => approvedCardFact.test(name))) {
      const value = await read(project.factsRoot, name); if (value !== null) publishFacts[name] = value;
    }
    const frozen = await read(project.factsRoot, "publish-attempts/mutation.lock");
    if (frozen !== null) publishFacts["publish-attempts/mutation.lock"] = frozen;
    await walk(project.factsRoot, "publish-attempts", name => fact.test(name), publishFacts);
    for (const [name, value] of Object.entries(publishFacts)) validateFact(name, value);
    return { format: "tuyan.zhifa.backup", version: 1, projectId, settings: await this.options.settings.read(), projectFiles, publishFacts };
  }
  async #export(projectId: string) {
    const project = await this.options.project(projectId); this.options.idle(); this.options.busy(true);
    try { const backup = await this.#snapshot(projectId, project); if (Buffer.byteLength(JSON.stringify(backup)) > limit) throw new Error("备份超过 128 MB，请拆分素材项目后重试"); return backup; } finally { this.options.busy(false); }
  }
  async #preview(projectId: string, input: unknown): Promise<ZhifaBackupPreview> {
    const project = await this.options.project(projectId); this.options.idle(); this.options.busy(true);
    try {
      if (!object(input) || input.format !== "tuyan.zhifa.backup" || input.version !== 1 || !object(input.projectFiles) || !object(input.publishFacts) || !object(input.settings) || Object.keys(input).some(key => !["format", "version", "projectId", "settings", "projectFiles", "publishFacts"].includes(key)) || Buffer.byteLength(JSON.stringify(input)) > limit) throw new Error("请选择有效的工作台知发迁移备份（最多 128 MB）");
      const backup = structuredClone(input) as unknown as ZhifaBackup;
      backup.settings = validateIntegrationSettings({ zhifa: backup.settings }).zhifa;
      const sourcesValue = backup.projectFiles[".zhifa/runtime/sources.json"];
      if (!sourcesValue || !backup.projectFiles[".zhifa/workspace.json"]) throw new Error("迁移备份缺少素材登记或工作草稿字段");
      const sources = sourcesValue ? jsonFile(sourcesValue) as ZhifaSource[] : [];
      if (!Array.isArray(sources) || sources.length > 50 || sources.some(source => !object(source) || typeof source.sourceId !== "string" || typeof source.label !== "string" || typeof source.relativePath !== "string" || Object.keys(source).some(key => !["sourceId", "label", "relativePath"].includes(key)))) throw new Error("备份素材登记格式无效");
      for (const source of sources) visible(source.relativePath);
      const before = await this.#snapshot(projectId, project);
      if (before.publishFacts["publish-attempts/mutation.lock"] !== undefined) throw new Error("本机发布事实已冻结：可导出备份，恢复前须先核验冻结记录");
      const draftImages = new Set<string>();
      for (const [name, value] of Object.entries(backup.projectFiles).sort(([a], [b]) => a.localeCompare(b))) if (name.startsWith(".zhifa/drafts/") || name.startsWith(".zhifa/plans/")) {
        const data = jsonFile(value);
        if (!object(data) || data.schemaVersion !== 1 || data.id !== path.posix.basename(name, ".json") || data.projectId !== backup.projectId) throw new Error("本地草稿或排期计划归属无效");
        if (name.startsWith(".zhifa/drafts/")) {
          if (!Array.isArray(data.images) || !data.images.length || !Number.isInteger(data.coverIndex) || !data.images[Number(data.coverIndex)] || typeof data.title !== "string" || typeof data.body !== "string") throw new Error("整理草稿格式无效");
          for (const image of data.images) {
            if (!object(image) || typeof image.path !== "string") throw new Error("草稿图片无效"); visible(image.path);
            if (!draftImage.test(image.path) || !Object.hasOwn(backup.projectFiles, image.path)) throw new Error("备份缺少整理草稿的图片");
            draftImages.add(image.path); image.path = path.join(project.root, image.path);
          }
        } else {
          if (data.status !== "local" || !Array.isArray(data.entries) || !Array.isArray(data.sourceDrafts) || data.sourceDrafts.some(id => typeof id !== "string" || !Object.hasOwn(backup.projectFiles, `.zhifa/drafts/${id}.json`))) throw new Error("本地排期计划格式或关联草稿无效");
          const validated = await previewLocalPlan({ entries: data.entries } as PlanInput, async id => {
            const draft = backup.projectFiles[`.zhifa/drafts/${id}.json`]; if (!draft) throw new Error("排期计划关联草稿缺失"); return jsonFile(draft) as LocalDraft;
          });
          if (JSON.stringify([...data.sourceDrafts].sort()) !== JSON.stringify([...validated.sourceDrafts].sort())) throw new Error("排期条目与关联草稿不一致");
          data.entries = validated.entries; data.validation = validated.validation;
        }
        data.projectId = projectId; backup.projectFiles[name] = Buffer.from(JSON.stringify(data)).toString("base64");
      }
      for (const [name, value] of Object.entries(backup.projectFiles)) {
        safe(name); if (!runtime.test(name)) visible(name); if (!runtime.test(name) && !draftImages.has(name) && !(media.test(name) && sources.some(source => name.startsWith(source.relativePath + "/")))) throw new Error("备份包含不支持的项目文件");
        decode(value); if (runtime.test(name)) { const parsed = jsonFile(value); if (!object(parsed) && !Array.isArray(parsed)) throw new Error("知发工作数据格式无效"); }
        const existing = await read(project.root, name);
        if (existing !== null && existing !== value && !runtime.test(name)) throw new Error(`素材文件已存在且内容不同：${name}`);
      }
      const workspace = backup.projectFiles[".zhifa/workspace.json"];
      if (workspace) { const parsed = jsonFile(workspace); if (!object(parsed) || !Number.isSafeInteger(parsed.revision)) throw new Error("工作草稿版本无效"); if (parsed.state !== null) project.validate(parsed.state as ZhifaWorkspaceState, sources); }
      for (const [name, value] of Object.entries(backup.publishFacts)) {
        safe(name); if (!fact.test(name) && !approvedCardFact.test(name)) throw new Error("发布事实路径无效"); validateFact(name, value);
        if (before.publishFacts[name]) backup.publishFacts[name] = Buffer.from(JSON.stringify(mergeFacts(jsonFile(before.publishFacts[name]), jsonFile(value)))).toString("base64");
        validateFact(name, backup.publishFacts[name]);
      }
      for (const [id, plan] of this.#plans) if (plan.view.expiresAt <= Date.now()) this.#plans.delete(id);
      if (this.#plans.size >= 4) throw new Error("恢复预览过多，请稍后重试");
      const removed = Object.keys(before.projectFiles).filter(name => runtime.test(name) && !Object.hasOwn(backup.projectFiles, name));
      const view = { previewId: randomUUID(), expiresAt: Date.now() + 300000, files: Object.keys(backup.projectFiles).length, media: Object.keys(backup.projectFiles).filter(name => !runtime.test(name)).length, facts: Object.keys(backup.publishFacts).length, warnings: ["替换当前项目的知发工作数据及连接偏好；同名不同内容的素材或冲突发布事实将阻止恢复。", `移除备份中不存在的旧运行记录 ${removed.length} 份，原记录保留在恢复副本；素材原件不移除。`, "保留本机已有发布事实；恢复前保存副本。密钥需重新填写，账号发布授权需重新确认。", "备份含当前项目已登记素材目录中的图片、视频、PPT、PDF 和 Word；其他项目与会话记录不在此备份中。"] };
      const targets: Record<string, string> = {};
      if (Object.hasOwn(backup.publishFacts, "publish-attempts/mutation.lock")) view.warnings.push("备份中含冻结的发布记录，恢复后继续冻结，核验前不能发布。");
      for (const name of [...Object.keys(backup.projectFiles), ".zhifa/runtime/authorization.json"]) targets[`p:${name}`] = backupHash(await read(project.root, name));
      for (const name of Object.keys(backup.publishFacts)) targets[`f:${name}`] = backupHash(await read(project.factsRoot, name));
      this.#plans.set(view.previewId, { projectId, backup, before: backupHash(before), targets, view });
      setTimeout(() => this.#plans.delete(view.previewId), 300000).unref(); return view;
    } finally { this.options.busy(false); }
  }
  async #restore(projectId: string, previewId: string, confirm: boolean, otherInstancesClosed: boolean) {
    if (confirm !== true || otherInstancesClosed !== true) throw new Error("请确认预览并退出其他工作台版本后恢复");
    const plan = this.#plans.get(previewId); if (!plan || plan.projectId !== projectId || plan.view.expiresAt <= Date.now()) throw new Error("恢复预览已失效，请重新预览");
    const project = await this.options.project(projectId); this.options.idle(); this.options.busy(true);
    try {
      const current = await this.#snapshot(projectId, project);
      if (backupHash(current) !== plan.before) throw new Error("数据或设置已变化，请重新预览");
      for (const [target, expected] of Object.entries(plan.targets)) if (backupHash(await read(target.startsWith("p:") ? project.root : project.factsRoot, target.slice(2))) !== expected) throw new Error("恢复目标或账号授权已变化，请重新预览");
      this.#plans.delete(previewId);
      const recoveryName = `.zhifa/restore-backups/${randomUUID()}.json`, recoveryPath = await checked(project.root, recoveryName);
      await write(project.root, recoveryName, Buffer.from(JSON.stringify(current)).toString("base64"));
      const authorization = await read(project.root, ".zhifa/runtime/authorization.json");
      if (authorization !== null) await write(project.root, recoveryName.replace(/\.json$/, ".local-authorization.json"), authorization);
      const removed = Object.keys(current.projectFiles).filter(name => runtime.test(name) && !Object.hasOwn(plan.backup.projectFiles, name));
      const targets: [string, string, string | null][] = [...Object.entries(plan.backup.projectFiles).map(([name, value]): [string, string, string] => [project.root, name, value]), ...Object.entries(plan.backup.publishFacts).map(([name, value]): [string, string, string] => [project.factsRoot, name, value]), ...removed.map((name): [string, string, null] => [project.root, name, null]), [project.root, ".zhifa/runtime/authorization.json", Buffer.from('{"xiaohongshu":[],"douyin":[]}').toString("base64")]];
      const originals = await Promise.all(targets.map(async ([root, name]) => ({ root, name, value: await read(root, name) })));
      const createdDirectories = new Set<string>();
      for (const [root, name] of targets) {
        let directory = path.dirname(path.join(root, name));
        while (directory !== root) { try { await fs.lstat(directory); break; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; createdDirectories.add(directory); directory = path.dirname(directory); } }
      }
      try {
        for (const [root, name, value] of targets) { if (value !== null) await write(root, name, value); else await fs.unlink(await checked(root, name)); }
        await this.options.settings.apply(backupHash(current.settings), { ...plan.backup.settings, schedule: { ...plan.backup.settings.schedule, isMasterPublisher: false } });
      } catch (error) {
        try {
          for (const original of originals.reverse()) { if (original.value !== null) await write(original.root, original.name, original.value); else { const file = await checked(original.root, original.name); try { await fs.unlink(file); } catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause; } } }
          for (const directory of [...createdDirectories].sort((a, b) => b.length - a.length)) { try { await fs.rmdir(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
        }
        catch { this.options.invalidate(); throw new Error(`恢复与自动回滚未完成，请保留恢复副本并停止发布：${recoveryPath}`); }
        throw new Error(`恢复未完成，工作文件已回滚；恢复副本：${recoveryPath}。${error instanceof Error ? error.message : "请检查设置"}`);
      }
      this.options.invalidate(); return { restored: true, recoveryPath, requiresAuthorization: true };
    } finally { this.options.busy(false); }
  }
}
