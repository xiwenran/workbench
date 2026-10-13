import { createHash } from "node:crypto";
import path from "node:path";
import type { EchoMatrixAudit } from "./echo-matrix-audit.js";
import { KnowledgeLibrary, KnowledgeLibraryError } from "./knowledge-library.js";
import type { KnowledgeCurrentReader } from "./knowledge-current-reader.js";

export interface EchoKnowledgeTargetCheck {
  state: "passed" | "partial" | "attention" | "unavailable";
  reason: string; authorized: number; unauthorized: number; checked: number;
  sourceFingerprint: string;
  targets: { article: string; zone: string; state: "passed" | "attention"; reason: string; pageSha256?: string; zoneSha256?: string; zoneBytes?: number }[];
}
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const fingerprint = (matrix: EchoMatrixAudit) => hash(JSON.stringify({ sources: matrix.sources, route: matrix.routeConfig }));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** 授权交集内只读区结构；摘要不含正文，也不代表同步或语义一致。 */
export async function checkEchoKnowledgeTargets(matrix: EchoMatrixAudit, library: KnowledgeLibrary,
  reader: Pick<KnowledgeCurrentReader, "read">, recheckMatrix: () => Promise<EchoMatrixAudit>): Promise<EchoKnowledgeTargetCheck> {
  const route = matrix.routeConfig;
  const result: EchoKnowledgeTargetCheck = { state: "unavailable", reason: "invalid_map", authorized: 0, unauthorized: route?.zones ?? 0, checked: 0, sourceFingerprint: fingerprint(matrix), targets: [] };
  if (!route || route.state !== "passed" || !route.root || !route.targets || route.targets.length !== route.zones) return result;
  const keys = new Set<string>();
  for (const target of route.targets) {
    if (!target || typeof target.article !== "string" || path.posix.normalize(target.article) !== target.article || target.article.startsWith("/") || target.article.includes("\\") || target.article.split("/").some(part => !part || part.startsWith(".")) || !target.article.toLowerCase().endsWith(".md") || typeof target.zone !== "string" || !target.zone.trim() || target.zone.length > 200 || /[\x00-\x1f\x7f]/.test(target.zone)) return result;
    const key = JSON.stringify([target.article, target.zone]); if (keys.has(key)) return result; keys.add(key);
  }
  let status: Awaited<ReturnType<KnowledgeLibrary["status"]>>;
  try { status = await library.status(); }
  catch { return { ...result, reason: "connection_unavailable" }; }
  const connection = status.connection;
  if (!connection?.enabled) return { ...result, reason: "connection_disabled" };
  if (!status.health.ok) return { ...result, reason: "connection_unavailable" };
  if (connection.root !== route.root) return { ...result, reason: "root_mismatch" };
  const allowed = route.targets.filter(target => connection.allowedDirectories.some(dir => dir === "." || target.article.startsWith(dir + "/")));
  result.authorized = allowed.length; result.unauthorized = route.targets.length - allowed.length;
  if (!allowed.length) return { ...result, reason: "no_authorized_targets" };
  for (const target of allowed) {
    try {
      const read = await reader.read({ path: target.article, zone: target.zone }, connection);
      result.checked++;
      result.targets.push({ article: target.article, zone: target.zone, state: read.status === "ok" ? "passed" : "attention", reason: read.reason,
        pageSha256: read.source_sha256, ...(read.status === "ok" ? { zoneSha256: hash(read.content), zoneBytes: Buffer.byteLength(read.content) } : {}) });
    } catch (error) {
      result.targets.push({ article: target.article, zone: target.zone, state: "attention", reason: error instanceof KnowledgeLibraryError ? error.code : "target_unavailable" });
    }
  }
  // 后续页读取不能使前面已核验的页、连接或规则来源失效后继续宣称有效。
  try {
    const fresh = await library.status();
    if (!fresh.health.ok || !same(fresh.connection, connection)) throw new Error();
    if (fingerprint(await recheckMatrix()) !== result.sourceFingerprint) return { ...result, state: "attention", reason: "mapping_source_changed", targets: [] };
    for (const target of result.targets) if (target.pageSha256) {
      const snapshot = await library.snapshotAppendTarget(target.article, connection);
      if (hash(snapshot.bytes) !== target.pageSha256) return { ...result, state: "attention", reason: "target_changed", targets: [] };
    }
  } catch { return { ...result, state: "attention", reason: "connection_or_target_changed", targets: [] }; }
  if (result.targets.some(target => target.state !== "passed")) return { ...result, state: "attention", reason: "target_structure_failed" };
  return { ...result, state: result.unauthorized ? "partial" : "passed", reason: result.unauthorized ? "partial_authorization" : "structure_verified" };
}
