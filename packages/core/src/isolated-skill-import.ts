import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

export const IMPORTABLE_BAOYU_SKILLS = ["baoyu-image-gen", "baoyu-imagine"] as const;
export type ImportableBaoyuSkill = typeof IMPORTABLE_BAOYU_SKILLS[number];
export interface IsolatedSkillImport { vendorRoot: string; importedSkills: ImportableBaoyuSkill[]; importedFiles: string[] }
export function importedSkillInventory(inventory: { data?: { cwd?: string; skills?: { name: string; path: string; enabled: boolean }[]; errors?: unknown[] }[] }, cwd: string) {
  const rows = Array.isArray(inventory.data) ? inventory.data.filter(row => row.cwd === cwd) : [];
  if (rows.length !== 1 || !Array.isArray(rows[0]!.errors) || rows[0]!.errors!.length !== 0 || !Array.isArray(rows[0]!.skills)) throw new Error("技能版本已复制，当前目录原生技能发现未确认");
  return rows[0]!.skills;
}
const sensitive = (value: string) => value.split(/[\\/]/).some(part => /^(?:\.git|\.ssh|\.codex|\.claude|\.env.*|.*credentials.*|.*secrets.*|(?:auth|token)(?:[.-].*)?)$/i.test(part) || /\.(?:key|pem)$/i.test(part));
const queues = new Map<string, Promise<unknown>>();
async function fixedPath(target: string, missing = false) {
  let current = path.parse(target).root;
  for (const part of target.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try { if ((await fs.lstat(current)).isSymbolicLink()) throw new Error("导入路径包含重定向，请选择真实目录"); }
    catch (error) { if (missing && (error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
  }
}

/** 将已核对版本接到图言自己的原生技能发现目录；既有名称不替换。 */
export async function exposeImportedSkills(result: IsolatedSkillImport, appDataDir: string, codexHome: string): Promise<{ name: ImportableBaoyuSkill; path: string; sourcePath: string }[]> {
  if (codexHome !== path.join(appDataDir, "codex") || !result.vendorRoot.startsWith(path.join(appDataDir, "skill-imports") + path.sep)) throw new Error("原生技能目录不属于图言独立数据目录");
  await fixedPath(codexHome);
  const version = path.basename(path.dirname(path.dirname(result.vendorRoot)));
  if (!/^[a-f0-9]{64}$/.test(version)) throw new Error("技能导入版本无法确认");
  const root = path.join(codexHome, "skills"); await fixedPath(root, true); await fs.mkdir(root, { recursive: true }); await fixedPath(root);
  const exposed: { name: ImportableBaoyuSkill; path: string; sourcePath: string }[] = [];
  for (const name of result.importedSkills) {
    if (!(IMPORTABLE_BAOYU_SKILLS as readonly string[]).includes(name)) throw new Error("技能不在导入范围");
    const target = path.join(result.vendorRoot, "skills", name); await fixedPath(target);
    const link = path.join(root, `${name}-tuyan-${version}`);
    let exists = false;
    try { await fs.lstat(link); exists = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (!exists) {
      try { await fs.symlink(target, link, process.platform === "win32" ? "junction" : "dir"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    if (!(await fs.lstat(link)).isSymbolicLink() || await fs.realpath(link) !== target) throw new Error("原生技能入口已被占用或重定向，拒绝覆盖");
    exposed.push({ name, path: path.join(link, "SKILL.md"), sourcePath: path.join(target, "SKILL.md") });
  }
  return exposed;
}

/** 预读有限来源，按字节版本保存到图言数据目录；不执行技能或修改应用包。 */
export function importIsolatedBaoyuSkills(sourceRoot: unknown, appDataDir: string, skills: readonly ImportableBaoyuSkill[]): Promise<IsolatedSkillImport> {
  const result = (queues.get(appDataDir) ?? Promise.resolve()).then(() => importSnapshot(sourceRoot, appDataDir, skills));
  const settled = result.then(() => {}, () => {}); queues.set(appDataDir, settled);
  void settled.then(() => { if (queues.get(appDataDir) === settled) queues.delete(appDataDir); });
  return result;
}
async function importSnapshot(sourceRoot: unknown, appDataDir: string, skills: readonly ImportableBaoyuSkill[]): Promise<IsolatedSkillImport> {
  if (!path.isAbsolute(appDataDir) || path.normalize(appDataDir) !== appDataDir) throw new Error("图言数据目录无法确认");
  if (typeof sourceRoot !== "string" || !path.isAbsolute(sourceRoot) || sourceRoot.includes("\0") || sensitive(sourceRoot)) throw new Error("请选择普通上游源码目录，凭据与客户端配置目录不作为导入来源");
  const source = await fs.realpath(sourceRoot);
  if (sensitive(source)) throw new Error("导入来源指向受保护目录");
  await fixedPath(source);
  if (!(await fs.stat(source)).isDirectory()) throw new Error("技能来源不是目录");
  const files = new Map<string, Buffer>(); let total = 0, folders = 0;
  const read = async (target: string, relative: string) => {
    if (sensitive(relative)) throw new Error("技能来源含受保护文件，导入已停止");
    const before = await fs.lstat(target);
    if (!before.isFile() || before.nlink !== 1 || before.size > 4 * 1024 * 1024 || files.size >= 512) throw new Error("技能来源文件类型、大小或数量不支持");
    const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (opened.ino !== before.ino || opened.dev !== before.dev || !opened.isFile()) throw new Error("导入来源读取前变化");
      const bytes = Buffer.alloc(before.size + 1); let count = 0;
      while (count < bytes.length) { const result = await handle.read(bytes, count, bytes.length - count, null); if (!result.bytesRead) break; count += result.bytesRead; }
      const after = await handle.stat(), current = await fs.lstat(target);
      if (count !== before.size || current.ino !== before.ino || current.dev !== before.dev || after.size !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || await fs.realpath(target) !== target) throw new Error("导入来源读取期间变化");
      total += count; if (total > 32 * 1024 * 1024) throw new Error("本次技能来源超过 32 MiB");
      files.set(relative, bytes.subarray(0, count));
    } finally { await handle.close(); }
  };
  const directory = async (target: string, relative: string) => {
    if (++folders > 256) throw new Error("技能来源目录数量过多");
    if (sensitive(relative)) throw new Error("技能来源包含受保护目录");
    const stat = await fs.lstat(target);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("技能来源目录包含重定向");
    const entries = await fs.readdir(target, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const next = path.join(target, entry.name), rel = path.posix.join(relative, entry.name);
      if (entry.isSymbolicLink()) throw new Error("技能来源包含符号链接");
      if (entry.isDirectory()) await directory(next, rel);
      else if (entry.isFile()) await read(next, rel);
      else throw new Error("技能来源包含非常规文件");
    }
  };
  for (const skill of skills) {
    if (!(IMPORTABLE_BAOYU_SKILLS as readonly string[]).includes(skill)) throw new Error("技能不在本次导入范围");
    const root = path.join(source, "skills", skill); await fixedPath(root);
    await read(path.join(root, "SKILL.md"), `skills/${skill}/SKILL.md`);
    if (!files.get(`skills/${skill}/SKILL.md`)!.toString("utf8").trim()) throw new Error("技能主文件为空");
    for (const folder of ["scripts", "prompts", "references"]) {
      const target = path.join(root, folder);
      try { await fs.lstat(target); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      await directory(target, `skills/${skill}/${folder}`);
    }
  }
  const digest = createHash("sha256");
  for (const [name, bytes] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) { digest.update(name + "\0" + bytes.length + "\0"); digest.update(bytes); }
  const version = digest.digest("hex");
  await fixedPath(appDataDir, true); await fs.mkdir(appDataDir, { recursive: true }); const data = await fs.realpath(appDataDir);
  if (data !== appDataDir) throw new Error("图言数据目录发生重定向");
  await fixedPath(data);
  const parent = path.join(data, "skill-imports"); await fs.mkdir(parent, { recursive: true }); await fixedPath(parent);
  const destination = path.join(parent, version), vendorRoot = path.join(destination, "vendor/baoyu-skills");
  let existing = false;
  try { await fs.lstat(destination); existing = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (!existing) {
    const staging = path.join(parent, `${version}.${randomUUID()}.tmp`); await fs.mkdir(staging);
    for (const [relative, bytes] of files) {
      const target = path.join(staging, "vendor/baoyu-skills", relative); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, bytes, { flag: "wx", mode: 0o400 });
    }
    // 并发同版本导入只复核既有字节，不覆盖。
    try { await fs.rename(staging, destination); }
    catch (error) { if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
  }
  for (const [relative, bytes] of files) {
    const target = path.join(vendorRoot, relative); await fixedPath(target);
    const stat = await fs.lstat(target);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== bytes.length || !(await fs.readFile(target)).equals(bytes)) throw new Error("已导入版本损坏，拒绝覆盖或标记成功");
  }
  return { vendorRoot, importedSkills: [...skills], importedFiles: [...files.keys()].map(relative => path.join(vendorRoot, relative)) };
}
