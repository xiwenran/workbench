import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import type { ProjectGroup, ProjectRecord, ProjectStatus } from "./types.js";

interface ProjectStoreOptions {
  appDataDir: string;
  projectsRoot: string;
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

export class ProjectStore {
  #db: DatabaseSync;
  #projectsRoot: string;

  constructor(options: ProjectStoreOptions) {
    this.#projectsRoot = options.projectsRoot;
    const dbDir = path.join(options.appDataDir, "state");
    const dbPath = path.join(dbDir, "content-workbench.sqlite");
    fs.mkdirSync(dbDir, { recursive: true });
    this.#db = new DatabaseSync(dbPath);
    this.#setup();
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
    return this.#db.prepare(sql).all(...params) as unknown as ProjectRecord[];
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
