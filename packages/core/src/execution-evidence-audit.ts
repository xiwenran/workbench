import fs from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import type { CollaborationTask, CodexTurn } from "./conversation-types.js";
import { collaborationHash } from "./conversation-collaboration-store.js";

export interface EvidenceFile { ref: string; state: "verified" | "unverified"; sha256?: string; bytes?: number; reason?: string }
export interface NativeExecutionFact {
  itemId: string; type: string; status?: string; exitCode?: number; sourceSha256: string; paths?: string[];
}
export interface ExecutionEvidenceAudit {
  version: 1; checkedAt: string;
  binding: { taskId: string; generation: number; turnId?: string; contractHash: string; goalSha256: string; inputRefsSha256: string; executionSha256: string };
  environmentSha256?: string; toolsSha256: string; native: NativeExecutionFact[];
  inputs: EvidenceFile[]; results: EvidenceFile[]; manualRefs: string[];
  reuse: { state: "applicable" | "invalidated" | "unverified"; reasons: string[] };
}
export interface HostTaskFact {
  taskId: string; generation: 1; requestId: string; parentThreadId: string; parentTurnId: string; childThreadId?: string; turnId?: string;
  contractSha256?: string; context?: { model: string; effort: string }; status: string;
  native: NativeExecutionFact[]; reportItemIds: string[]; missing: string[];
}
const secret = (p: string) => p.split(/[\\/]/).some(v => /^\.env|^\.(?:git|ssh|codex|claude|agents)$|credentials|secrets|\.(?:key|pem)$/i.test(v));
const within = (root: string, p: string) => p !== root && !path.relative(root, p).startsWith(`..${path.sep}`) && path.relative(root, p) !== ".." && !path.isAbsolute(path.relative(root, p));
const terminal = (turn: CodexTurn) => ["completed", "failed", "interrupted", "cancelled"].includes(turn.status);
export function nativeExecutionFacts(turn: CodexTurn): NativeExecutionFact[] {
  return (turn.items ?? []).filter(i => typeof i.id === "string" && ["commandExecution", "fileChange", "dynamicToolCall", "agentMessage"].includes(i.type)).slice(0, 32).map(i => ({
    itemId: String(i.id).slice(0, 256), type: i.type, ...(typeof i.status === "string" ? { status: i.status.slice(0, 100) } : {}),
    ...(typeof i.exitCode === "number" ? { exitCode: i.exitCode } : {}),
    sourceSha256: collaborationHash(i.type === "agentMessage" ? { phase: i.phase, text: i.text } : i.type === "commandExecution" ? { command: i.command, exitCode: i.exitCode } : i.type === "dynamicToolCall" ? { tool: i.tool, arguments: i.arguments, success: i.success } : { changes: i.changes, status: i.status }),
    ...(i.type === "fileChange" && Array.isArray(i.changes) ? { paths: i.changes.flatMap((v: any) => typeof v?.path === "string" && !secret(v.path) ? [v.path.slice(0, 256)] : []).slice(0, 3) } : {})
  }));
}
/** Only explicit contract files are read. URLs and prose remain human/native-report evidence. */
async function fingerprintFile(root: string, ref: string, allowed: string[]): Promise<EvidenceFile> {
  const fail = (reason: string): EvidenceFile => ({ ref, state: "unverified", reason });
  if (!path.isAbsolute(ref) || path.normalize(ref) !== ref || secret(ref) || !within(root, ref) || !allowed.includes(ref)) return fail("不在已授权普通文件范围");
  try {
    if (await fs.realpath(root) !== root) return fail("执行目录发生重定向");
    let current = root;
    for (const part of path.relative(root, ref).split(path.sep)) {
      current = path.join(current, part);
      if ((await fs.lstat(current)).isSymbolicLink()) return fail("路径包含链接");
    }
    const handle = await fs.open(ref, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size > 8 * 1024 * 1024) return fail("文件类型、链接数或大小不支持核验");
      const bytes = Buffer.alloc(before.size + 1);
      let count = 0;
      while (count < bytes.length) { const read = await handle.read(bytes, count, bytes.length - count, count); if (!read.bytesRead) break; count += read.bytesRead; }
      if (count !== before.size) return fail("核验期间文件大小变化");
      const sha256 = createHash("sha256").update(bytes.subarray(0, count)).digest("hex");
      const after = await handle.stat(), visible = await fs.lstat(ref);
      if (before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || visible.ino !== after.ino || visible.dev !== after.dev || visible.isSymbolicLink() || visible.nlink !== 1 || await fs.realpath(ref) !== ref) return fail("核验期间文件变化");
      return { ref, state: "verified", sha256, bytes: after.size };
    } finally { await handle.close(); }
  } catch (error) { return fail((error as NodeJS.ErrnoException).code === "ENOENT" ? "文件不存在" : "文件无法安全读取"); }
}
function binding(task: CollaborationTask): ExecutionEvidenceAudit["binding"] {
  return { taskId: task.taskId, generation: task.generation, turnId: task.currentTurnId, contractHash: collaborationHash(task.contract), goalSha256: collaborationHash(task.contract.goal), inputRefsSha256: collaborationHash(task.contract.references), executionSha256: collaborationHash({ model: task.execution?.model, effort: task.execution?.effort, provider: task.execution?.provider ?? "openai" }) };
}
export async function auditExecutionEvidence(task: CollaborationTask, refs: string[], turn: CodexTurn, environment?: string): Promise<ExecutionEvidenceAudit> {
  const inputs: EvidenceFile[] = [], results: EvidenceFile[] = [], manualRefs: string[] = [];
  for (const ref of task.contract.references) {
    if (path.isAbsolute(ref)) inputs.push(await fingerprintFile(task.cwd, ref, task.contract.references));
    else manualRefs.push(ref);
  }
  for (const ref of refs) {
    if (path.isAbsolute(ref)) results.push(await fingerprintFile(task.cwd, ref, [...task.contract.resultLocations, ...task.contract.writableFiles]));
    else manualRefs.push(ref);
  }
  const native = nativeExecutionFacts(turn), reasons: string[] = [];
  if (turn.id !== task.currentTurnId || !terminal(turn) || !task.execution?.verified) reasons.push("实际回合与执行身份未核实");
  if (task.contractHash !== collaborationHash(task.contract)) reasons.push("合同摘要不一致");
  if (!environment) reasons.push("工具与执行环境的稳定依据未建立");
  if ((turn.items ?? []).length > 32) reasons.push("原生执行摘要已限量，工具适用条件未完整核实");
  if (manualRefs.length) reasons.push("含文字或网址依据，保留人工核对，不推断文件或业务效果");
  if ([...inputs, ...results].some(f => f.state !== "verified")) reasons.push("部分文件未安全核实");
  if (!results.length) reasons.push("没有已核实的结果文件");
  return { version: 1, checkedAt: new Date().toISOString(), binding: binding(task), ...(environment ? { environmentSha256: collaborationHash(environment) } : {}), toolsSha256: collaborationHash(native.filter(n => n.type !== "agentMessage")), native, inputs, results, manualRefs,
    reuse: { state: reasons.length ? "unverified" : "applicable", reasons } };
}
export async function revalidateExecutionEvidence(task: CollaborationTask, audit: ExecutionEvidenceAudit, environment?: string, observedToolsSha256?: string): Promise<ExecutionEvidenceAudit["reuse"]> {
  const reasons: string[] = [];
  if (collaborationHash(audit.binding) !== collaborationHash(binding(task))) reasons.push("合同、目标、输入引用或轮次已变化");
  if (audit.environmentSha256 && (!environment || audit.environmentSha256 !== collaborationHash(environment))) reasons.push("工具或执行环境依据变化或未核实");
  if (observedToolsSha256 !== undefined && observedToolsSha256 !== audit.toolsSha256) reasons.push("原生工具执行来源变化");
  for (const old of [...audit.inputs, ...audit.results]) {
    if (old.state !== "verified") continue;
    const current = await fingerprintFile(task.cwd, old.ref, audit.inputs.includes(old) ? task.contract.references : [...task.contract.resultLocations, ...task.contract.writableFiles]);
    if (old.state !== "verified" || current.state !== "verified" || old.sha256 !== current.sha256 || old.bytes !== current.bytes) reasons.push(`文件内容或可读取条件变化：${old.ref}`);
  }
  if (reasons.length) return { state: "invalidated", reasons };
  return audit.reuse;
}
export function hostTaskFact(input: Omit<HostTaskFact, "native" | "reportItemIds" | "missing" | "contractSha256">, child: CodexTurn | undefined, parent: CodexTurn): HostTaskFact {
  const reportItemIds = (parent.items ?? []).filter(i => {
    if (i.type !== "dynamicToolCall" || i.tool !== "tuyan_read_task" || i.success !== true || typeof i.id !== "string") return false;
    let args = i.arguments;
    if (typeof args === "string") { try { args = JSON.parse(args); } catch { return false; } }
    if (!args || typeof args !== "object" || (args as { taskId?: string }).taskId !== input.taskId || !Array.isArray(i.contentItems)) return false;
    return i.contentItems.some((content: any) => {
      if (typeof content?.text !== "string") return false;
      try { const result = JSON.parse(content.text); return result.task?.id === input.taskId && result.task?.parentThreadId === input.parentThreadId && result.task?.parentTurnId === input.parentTurnId && result.task?.turnId === input.turnId && result.childThreadId === input.childThreadId; } catch { return false; }
    });
  }).map(i => String(i.id));
  const contractItems = (child?.items ?? []).filter(i => i.type === "userMessage");
  const missing: string[] = [];
  if (parent.id !== input.parentTurnId) missing.push("父回合身份不一致");
  if (!child || child.id !== input.turnId) missing.push("子回合未读回");
  if (!input.context) missing.push("实际 turn_context 未核实");
  if (!contractItems.length) missing.push("原生合同输入未核实");
  if (child && !terminal(child)) missing.push("子回合尚未结束");
  if ((child?.items ?? []).length > 32) missing.push("原生执行摘要已限量");
  if (!reportItemIds.length) missing.push("父回合缺少对应的原生读取回报");
  return { ...input, ...(contractItems.length ? { contractSha256: collaborationHash(contractItems) } : {}), native: child ? nativeExecutionFacts(child) : [], reportItemIds, missing };
}
