import fs from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { auditEchoMatrix } from "./echo-matrix-audit.js";
import { checkEchoKnowledgeTargets } from "./echo-knowledge-target-check.js";
import type { KnowledgeLibrary } from "./knowledge-library.js";
import type { KnowledgeCurrentReader } from "./knowledge-current-reader.js";

export type EchoRuleScope = "common-kernel" | "codex-rules";
export type EchoBinding =
  | { sha256: string; adapterVersion: 1; scope: "common-kernel" }
  | { sha256: string; adapterVersion: 2 | 3; scope: "codex-rules" };
export interface EchoRulePackageMetadata {
  adapterVersion: 1; sourcePath: string; sha256: string; bytes: number; readAt: string;
  scope: "common-kernel";
  sections: { commonKernel: { startByte: number; endByte: number }; desktopMechanism: { startByte: number; endByte: number } };
}
export interface EchoRulePackage extends EchoRulePackageMetadata { content: string; commonKernel: string }
export interface EchoRuleStatus { enabled: boolean; sourcePath: string; snapshot: EchoRulePackageMetadata | null; scope?: EchoRuleScope; error?: string }
export interface EchoRuleSourceCheck { sourcePath: string; sha256: string; bytes: number; changed: boolean; snapshotSha256: string | null }
export interface EchoRuleSynchronization { consistent: boolean; codexSha256: string; claudeSha256: string; commonKernelSha256: string }
export class EchoRulePackageError extends Error {}
const MAX_BYTES = 256 * 1024;
const PREFIX = "工作台运行环境仅提供实际引擎工具；本版本包只加载通用核。桌面专属 UI、接单与 Hook 不代表工作台能力；项目 AGENTS 仍由引擎原生读取。\n\n";
const CODEX_RULES_PREFIX = "以下为固定版本的完整 Echo Codex 规则，包括通用核与 Codex 端机制层。工作台使用独立内置引擎与会话目录；项目 AGENTS 仍由引擎原生读取。\n\n";
const CODEX_RULES_ENVIRONMENT = `\n\n# 工作台执行环境说明（适配版本 2）

以上规则条文完整保留，执行时依据当前引擎实际公布的工具与已加载 Skill。命令、文件操作、任务内子代理使用本会话真实工具；Codex 桌面 UI、独立桌面任务及跨端桥工具只有在本会话实际提供时才可调用。缺失工具或依赖时明确说明，不虚构调用、不把任务内子代理冒充独立桌面任务。

需要现行事项时先按 Echo read-current 入口取得当前索引，再定点读明确事项。工作流程先读取实际 Skill 及其必要引用；技能发现或规则加载不代表依赖可用、流程完成或 Hook 覆盖。

Obsidian 写入由用户在消息中明确提出。按原捕获流程确定分类、关联、目标与预览，取得相应授权后执行受控写入并读回；不因普通回复、项目变化或收尾自动写入。已有同范围授权按原规则持续有效。

电脑 Codex 会话、插件和运行状态与工作台隔离；只有用户主动导入的副本进入工作台。微信桥只有实际连接并绑定当前工作台会话后才构成入口，未连接时不得声称可收发。额度与本地用量分别依据真实来源。

操作检查以实际绑定的 Hook 包与本次触发结果为准；审计、提醒、注册和配置不等于机械拦截。安全边界、范围核对与最终验收仍须按规则执行。
`;
const CODEX_RULES_LANGUAGE = "\n\n面向用户的回复、进度和公开思考摘要默认使用简体中文；代码、命令、文件名、URL 与专有名词保持原样。\n";
type RuleSettings = { enabled: boolean; snapshotSha256: string | null; ruleScope?: "codex-rules" };
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function fail(message: string): never { throw new EchoRulePackageError(message); }
function sections(content: string): EchoRulePackageMetadata["sections"] {
  const first = "# 一、通用核（双端共用）";
  const second = "# 二、Codex 端机制层";
  const lines = content.split(/(?<=\n)/);
  let offset = 0; const starts: number[] = []; const ends: number[] = [];
  for (const line of lines) {
    const title = line.replace(/\r?\n$/, "");
    if (title === first) starts.push(offset);
    if (title === second) ends.push(offset);
    offset += Buffer.byteLength(line);
  }
  if (starts.length !== 1 || ends.length !== 1 || starts[0]! >= ends[0]!) fail("Echo 来源章节无法识别，请保留已知通用核与 Codex 端机制层标题");
  return { commonKernel: { startByte: starts[0]!, endByte: ends[0]! }, desktopMechanism: { startByte: ends[0]!, endByte: Buffer.byteLength(content) } };
}
function metadata(pack: EchoRulePackage): EchoRulePackageMetadata {
  const { content: _content, commonKernel: _kernel, ...info } = pack; return info;
}

/** 固定 Echo 来源仅显式读取；运行指令始终来自已验证的不可变版本包。 */
export class EchoRulePackageManager {
  readonly sourcePath: string;
  #root: string; #packages: string; #settings: string;
  #queue: Promise<unknown> = Promise.resolve();
  #initializationError: Error | null = null;
  constructor(appDataDir: string, home = os.homedir()) {
    this.#root = path.join(home, "Echo");
    this.sourcePath = path.join(this.#root, "config", "AGENTS.md");
    this.#packages = path.join(appDataDir, "echo-rule-packages");
    this.#settings = path.join(appDataDir, "echo-rule-settings.json");
  }
  async #state(): Promise<RuleSettings> {
    let value: unknown;
    try { value = JSON.parse(await fs.readFile(this.#settings, "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { enabled: false, snapshotSha256: null }; fail("Echo 配置损坏，无法确认已选版本"); }
    const state = value as Record<string, unknown>;
    if (!state || typeof state.enabled !== "boolean" || !(state.snapshotSha256 === null || typeof state.snapshotSha256 === "string" && /^[a-f0-9]{64}$/.test(state.snapshotSha256)) || !(state.ruleScope === undefined || state.ruleScope === "codex-rules")) fail("Echo 配置损坏，无法确认已选版本");
    return state as RuleSettings;
  }
  async #writeState(state: RuleSettings) {
    await fs.mkdir(path.dirname(this.#settings), { recursive: true });
    const temp = `${this.#settings}.${randomUUID()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(state), { mode: 0o600 }); await fs.rename(temp, this.#settings);
  }
  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(operation); this.#queue = result.catch(() => {}); return result;
  }
  async #readSourceBytes(name: "AGENTS.md" | "CLAUDE.md" = "AGENTS.md"): Promise<Buffer> {
    const sourcePath = path.join(this.#root, "config", name);
    try {
      const root = await fs.realpath(this.#root); const real = await fs.realpath(sourcePath);
      if (real !== path.join(root, "config", name)) fail("Echo 来源路径越过固定目录边界");
      const file = await fs.open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const before = await file.stat();
        if (!before.isFile() || before.size > MAX_BYTES) fail("Echo 来源必须是 256 KiB 以内的普通文件");
        const bytes = await file.readFile(); const after = await file.stat(); const current = await fs.lstat(sourcePath);
        if (bytes.length > MAX_BYTES || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || current.ino !== after.ino || current.dev !== after.dev || !current.isFile()) fail("Echo 来源读取期间发生变化，请重新读取");
        if (await fs.realpath(sourcePath) !== real) fail("Echo 来源读取期间路径发生变化");
        return bytes;
      } finally { await file.close(); }
    } catch (error) { if (error instanceof EchoRulePackageError) throw error; fail("无法读取固定 Echo 来源，请检查文件与访问权限"); }
  }
  async readPackage(hash: string): Promise<EchoRulePackage> {
    if (!/^[a-f0-9]{64}$/.test(hash)) fail("Echo 版本标识无效");
    try {
      const filename = path.join(this.#packages, `${hash}.json`);
      const file = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
      let raw: string;
      try { const stat = await file.stat(); if (!stat.isFile() || stat.size > MAX_BYTES * 8) fail("Echo 版本包损坏"); raw = await file.readFile("utf8"); } finally { await file.close(); }
      const pack = JSON.parse(raw) as EchoRulePackage;
      if (pack.adapterVersion !== 1 || pack.scope !== "common-kernel" || pack.sourcePath !== this.sourcePath || pack.sha256 !== hash || typeof pack.content !== "string" || typeof pack.readAt !== "string") fail("Echo 版本包损坏");
      const bytes = Buffer.from(pack.content);
      const expected = sections(pack.content);
      if (bytes.length > MAX_BYTES || sha(bytes) !== hash || pack.bytes !== bytes.length || JSON.stringify(pack.sections) !== JSON.stringify(expected) || pack.commonKernel !== bytes.subarray(expected.commonKernel.startByte, expected.commonKernel.endByte).toString("utf8")) fail("Echo 版本包校验失败");
      return pack;
    } catch (error) { if (error instanceof EchoRulePackageError) throw error; fail("Echo 版本包缺失或损坏，请显式重新读取来源"); }
  }
  async status(): Promise<EchoRuleStatus> {
    let enabled = false;
    try {
      if (this.#initializationError) throw this.#initializationError;
      const state = await this.#state();
      enabled = state.enabled;
      return { enabled: state.enabled, sourcePath: this.sourcePath, scope: state.ruleScope ?? "common-kernel", snapshot: state.snapshotSha256 ? metadata(await this.readPackage(state.snapshotSha256)) : null };
    } catch (error) {
      return { enabled, sourcePath: this.sourcePath, snapshot: null, error: (error as Error).message };
    }
  }
  readSource(scope: EchoRuleScope = "common-kernel"): Promise<EchoRuleStatus> { return this.#serialize(() => this.#prepareSource(scope)); }
  async #prepareSource(scope: EchoRuleScope, enable = false): Promise<EchoRuleStatus> {
    if (scope !== "common-kernel" && scope !== "codex-rules") fail("Echo 加载范围无效");
    const bytes = await this.#readSourceBytes(); const content = bytes.toString("utf8");
    if (!Buffer.from(content).equals(bytes)) fail("Echo 来源不是有效 UTF-8 文本");
    const boundaries = sections(content); const hash = sha(bytes);
    const pack: EchoRulePackage = { adapterVersion: 1, scope: "common-kernel", sourcePath: this.sourcePath, sha256: hash, bytes: bytes.length, readAt: new Date().toISOString(), sections: boundaries, content, commonKernel: bytes.subarray(boundaries.commonKernel.startByte, boundaries.commonKernel.endByte).toString("utf8") };
    await fs.mkdir(this.#packages, { recursive: true });
    try { await fs.writeFile(path.join(this.#packages, `${hash}.json`), JSON.stringify(pack), { flag: "wx", mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; await this.readPackage(hash); }
    const state = await this.#state(); await this.#writeState({ enabled: enable || state.enabled, snapshotSha256: hash, ...(scope === "codex-rules" ? { ruleScope: scope } : {}) }); return this.status();
  }
  ensureDefault(): Promise<EchoRuleStatus> { return this.#serialize(async () => {
    this.#initializationError = null;
    try {
      let exists = true;
      try { await fs.stat(this.#settings); } catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") exists = false; else throw cause; }
      if (!exists) return await this.#prepareSource("codex-rules", true);
      const state = await this.#state();
      // 同一不可变快照扩为完整 Codex 规则；已关闭配置和旧会话绑定不变。
      if (state.enabled && state.snapshotSha256 && state.ruleScope !== "codex-rules") {
        await this.readPackage(state.snapshotSha256);
        await this.#writeState({ ...state, ruleScope: "codex-rules" });
      }
      const result = await this.status(); if (result.error) throw new Error(result.error); return result;
    } catch (cause) { this.#initializationError = cause instanceof Error ? cause : new Error(String(cause)); throw this.#initializationError; }
  }); }
  async checkSource(): Promise<EchoRuleSourceCheck> {
    const bytes = await this.#readSourceBytes(); const state = await this.#state(); const hash = sha(bytes);
    return { sourcePath: this.sourcePath, sha256: hash, bytes: bytes.length, changed: hash !== state.snapshotSha256, snapshotSha256: state.snapshotSha256 };
  }
  async checkSynchronization(): Promise<EchoRuleSynchronization> {
    const [codex, claude] = await Promise.all([this.#readSourceBytes(), this.#readSourceBytes("CLAUDE.md")]);
    const kernel = (bytes: Buffer, second: string) => {
      const content = bytes.toString("utf8");
      if (!Buffer.from(content).equals(bytes)) fail("Echo 来源不是有效 UTF-8 文本");
      const start = "# 一、通用核（双端共用）";
      const lines = content.split(/(?<=\n)/); let offset = 0; let first = -1; let end = -1;
      for (const line of lines) {
        const title = line.replace(/\r?\n$/, "");
        if (title === start) { if (first !== -1) fail("双端通用核标题重复"); first = offset; }
        if (title === second) { if (end !== -1) fail("双端机制层标题重复"); end = offset; }
        offset += Buffer.byteLength(line);
      }
      if (first < 0 || end <= first) fail("双端通用核章节无法确认");
      return bytes.subarray(first, end);
    };
    const codexKernel = kernel(codex, "# 二、Codex 端机制层"), claudeKernel = kernel(claude, "# 二、Claude 端机制层");
    // 核对过程中任一来源变化都不返回一致结论。
    const [afterCodex, afterClaude] = await Promise.all([this.#readSourceBytes(), this.#readSourceBytes("CLAUDE.md")]);
    if (!afterCodex.equals(codex) || !afterClaude.equals(claude)) fail("双端规则核对期间来源变化");
    return { consistent: codexKernel.equals(claudeKernel), codexSha256: sha(codex), claudeSha256: sha(claude), commonKernelSha256: sha(codexKernel) };
  }
  async checkMatrix(targets?: { library: KnowledgeLibrary; reader: KnowledgeCurrentReader }) {
    try {
      const matrix = await auditEchoMatrix(this.#root);
      if (targets) matrix.targetCheck = await checkEchoKnowledgeTargets(matrix, targets.library, targets.reader, () => auditEchoMatrix(this.#root));
      return matrix;
    }
    catch (error) { fail(error instanceof Error ? error.message : "规则矩阵未核实"); }
  }
  setEnabled(enabled: boolean): Promise<EchoRuleStatus> { return this.#serialize(async () => {
    if (typeof enabled !== "boolean") fail("Echo 启用参数必须是布尔值");
    const state = await this.#state();
    if (enabled) { if (!state.snapshotSha256) fail("请先显式读取 Echo 来源"); await this.readPackage(state.snapshotSha256); }
    await this.#writeState({ ...state, enabled }); return this.status();
  }); }
  async instructionsForNew(): Promise<{ binding: EchoBinding; developerInstructions: string } | undefined> {
    if (this.#initializationError) throw this.#initializationError;
    const state = await this.#state(); if (!state.enabled) return undefined;
    if (!state.snapshotSha256) fail("已启用 Echo 但缺少版本包，拒绝创建无规则会话");
    return this.instructionsForBinding(state.ruleScope === "codex-rules"
      ? { sha256: state.snapshotSha256, adapterVersion: 3, scope: "codex-rules" }
      : { sha256: state.snapshotSha256, adapterVersion: 1, scope: "common-kernel" });
  }
  async instructionsForBinding(binding: EchoBinding) {
    if (!binding || !((binding.adapterVersion === 1 && binding.scope === "common-kernel") || ((binding.adapterVersion === 2 || binding.adapterVersion === 3) && binding.scope === "codex-rules"))) fail("会话 Echo 版本关联无效");
    const pack = await this.readPackage(binding.sha256);
    return { binding, developerInstructions: binding.scope === "codex-rules"
      ? CODEX_RULES_PREFIX + pack.content + CODEX_RULES_ENVIRONMENT + (binding.adapterVersion === 3 ? CODEX_RULES_LANGUAGE : "")
      : PREFIX + pack.commonKernel };
  }
}
