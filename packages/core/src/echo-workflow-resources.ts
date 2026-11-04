import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

export const ECHO_WORKFLOW_MANIFEST_SHA256 = "30e93d524b412d76fbf8c1e99874ce5df2872d8c9a666d15bade7ef5483034b5";
export const ECHO_WORKFLOW_SOURCE_FILES = [
  "config/AGENTS.md", "config/CLAUDE.md", "writing-guidance.md",
  "rule-discovery/query_rules.py", "rule-discovery/rule-sync-matrix.yml", "rule-discovery/bridge.py",
  ...["obsidian-capture", "obsidian-intake", "obsidian-wiki", "obsidian-lint", "obsidian-radar"].map(id => `skills/${id}/SKILL.md`),
  ...["intake_judge.py", "normalize.py", "schema.py", "validate.py"].map(name => `router/${name}`)
] as const;
export class EchoWorkflowResourceError extends Error {}
/** 安装版只读固定清单，每次实际读取均复算文件 SHA；缺失或损坏不回退本机全局目录。 */
export class EchoWorkflowResources {
  constructor(readonly root: string) {
    if (!path.isAbsolute(root) || path.normalize(root) !== root) throw new EchoWorkflowResourceError("发行规则目录必须是规范绝对路径");
  }
  sourcePath(relative: string) {
    if (!ECHO_WORKFLOW_SOURCE_FILES.includes(relative)) throw new EchoWorkflowResourceError("未知发行规则来源");
    return path.join(this.root, relative);
  }
  private async bytes(relative: string): Promise<Buffer> {
    const target = path.join(this.root, relative);
    if (await fs.realpath(target) !== target) throw new EchoWorkflowResourceError("发行规则路径包含符号链接");
    const file = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await file.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size > 256 * 1024) throw new EchoWorkflowResourceError("发行规则类型或大小无效");
      const bytes = await file.readFile(), after = await file.stat(), current = await fs.lstat(target);
      if (bytes.length > 256 * 1024 || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || current.dev !== after.dev || current.ino !== after.ino || !current.isFile() || await fs.realpath(target) !== target) throw new EchoWorkflowResourceError("发行规则读取期间变化");
      return bytes;
    } finally { await file.close(); }
  }
  async read(relative: string): Promise<Buffer> {
    this.sourcePath(relative);
    try {
      const manifestBytes = await this.bytes("manifest.json");
      if (createHash("sha256").update(manifestBytes).digest("hex") !== ECHO_WORKFLOW_MANIFEST_SHA256) throw new EchoWorkflowResourceError("发行规则清单不属于当前已核验版本");
      const manifest = JSON.parse(manifestBytes.toString("utf8")) as { version: number; adapter: string; entries: { path: string; sha256: string; bytes: number }[] };
      if (manifest.version !== 1 || manifest.adapter !== "portable-v1" || !Array.isArray(manifest.entries) || manifest.entries.length !== ECHO_WORKFLOW_SOURCE_FILES.length || new Set(manifest.entries.map(e => e.path)).size !== ECHO_WORKFLOW_SOURCE_FILES.length || manifest.entries.some(e => !ECHO_WORKFLOW_SOURCE_FILES.includes(e.path) || !/^[a-f0-9]{64}$/.test(e.sha256) || !Number.isSafeInteger(e.bytes) || e.bytes < 1 || e.bytes > 256 * 1024)) throw new EchoWorkflowResourceError("发行规则清单无效");
      const entry = manifest.entries.find(e => e.path === relative)!; const bytes = await this.bytes(relative);
      if (bytes.length !== entry.bytes || createHash("sha256").update(bytes).digest("hex") !== entry.sha256) throw new EchoWorkflowResourceError(`发行规则校验失败：${relative}`);
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return bytes;
    } catch (cause) {
      if (cause instanceof EchoWorkflowResourceError) throw cause;
      throw new EchoWorkflowResourceError(`发行规则缺失或无法读取：${relative}`);
    }
  }
  async verify(): Promise<void> {
    const found: string[] = [];
    const walk = async (directory: string): Promise<void> => {
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        const target = path.join(directory, entry.name);
        if (entry.isDirectory()) await walk(target);
        else found.push(path.relative(this.root, target).split(path.sep).join("/"));
      }
    };
    try { await walk(this.root); }
    catch { throw new EchoWorkflowResourceError("发行规则目录缺失或无法读取"); }
    if (JSON.stringify(found.sort()) !== JSON.stringify([...ECHO_WORKFLOW_SOURCE_FILES, "manifest.json"].sort())) throw new EchoWorkflowResourceError("发行规则目录与固定清单不一致");
    for (const relative of ECHO_WORKFLOW_SOURCE_FILES) await this.read(relative);
  }
}
