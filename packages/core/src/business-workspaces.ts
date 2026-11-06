import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ProjectRecord } from "./types.js";

export const BUSINESS_WORKSPACE_NAMES = {
  research: "选题采集", feedback: "运营反馈", video: "视频制作", rongjing: "融景",
  products: "商品管理", mobile: "手机操作", publishing: "发布管理", knowledge: "知识库", creation: "内容创作"
} as const;
export type BusinessWorkspaceKey = keyof typeof BUSINESS_WORKSPACE_NAMES;
export type BusinessWorkspaces = Record<BusinessWorkspaceKey, ProjectRecord>;
const keys = Object.keys(BUSINESS_WORKSPACE_NAMES) as BusinessWorkspaceKey[];
const projectDirs = ["sources", "content", "translations", "visual", "exports", "logs", "tmp"];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
interface Binding { project: ProjectRecord; origin: "created" | "feedback-existing"; realPath: string; device: number; inode: number }
interface Saved { version: 1; projectsRoot: string; bindings: Record<BusinessWorkspaceKey, Binding> }
interface Options { appDataDir: string; projectsRoot: string; listProjects(): Promise<ProjectRecord[]> }

function missing(error: unknown) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
function validProject(value: unknown): value is ProjectRecord {
  if (!value || typeof value !== "object") return false;
  const p = value as ProjectRecord;
  return typeof p.id === "string" && uuid.test(p.id) && typeof p.path === "string" && path.isAbsolute(p.path)
    && [p.name, p.primaryLanguage].every(v => typeof v === "string" && v.length > 0)
    && ["draft", "active", "missing"].includes(p.status)
    && [p.createdAt, p.updatedAt, p.lastOpenedAt].every(v => typeof v === "string" && Number.isFinite(Date.parse(v)));
}
async function ordinary(target: string, directory: boolean) {
  const stat = await fs.lstat(target);
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) throw new Error(`业务资料路径身份无效：${target}`);
  return stat;
}
async function readJson(target: string): Promise<unknown> {
  await ordinary(target, false);
  return JSON.parse(await fs.readFile(target, "utf8"));
}
async function identify(project: ProjectRecord, origin: Binding["origin"]): Promise<Binding> {
  const stat = await ordinary(project.path, true);
  const realPath = await fs.realpath(project.path);
  // 已登记项目允许操作系统路径别名，但拒绝项目目录本身的符号链接。
  const metadata = await readJson(path.join(realPath, "project.json"));
  if (!validProject(metadata) || metadata.id !== project.id || path.resolve(metadata.path) !== path.resolve(project.path)) throw new Error(`业务项目身份不一致：${project.path}`);
  return { project, origin, realPath, device: stat.dev, inode: stat.ino };
}

async function feedbackSource(projects: ProjectRecord[]): Promise<ProjectRecord | undefined> {
  const found: ProjectRecord[] = [];
  for (const project of projects) {
    try { await ordinary(project.path, true); } catch (error) { if (missing(error)) continue; throw error; }
    const owner = await fs.realpath(project.path);
    const directory = path.join(owner, "operations-feedback");
    try { await ordinary(directory, true); } catch (error) { if (missing(error)) continue; throw error; }
    const file = path.join(directory, "state.json");
    let value: unknown;
    try { value = await readJson(file); } catch (error) { if (missing(error)) continue; throw error; }
    const state = value as Record<string, unknown> | null;
    if (!state || state.version !== 1 || ![state.accounts, state.publications, state.snapshots, state.imports].every(Array.isArray)
      || (state.collectionPlans !== undefined && !Array.isArray(state.collectionPlans))) throw new Error(`运营反馈记录格式无效：${file}`);
    const accounts = state.accounts as Array<{ id?: string; platform?: string }>;
    const publications = state.publications as Array<{ id?: string; accountId?: string }>;
    const snapshots = state.snapshots as Array<{ publicationId?: string; metrics?: unknown }>;
    const plans = (state.collectionPlans ?? []) as Array<{ accountId?: string; enabled?: boolean; intervalHours?: number; mapping?: unknown; nextRunAt?: string | null }>;
    if (accounts.some(a => !a || typeof a.id !== "string" || !["xhs", "douyin", "x"].includes(a.platform ?? ""))
      || publications.some(p => !p || !accounts.some(a => a.id === p.accountId))
      || snapshots.some(s => !s || !s.metrics || !publications.some(p => p.id === s.publicationId))
      || plans.some(p => !p || !accounts.some(a => a.id === p.accountId) || typeof p.enabled !== "boolean" || ![6, 12, 24].includes(p.intervalHours ?? 0)
        || !p.mapping || typeof p.mapping !== "object" || (p.nextRunAt !== null && !Number.isFinite(Date.parse(p.nextRunAt ?? ""))))) throw new Error(`运营反馈记录归属损坏：${file}`);
    if ([state.accounts, state.publications, state.snapshots, state.imports, state.collectionPlans ?? []].some(rows => (rows as unknown[]).length > 0)) {
      if (!validProject(project)) throw new Error("运营反馈项目记录无效");
      if (!found.some(item => item.id === project.id)) found.push(project);
    }
  }
  if (found.length > 1) throw new Error(`多个项目存在运营反馈，需明确选择：${found.map(p => p.path).join("、")}`);
  return found[0];
}

/** 独立于会话目录和 SQLite 项目清单；每次读取都核对目录身份。 */
export class BusinessWorkspaceStore {
  #knownBoundIds = new Set<string>();
  constructor(private options: Options) {}

  async #validate(raw: unknown): Promise<{ workspaces: BusinessWorkspaces; saved: Saved; deviceRefreshed: boolean }> {
    const saved = raw as Saved | null;
    if (!saved || saved.version !== 1 || typeof saved.projectsRoot !== "string" || !path.isAbsolute(saved.projectsRoot)
      || !saved.bindings || typeof saved.bindings !== "object" || Object.keys(saved.bindings).length !== keys.length) throw new Error("业务资料映射格式无效");
    const result = {} as BusinessWorkspaces;
    const ids = new Set<string>();
    let deviceRefreshed = false;
    for (const key of keys) {
      const binding = saved.bindings[key];
      if (!binding || !validProject(binding.project) || !["created", "feedback-existing"].includes(binding.origin)
        || (binding.origin === "feedback-existing" && key !== "feedback") || ids.has(binding.project.id)) throw new Error(`业务资料映射身份无效：${key}`);
      if (binding.origin === "created" && binding.project.path !== path.join(saved.projectsRoot, "业务资料", BUSINESS_WORKSPACE_NAMES[key])) throw new Error(`业务资料目录与模块不一致：${key}`);
      const actual = await identify(binding.project, binding.origin);
      const pathStable = actual.realPath === binding.realPath && actual.inode === binding.inode
        && (binding.origin !== "created" || actual.realPath === binding.project.path);
      if (!pathStable) throw new Error(`业务资料目录身份已变化：${key}`);
      if (actual.device !== binding.device) {
        // APFS/系统卷重挂载后 device 会变；路径、inode 与 project.json 仍一致时只刷新 device。
        binding.device = actual.device;
        deviceRefreshed = true;
      }
      ids.add(binding.project.id);
      result[key] = { ...binding.project };
    }
    this.#knownBoundIds = ids;
    return { workspaces: result, saved, deviceRefreshed };
  }

  async #persist(file: string, saved: Saved): Promise<void> {
    const temporary = `${file}.${randomUUID()}.tmp`;
    const handle = await fs.open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(saved, null, 2), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, file);
  }

  async #loadValidated(file: string, raw: unknown): Promise<BusinessWorkspaces> {
    const { workspaces, saved, deviceRefreshed } = await this.#validate(raw);
    if (deviceRefreshed) await this.#persist(file, saved);
    return workspaces;
  }

  /** 只查询已经保存的绑定；普通会话读取不会触发业务初始化。 */
  async findBoundProject(id: string): Promise<ProjectRecord | undefined> {
    let raw: unknown;
    try { raw = await readJson(path.join(this.options.appDataDir, "business-workspaces.json")); }
    catch (error) {
      // 整体映射错误由 bootstrap 明确呈现；仅隔离无法识别归属的普通会话查询。
      if (this.#knownBoundIds.has(id)) throw error;
      return undefined;
    }
    const bindings = (raw as Partial<Saved> | null)?.bindings;
    const entries = bindings && typeof bindings === "object" ? Object.values(bindings) : [];
    if (!entries.some(binding => binding && typeof binding === "object" && binding.project?.id === id)) {
      if (this.#knownBoundIds.has(id)) throw new Error(`已保存的业务绑定身份丢失：${id}`);
      return undefined;
    }
    const business = await this.#loadValidated(path.join(this.options.appDataDir, "business-workspaces.json"), raw);
    const bound = Object.values(business).find(project => project.id === id)!;
    const indexed = (await this.options.listProjects()).find(project => project.id === id);
    if (indexed && path.resolve(indexed.path) !== path.resolve(bound.path)) throw new Error(`业务绑定与已登记项目目录冲突：${id}`);
    return bound;
  }

  async getBusinessWorkspaces(): Promise<BusinessWorkspaces> {
    await fs.mkdir(this.options.appDataDir, { recursive: true });
    const appData = await fs.realpath(this.options.appDataDir);
    const file = path.join(appData, "business-workspaces.json");
    try { return await this.#loadValidated(file, await readJson(file)); } catch (error) { if (!missing(error)) throw error;
      // 只有映射文件本身不存在才允许初始化，已绑定目录缺失直接报错。
      try { await fs.lstat(file); } catch (fileError) { if (!missing(fileError)) throw fileError; return this.#initialize(file); }
      throw error;
    }
  }

  async #initialize(file: string): Promise<BusinessWorkspaces> {
    const temporary = `${file}.initializing`;
    let handle;
    try { handle = await fs.open(temporary, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await ordinary(temporary, false);
      for (let attempt = 0; attempt < 100; attempt++) {
        try { return await this.#loadValidated(file, await readJson(file)); } catch (readError) {
          if (!missing(readError)) throw readError;
          try { await fs.lstat(file); } catch (fileError) { if (!missing(fileError)) throw fileError; await new Promise(resolve => setTimeout(resolve, 50)); continue; }
          throw readError;
        }
      }
      throw new Error(`业务资料正在初始化或上次初始化中断，请检查：${temporary}`);
    }
    try {
      // 获得排他文件后再次检查，避免上一位初始化者恰好完成 rename 的竞争。
      try {
        const savedRaw = await readJson(file);
        const { workspaces: result, saved } = await this.#validate(savedRaw);
        await handle.writeFile(JSON.stringify(saved, null, 2), "utf8");
        await handle.sync();
        await handle.close();
        await fs.rename(temporary, file);
        return result;
      }
      catch (error) { if (!missing(error)) throw error; }
      const feedback = await feedbackSource(await this.options.listProjects());
      await fs.mkdir(this.options.projectsRoot, { recursive: true });
      const projectsRoot = await fs.realpath(this.options.projectsRoot);
      const businessRoot = path.join(projectsRoot, "业务资料");
      await fs.mkdir(businessRoot, { recursive: true });
      await ordinary(businessRoot, true);
      if (await fs.realpath(businessRoot) !== businessRoot) throw new Error("业务资料父目录身份无效");
      const saved: Saved = { version: 1, projectsRoot, bindings: {} as Saved["bindings"] };
      for (const key of keys) {
        if (key === "feedback" && feedback) { saved.bindings[key] = await identify(feedback, "feedback-existing"); continue; }
        const now = new Date().toISOString();
        const project: ProjectRecord = { id: randomUUID(), name: BUSINESS_WORKSPACE_NAMES[key], path: path.join(businessRoot, BUSINESS_WORKSPACE_NAMES[key]), status: "active", primaryLanguage: "zh-CN", createdAt: now, updatedAt: now, lastOpenedAt: now };
        await fs.mkdir(project.path);
        await Promise.all(projectDirs.map(dir => fs.mkdir(path.join(project.path, dir))));
        await fs.writeFile(path.join(project.path, "project.json"), JSON.stringify(project, null, 2), { flag: "wx" });
        saved.bindings[key] = await identify(project, "created");
      }
      const { workspaces: result, saved: validated } = await this.#validate(saved);
      await handle.writeFile(JSON.stringify(validated, null, 2), "utf8");
      await handle.sync();
      await handle.close();
      await fs.rename(temporary, file);
      return result;
    } finally { await handle.close(); }
  }
}
