import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { projectRuleNames, projectRuleTemplate, projectTemplateProvenance, type ProjectRuleName } from "./project-initialization-templates.js";

interface Project { id: string; name: string; path: string; primaryLanguage: string }
export interface ProjectInitializationPreview {
  id: string; projectId: string; projectName: string; registered: true;
  files: Array<{ name: ProjectRuleName; action: "create" | "preserve"; content: string }>;
}
export interface ProjectInitializationReceipt {
  id: string; projectId: string; status: "completed" | "partial" | "conflict";
  created: Array<{ name: ProjectRuleName; sha256: string }>;
  preserved: ProjectRuleName[]; error?: string; createdAt: string; verified?: boolean;
}
interface Plan { preview: ProjectInitializationPreview; identity: string; source: string; states: string[]; expires: number }
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const source = () => sha(JSON.stringify(projectTemplateProvenance) + projectRuleTemplate.toString());
export class ProjectInitializationConflict extends Error {}

export class ProjectInitializer {
  #plans = new Map<string, Plan>();
  #receipts: string;
  constructor(private options: { getProject(id: string): Promise<Project>; appDataDir: string }) {
    this.#receipts = path.join(options.appDataDir, "project-initialization");
  }
  async #identity(project: Project): Promise<string> {
    const root = await fs.realpath(project.path);
    const parent = await fs.realpath(path.dirname(project.path));
    const [r, p] = await Promise.all([fs.stat(root), fs.stat(parent)]);
    if (!r.isDirectory() || !p.isDirectory()) throw new ProjectInitializationConflict("项目文件夹不可用，请重新打开项目。");
    return JSON.stringify([project.id, project.name, project.primaryLanguage, project.path, root, parent, String(r.dev), String(r.ino), String(p.dev), String(p.ino)]);
  }
  async #present(root: string, name: ProjectRuleName): Promise<boolean> {
    try { await fs.lstat(path.join(root, name)); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }
  async #states(root: string): Promise<string[]> {
    return Promise.all(projectRuleNames.map(async name => {
      try { const s = await fs.lstat(path.join(root, name)); return JSON.stringify([s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode]); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing"; throw error; }
    }));
  }
  async preview(projectId: string): Promise<ProjectInitializationPreview> {
    const project = await this.options.getProject(projectId);
    const identity = await this.#identity(project);
    const states = await this.#states(project.path);
    const files: ProjectInitializationPreview["files"] = [];
    for (const name of projectRuleNames) {
      const exists = await this.#present(project.path, name);
      files.push({ name, action: exists ? "preserve" : "create", content: exists ? "已有规范保留原样，请由项目所有者审阅。" : projectRuleTemplate(project.name, project.primaryLanguage, name) });
    }
    if (identity !== await this.#identity(await this.options.getProject(projectId)) || JSON.stringify(states) !== JSON.stringify(await this.#states(project.path))) throw new ProjectInitializationConflict("项目发生变化，请重新预览。");
    const preview: ProjectInitializationPreview = { id: randomUUID(), projectId, projectName: project.name, registered: true, files };
    const now = Date.now();
    for (const [id, plan] of this.#plans) if (plan.expires < now || plan.preview.projectId === projectId) this.#plans.delete(id);
    this.#plans.set(preview.id, { preview: structuredClone(preview), identity, states, source: source(), expires: now + 10 * 60_000 });
    return preview;
  }
  async confirm(projectId: string, previewId: string, confirmed: boolean): Promise<ProjectInitializationReceipt> {
    const plan = this.#plans.get(previewId);
    if (!confirmed || !plan || plan.preview.projectId !== projectId || plan.expires < Date.now()) throw new ProjectInitializationConflict("确认预览已失效，请重新预览。");
    this.#plans.delete(previewId);
    const receipt: ProjectInitializationReceipt = { id: randomUUID(), projectId, status: "conflict", created: [], preserved: [], createdAt: new Date().toISOString() };
    await fs.mkdir(this.#receipts, { recursive: true });
    const receiptPath = path.join(this.#receipts, `${receipt.id}.json`);
    await fs.writeFile(receiptPath, JSON.stringify({ ...receipt, error: "操作未完成，请重新打开检查实际结果。", identity: plan.identity }), { flag: "wx" });
    try {
      const project = await this.options.getProject(projectId);
      if (plan.identity !== await this.#identity(project) || plan.source !== source()) throw new ProjectInitializationConflict("项目位置、身份或模板已变化，请重新预览。");
      if (JSON.stringify(plan.states) !== JSON.stringify(await this.#states(project.path))) throw new ProjectInitializationConflict("项目规范发生变化，请重新预览。");
      for (const file of plan.preview.files) {
        if (await this.#present(project.path, file.name) !== (file.action === "preserve")) throw new ProjectInitializationConflict(`${file.name} 已发生变化，请重新预览。`);
      }
      for (const file of plan.preview.files) {
        if (plan.identity !== await this.#identity(await this.options.getProject(projectId))) throw new ProjectInitializationConflict("项目身份发生变化，已停止写入。");
        if (file.action === "preserve") { receipt.preserved.push(file.name); continue; }
        const handle = await fs.open(path.join(project.path, file.name), "wx");
        receipt.created.push({ name: file.name, sha256: sha(file.content) });
        try {
          await fs.writeFile(receiptPath, JSON.stringify({ ...receipt, status: "partial", identity: plan.identity, error: "写入尚未完成。" }));
          await handle.writeFile(file.content, "utf8"); await handle.sync();
        } finally { await handle.close(); }
        if (plan.identity !== await this.#identity(await this.options.getProject(projectId))) throw new ProjectInitializationConflict("项目身份发生变化，已停止写入。");
        if (sha(await fs.readFile(path.join(project.path, file.name), "utf8")) !== sha(file.content)) throw new ProjectInitializationConflict(`${file.name} 写后核对失败。`);
      }
      receipt.status = "completed";
    } catch (error) {
      receipt.status = receipt.created.length ? "partial" : "conflict";
      receipt.error = error instanceof Error ? error.message : String(error);
    }
    await fs.writeFile(receiptPath, JSON.stringify({ ...receipt, identity: plan.identity }));
    return receipt;
  }
  async latest(projectId: string): Promise<ProjectInitializationReceipt | null> {
    const project = await this.options.getProject(projectId);
    let names: string[];
    try { names = await fs.readdir(this.#receipts); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    const receipts: Array<ProjectInitializationReceipt & { identity: string }> = [];
    for (const name of names.filter(n => /^[\da-f-]+\.json$/.test(n))) {
      const value = JSON.parse(await fs.readFile(path.join(this.#receipts, name), "utf8"));
      if (value.projectId === projectId) {
        if (!Array.isArray(value.created) || !Array.isArray(value.preserved) || typeof value.createdAt !== "string" || typeof value.identity !== "string" || !["completed", "partial", "conflict"].includes(value.status)
          || value.created.some((f: { name: ProjectRuleName; sha256: string }) => !f || !projectRuleNames.includes(f.name) || typeof f.sha256 !== "string" || f.sha256.length !== 64)
          || value.preserved.some((n: ProjectRuleName) => !projectRuleNames.includes(n))) throw new ProjectInitializationConflict("初始化回执损坏，请保留记录并检查。");
        receipts.push(value);
      }
    }
    receipts.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const receipt = receipts[0];
    if (!receipt) return null;
    const { identity, ...result } = receipt;
    let verified = false;
    if (identity === await this.#identity(project)) {
      verified = result.status === "completed";
      for (const name of result.preserved) if (!await this.#present(project.path, name)) verified = false;
      for (const file of result.created) {
        try {
          const target = path.join(project.path, file.name);
          const info = await fs.lstat(target);
          if (!info.isFile() || info.isSymbolicLink() || sha(await fs.readFile(target, "utf8")) !== file.sha256) verified = false;
        } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") verified = false; else throw error; }
      }
    }
    return { ...result, verified };
  }
}
