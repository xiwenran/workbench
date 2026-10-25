import fs from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import type { HostTaskFact } from "./execution-evidence-audit.js";
import type { CodexTurn } from "./conversation-types.js";

export type EchoAuditState = "passed" | "attention" | "unavailable";
export interface EchoSyncAudit {
  threadId: string; turnId: string; checkedAt: string; state: EchoAuditState;
  hostTasks?: HostTaskFact[];
  checks: { id: string; state: EchoAuditState; detail: string }[];
}
export interface EchoSyncSources { kernelConsistent: boolean; ruleSourceChanged: boolean; hookSourceChanged: boolean; matrix?: { targetCheck?: import("./echo-knowledge-target-check.js").EchoKnowledgeTargetCheck; state: "passed" | "attention"; checkedRules: number; issues: string[]; relationshipChecks?: { state: "passed" | "attention" }[]; routeConfig?: { state: "passed" | "attention"; mappings: number; targetVerification: "not_checked" }; engineeringChecks?: { state: "passed" | "attention" }[]; workflowChecks?: { state: "passed" | "attention" }[]; policyChecks?: { state: "passed" | "attention" }[]; registryConfig?: { missingPointers: number; unverifiedReferences: number; checks: { state: "passed" | "attention" }[] } } }
export function describeEchoTargetCheck(check: import("./echo-knowledge-target-check.js").EchoKnowledgeTargetCheck): string {
  if (check.reason === "no_authorized_targets") return "同步映射与当前允许目录没有交集，未读取目标区块";
  if (check.state === "passed" || check.state === "partial") return `已核验 ${check.checked} 个目标区块结构；${check.unauthorized} 个区块不在当前授权内。结构核验不代表正文语义一致或已同步`;
  const reasons: Record<string, string> = { invalid_map: "映射配置未通过", connection_disabled: "知识库未连接或未启用", connection_unavailable: "知识库连接不可用", root_mismatch: "映射库根与连接库根不一致", mapping_source_changed: "核验期间映射来源变化，结果已失效", target_changed: "核验期间目标页面变化，结果已失效", connection_or_target_changed: "核验期间连接或页面变化，结果已失效", target_structure_failed: "目标区块缺失、重复或不可读取" };
  return `${reasons[check.reason] ?? "目标区块未核实"}；已读取 ${check.checked} 个区块，${check.unauthorized} 个区块未授权`;
}
const rulePath = (value: string) => /(?:^|[\\/])(?:CLAUDE\.md|AGENTS\.md|SKILL\.md|rule-sync-matrix\.yml)(?:[\s'";]|$)|(?:^|[\\/])(?:scripts[\\/](?:codex|shared)|\.codex[\\/]hooks\.json)(?:[\\/\s'";]|$)/.test(value);
const obsidianPath = (value: string) => /(?:^|[\\/])Obsidian[\\/]PersonalWiki(?:[\\/]|$)/.test(value);

/** 工作台自己的收尾审计：只读实际回合与来源，只保存核对结果，不执行同步或代写知识页。 */
export class EchoSyncAuditService {
  private file: string;
  private queue: Promise<unknown> = Promise.resolve();
  private records = new Map<string, EchoSyncAudit>();
  private loaded = false;
  constructor(appDataDir: string) {
    if (!path.isAbsolute(appDataDir) || path.normalize(appDataDir) !== appDataDir) throw new Error("同步审计数据目录无法确认");
    this.file = path.join(appDataDir, "echo-sync-audits.json");
  }
  private async safe(missing = false) {
    let current = path.parse(this.file).root;
    for (const part of this.file.slice(current.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      try { if ((await fs.lstat(current)).isSymbolicLink()) throw new Error("同步审计路径包含重定向"); }
      catch (error) { if (missing && (error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    }
  }
  private async load() {
    if (this.loaded) return;
    try {
      await this.safe();
      const handle = await fs.open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await handle.stat(); if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error("同步审计记录类型或大小不支持");
        const rows: unknown = JSON.parse(await handle.readFile("utf8"));
        if (!Array.isArray(rows) || rows.length > 64) throw new Error("同步审计记录结构无效");
        for (const row of rows) {
          if (!row || Object.keys(row).filter(key => key !== "hostTasks").sort().join(",") !== "checkedAt,checks,state,threadId,turnId" || typeof row.threadId !== "string" || row.threadId.length > 256 || typeof row.turnId !== "string" || row.turnId.length > 256 || typeof row.checkedAt !== "string" || !["passed", "attention", "unavailable"].includes(row.state) || !Array.isArray(row.checks) || row.checks.length > 10 || row.checks.some((check: any) => !check || Object.keys(check).sort().join(",") !== "detail,id,state" || typeof check.id !== "string" || check.id.length > 128 || typeof check.detail !== "string" || check.detail.length > 2000 || !["passed", "attention", "unavailable"].includes(check.state))) throw new Error("同步审计记录损坏");
          if (row.hostTasks !== undefined && (!Array.isArray(row.hostTasks) || row.hostTasks.length > 20 || row.hostTasks.some((fact: HostTaskFact) => !fact || typeof fact.taskId !== "string" || typeof fact.parentThreadId !== "string" || typeof fact.parentTurnId !== "string" || !Array.isArray(fact.native) || fact.native.length > 32 || !Array.isArray(fact.missing) || !Array.isArray(fact.reportItemIds)))) throw new Error("宿主任务审计记录损坏");
          this.records.set(row.threadId, row);
        }
      } finally { await handle.close(); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    this.loaded = true;
  }
  async read(threadId: string): Promise<EchoSyncAudit | null> {
    await this.queue; await this.load(); const record = this.records.get(threadId);
    return record ? structuredClone(record) : null;
  }
  async audit(threadId: string, input: CodexTurn | (() => Promise<CodexTurn>), source: () => Promise<EchoSyncSources>): Promise<EchoSyncAudit> {
    const operation = this.queue.then(async () => {
      await this.load();
      const turn = typeof input === "function" ? await input() : input;
      const previous = this.records.get(threadId); if (previous?.turnId === turn.id) return structuredClone(previous);
      if (!threadId || !turn.id || turn.status !== "completed") throw new Error("同步审计只接受已完成的实际回合");
      const checks: EchoSyncAudit["checks"] = [];
      try {
        const actual = await source();
        checks.push({ id: "common-kernel", state: actual.kernelConsistent ? "passed" : "attention", detail: actual.kernelConsistent ? "双端通用约定一致" : "双端通用约定存在差异" });
        checks.push({ id: "fixed-sources", state: actual.ruleSourceChanged || actual.hookSourceChanged ? "attention" : "passed", detail: actual.ruleSourceChanged || actual.hookSourceChanged ? "规则或检查来源变化，当前会话继续保留已绑定版本" : "规则与检查来源保持已选版本" });
        if (actual.matrix) checks.push({ id: "matrix-validation", state: actual.matrix.state, detail: actual.matrix.state === "passed" ? `矩阵声明的 ${actual.matrix.checkedRules} 项验证${actual.matrix.relationshipChecks ? `与 ${actual.matrix.relationshipChecks.length} 项机制引用核对` : ""}通过` : "规则引用、矩阵或映射配置存在差异，请在设置中核对来源" });
        if (actual.matrix?.routeConfig) {
          const target = actual.matrix.targetCheck;
          checks.push({ id: "knowledge-route-config", state: target ? target.state === "passed" ? "passed" : target.state === "unavailable" ? "unavailable" : "attention" : actual.matrix.routeConfig.state,
            detail: target ? describeEchoTargetCheck(target) : actual.matrix.routeConfig.state === "passed" ? `${actual.matrix.routeConfig.mappings} 条知识库映射配置核对通过；目标正文与同步区未核验` : "知识库映射配置存在差异；目标正文与同步区未核验" });
        }
        if (actual.matrix?.engineeringChecks) {
          const groups = actual.matrix.engineeringChecks;
          checks.push({ id: "engineering-registration", state: groups.some(check => check.state === "attention") ? "attention" : "passed", detail: `工程来源注册核对 ${groups.filter(check => check.state === "passed").length}／${groups.length} 项通过；来源注册不代表工作台执行检查已触发` });
        }
        if (actual.matrix?.workflowChecks) {
          const groups = actual.matrix.workflowChecks;
          checks.push({ id: "workflow-relations", state: groups.some(check => check.state === "attention") ? "attention" : "passed", detail: `流程关系核对 ${groups.filter(check => check.state === "passed").length}／${groups.length} 项通过；不代表全部执行流程已验收` });
        }
        if (actual.matrix?.policyChecks) {
          const groups = actual.matrix.policyChecks;
          checks.push({ id: "policy-boundaries", state: groups.some(check => check.state === "attention") ? "attention" : "passed", detail: `规则边界核对 ${groups.filter(check => check.state === "passed").length}／${groups.length} 项通过；仅核对来源声明，不授予模型或知识库写入权限` });
        }
        if (actual.matrix?.registryConfig) {
          const registry = actual.matrix.registryConfig;
          checks.push({ id: "source-registries", state: registry.checks.some(check => check.state === "attention") ? "attention" : "passed", detail: `来源登记核对 ${registry.checks.filter(check => check.state === "passed").length}／${registry.checks.length} 项通过；${registry.missingPointers} 个章节声明未定位，${registry.unverifiedReferences} 个范围外引用未核验` });
        }
      } catch { checks.push({ id: "fixed-sources", state: "unavailable", detail: "规则或检查来源不可核对，请在设置中检查来源" }); }
      let ruleWrite = false, wikiWrite = false;
      for (const item of turn.items ?? []) {
        if (item.type === "fileChange" && item.status === "completed" && Array.isArray(item.changes)) {
          for (const change of item.changes as { path?: unknown }[]) if (typeof change.path === "string") { ruleWrite ||= rulePath(change.path); wikiWrite ||= obsidianPath(change.path); }
        }
        if (item.type === "commandExecution" && item.exitCode === 0 && typeof item.command === "string") {
          const capture = /capture\.py['"]?\s+(?:write|create|init-project)\b/.test(item.command) && /(?:^|\s)--confirm(?:[\s'";]|$)/.test(item.command);
          if (capture || /(?:(?:^|\s)(?:tee|cp|mv)\s|(?:^|[^<])>>?\s|write_(?:text|bytes)\(|writeFile|sed\s+-i)/.test(item.command)) {
            ruleWrite ||= rulePath(item.command); wikiWrite ||= capture || obsidianPath(item.command);
          }
        }
      }
      if (ruleWrite || wikiWrite) {
        const finals = (turn.items ?? []).filter(item => item.type === "agentMessage" && item.phase === "final_answer");
        const text = finals.map(item => typeof item.text === "string" ? item.text : "").join("\n");
        const wikiReported = /Obsidian[^\n]*(?:已同步|已更新|已写入|映射缺失|不涉及|未完成|未同步|未写入|无需同步|手动|无安全落点|待确认)/i.test(text);
        const gitReported = /(?:GitHub|Git\b|推送|提交)[^\n]*(?:已|未|不涉及|无需|失败)/i.test(text);
        checks.push({ id: "write-closeout", state: wikiReported && gitReported ? "passed" : "attention", detail: wikiReported && gitReported ? "工具写入记录已报告 Obsidian 与 Git 状态" : "工具记录涉及规则或知识写入，回复需说明 Obsidian 与 Git 状态" });
      }
      const hostTasks = (turn.items ?? []).filter(item => item.type === "hostTask").map(item => item.executionFact as HostTaskFact | undefined);
      if (hostTasks.length) checks.push({ id: "host-execution", state: hostTasks.some(fact => !fact || fact.missing.length) ? "attention" : "passed", detail: `已关联 ${hostTasks.length} 项宿主任务的父子回合、合同输入、实际执行与原生回报；${hostTasks.filter(fact => !fact || fact.missing.length).length} 项存在缺失。执行终态与 AI 回复不代表业务结果已验收` });
      const state: EchoAuditState = checks.some(check => check.state === "attention") ? "attention" : checks.some(check => check.state === "unavailable") ? "unavailable" : "passed";
      const result: EchoSyncAudit = { threadId, turnId: turn.id, state, checks, checkedAt: new Date().toISOString(), ...(hostTasks.length ? { hostTasks: hostTasks.filter((fact): fact is HostTaskFact => !!fact) } : {}) };
      const next = new Map(this.records); next.delete(threadId); next.set(threadId, result);
      while (next.size > 64) next.delete(next.keys().next().value!);
      await this.safe(true);
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const existing = await fs.lstat(this.file).catch(error => { if (error.code === "ENOENT") return null; throw error; });
      if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error("同步审计目标包含重定向或硬链接");
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      let content = JSON.stringify([...next.values()], null, 2);
      while (Buffer.byteLength(content) > 1024 * 1024 && next.size > 1) { next.delete(next.keys().next().value!); content = JSON.stringify([...next.values()], null, 2); }
      if (Buffer.byteLength(content) > 1024 * 1024) throw new Error("同步审计摘要超过存储上限，未保存");
      await fs.writeFile(temporary, content, { mode: 0o600, flag: "wx" });
      await fs.rename(temporary, this.file);
      await this.safe();
      const verify = await fs.open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { if (await verify.readFile("utf8") !== content) throw new Error("同步审计写后读回不一致"); }
      finally { await verify.close(); }
      this.records = next;
      return structuredClone(result);
    });
    this.queue = operation.then(() => {}, () => {});
    return operation;
  }
}
