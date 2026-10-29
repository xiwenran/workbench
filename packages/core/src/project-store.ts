import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import type { ProjectGroup, ProjectRecord, ProjectStatus } from "./types.js";

interface ProjectStoreOptions {
  appDataDir: string;
  projectsRoot: string;
  /** 真删除时项目文件夹的移入目标目录，默认 macOS 废纸篓（~/.Trash），测试可覆盖为临时目录 */
  trashDir?: string;
}

interface CreateProjectInput {
  name: string;
  primaryLanguage: string;
}

interface ListProjectsInput {
  query?: string;
  status?: ProjectStatus;
}

const PROJECT_DIRS = [
  "sources",
  "content",
  "translations",
  "visual",
  "exports",
  "logs",
  "tmp"
] as const;

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "") || "project";
}

async function ensureDir(dir: string) {
  await fsp.mkdir(dir, { recursive: true });
}

function pad2(n: number): string {
  return n.toString().padStart(2, "0");
}

/** 生成类似 Finder 的冲突后缀时间戳，如 "2026-07-10 14.30.05" */
function conflictTimestamp(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours()
  )}.${pad2(date.getMinutes())}.${pad2(date.getSeconds())}`;
}


export class ProjectStore {
  #db: DatabaseSync;
  #projectsRoot: string;
  #trashDir: string;

  constructor(options: ProjectStoreOptions) {
    this.#projectsRoot = options.projectsRoot;
    this.#trashDir = options.trashDir ?? path.join(os.homedir(), ".Trash");
    const dbDir = path.join(options.appDataDir, "state");
    const dbPath = path.join(dbDir, "content-workbench.sqlite");
    fs.mkdirSync(dbDir, { recursive: true });
    this.#db = new DatabaseSync(dbPath);
    this.#setup();
  }

  dispose(): void {
    this.#db.close();
  }

  #setup() {
    this.#db.exec(`PRAGMA journal_mode = WAL;`);
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        status TEXT NOT NULL,
        primary_language TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_opened_at TEXT NOT NULL
      );
    `);
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS project_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
    `);
    try {
      this.#db.exec(`ALTER TABLE projects ADD COLUMN group_id TEXT REFERENCES project_groups(id);`);
    } catch {
      // column already exists in existing databases
    }
  }

  async createProject(input: CreateProjectInput): Promise<ProjectRecord> {
    await ensureDir(this.#projectsRoot);
    const id = randomUUID();
    const now = new Date().toISOString();
    const projectSlug = slugify(input.name);
    const projectPath = path.join(this.#projectsRoot, `${projectSlug}-${id.slice(0, 8)}`);

    await ensureDir(projectPath);
    await Promise.all(PROJECT_DIRS.map((dir) => ensureDir(path.join(projectPath, dir))));

    const project: ProjectRecord = {
      id,
      name: input.name,
      path: projectPath,
      status: "draft",
      primaryLanguage: input.primaryLanguage,
      createdAt: now,
      updatedAt: now,
      lastOpenedAt: now
    };

    await fsp.writeFile(
      path.join(projectPath, "project.json"),
      JSON.stringify(project, null, 2),
      "utf8"
    );

    this.#db
      .prepare(`
        INSERT INTO projects (
          id, name, path, status, primary_language, created_at, updated_at, last_opened_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        project.id,
        project.name,
        project.path,
        project.status,
        project.primaryLanguage,
        project.createdAt,
        project.updatedAt,
        project.lastOpenedAt
      );

    return project;
  }

  async listProjects(input: ListProjectsInput = {}): Promise<ProjectRecord[]> {
    let sql = `
      SELECT
        id,
        name,
        path,
        status,
        primary_language as primaryLanguage,
        group_id as groupId,
        created_at as createdAt,
        updated_at as updatedAt,
        last_opened_at as lastOpenedAt
      FROM projects
    `;
    const conditions: string[] = [];
    const params: string[] = [];

    if (input.query) {
      conditions.push("LOWER(name) LIKE ?");
      params.push(`%${input.query.toLowerCase()}%`);
    }

    if (input.status) {
      conditions.push("status = ?");
      params.push(input.status);
    }

    if (conditions.length > 0) {
      sql += ` WHERE ${conditions.join(" AND ")}`;
    }

    sql += " ORDER BY updated_at DESC";
    const projects = this.#db.prepare(sql).all(...params) as unknown as ProjectRecord[];

    // 仅在读取项目列表时核验一次目录状态，避免僵尸索引仍被当作可用项目。
    // 不做后台扫描；真实文件夹恢复前的状态以数据库记录为准。
    return Promise.all(projects.map((project) => this.refreshProject(project.id)));
  }

  async getProject(id: string): Promise<ProjectRecord> {
    const project = this.#db
      .prepare(`
        SELECT
          id,
          name,
          path,
          status,
          primary_language as primaryLanguage,
          group_id as groupId,
          created_at as createdAt,
          updated_at as updatedAt,
          last_opened_at as lastOpenedAt
        FROM projects
        WHERE id = ?
      `)
      .get(id) as ProjectRecord | undefined;

    if (!project) {
      throw new Error(`Project not found: ${id}`);
    }

    return project;
  }

  async refreshProject(id: string): Promise<ProjectRecord> {
    const project = await this.getProject(id);

    const exists = await fsp
      .stat(project.path)
      .then((stat) => stat.isDirectory())
      .catch(() => false);

    const nextStatus: ProjectStatus = exists ? project.status : "missing";
    const updatedAt = new Date().toISOString();

    this.#db
      .prepare("UPDATE projects SET status = ?, updated_at = ? WHERE id = ?")
      .run(nextStatus, updatedAt, id);

    return {
      ...project,
      status: nextStatus,
      updatedAt
    };
  }

  async removeProject(id: string): Promise<ProjectRecord> {
    const project = await this.getProject(id);
    this.#db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    return project;
  }

  /** 校验路径确实位于项目根目录约定范围内，防止索引数据异常时误删别的目录 */
  #assertPathWithinProjectsRoot(targetPath: string) {
    const resolvedRoot = path.resolve(this.#projectsRoot);
    const resolvedTarget = path.resolve(targetPath);
    const relative = path.relative(resolvedRoot, resolvedTarget);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(
        "该项目文件夹不在当前的项目保存位置下（可能之前更换过保存位置）。请先用「移出列表」移除工作台记录，文件夹可在 Finder 中手动处理。"
      );
    }
  }

  /** 将项目文件夹移入废纸篓，同名冲突时加时间戳后缀，返回移入后的最终路径 */
  async #moveToTrash(sourcePath: string): Promise<string> {
    await ensureDir(this.#trashDir);
    const baseName = path.basename(sourcePath);
    let destPath = path.join(this.#trashDir, baseName);
    // lstat 判断占用（含失效链接）；同名时加时间戳与随机后缀，避免同一秒内重名覆盖。
    while (await fsp.lstat(destPath).then(() => true, () => false)) {
      destPath = path.join(this.#trashDir, `${baseName} ${conflictTimestamp(new Date())} ${randomUUID().slice(0, 6)}`);
    }
    try {
      await fsp.rename(sourcePath, destPath);
    } catch (error) {
      // 跨文件系统（EXDEV）时 rename 会失败，退化为复制后删除源目录
      if ((error as NodeJS.ErrnoException).code === "EXDEV") {
        // 非递归 mkdir 独占占用目标，已存在即报错不合并；之后的清理只针对本次创建的目录。
        await fsp.mkdir(destPath);
        try {
          await fsp.cp(sourcePath, destPath, { recursive: true, force: false, errorOnExist: true });
        } catch (cpError) {
          await fsp.rm(destPath, { recursive: true, force: true });
          throw cpError;
        }
        await fsp.rm(sourcePath, { recursive: true, force: true });
      } else {
        throw error;
      }
    }
    return destPath;
  }

  /**
   * 真删除项目：从索引移除 + 项目文件夹移入废纸篓（可恢复，非 rm -rf）。
   * 删除前校验项目路径确实在项目根目录约定范围内，防止索引异常时误删别的目录。
   */
  async deleteProject(id: string): Promise<ProjectRecord> {
    const project = await this.getProject(id);
    this.#assertPathWithinProjectsRoot(project.path);

    // 只有确认不存在才跳过；权限或读写错误照常抛出，避免目录还在却删掉索引并报告成功。
    const exists = await fsp.lstat(project.path).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    if (exists) await this.#moveToTrash(project.path);

    this.#db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    return project;
  }

  async createProjectGroup(name: string): Promise<ProjectGroup> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const maxOrder = (
      this.#db.prepare("SELECT MAX(sort_order) as m FROM project_groups").get() as {
        m: number | null;
      }
    ).m ?? -1;
    this.#db
      .prepare("INSERT INTO project_groups (id, name, sort_order, created_at) VALUES (?, ?, ?, ?)")
      .run(id, name, maxOrder + 1, now);
    return { id, name, sortOrder: maxOrder + 1, createdAt: now };
  }

  async renameProjectGroup(id: string, name: string): Promise<void> {
    this.#db.prepare("UPDATE project_groups SET name = ? WHERE id = ?").run(name, id);
  }

  async deleteProjectGroup(id: string): Promise<void> {
    this.#db.prepare("UPDATE projects SET group_id = NULL WHERE group_id = ?").run(id);
    this.#db.prepare("DELETE FROM project_groups WHERE id = ?").run(id);
  }

  async moveProjectToGroup(projectId: string, groupId: string | null): Promise<void> {
    this.#db.prepare("UPDATE projects SET group_id = ? WHERE id = ?").run(groupId, projectId);
  }

  async listProjectGroups(): Promise<ProjectGroup[]> {
    return this.#db.prepare(
      "SELECT id, name, sort_order as sortOrder, created_at as createdAt FROM project_groups ORDER BY sort_order ASC"
    ).all() as unknown as ProjectGroup[];
  }
}
