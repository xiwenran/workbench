import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { KnowledgeAppendTarget, KnowledgeConnection } from "./knowledge-library.js";
import { KnowledgeLibrary, KNOWLEDGE_LIMITS } from "./knowledge-library.js";

const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const locked = new Set<string>();
/** 保留原文件备份后替换已预览的单篇收件箱，失败不自动重写。 */
export async function writeInboxMark(library: KnowledgeLibrary, connection: KnowledgeConnection, original: KnowledgeAppendTarget, content: string, backupPath: string, guard: () => Promise<void>) {
  if (locked.has(original.target)) throw new Error("此收件箱正在写入，请等待");
  locked.add(original.target);
  try {
    if (Buffer.byteLength(content) > KNOWLEDGE_LIMITS.fileBytes || path.dirname(backupPath) !== original.parent || !path.basename(backupPath).match(/^\.tuyan-inbox-[a-f0-9-]{36}\.bak$/)) throw new Error("收件箱写入目标无效");
    const check = async () => {
      await guard();
      const current = await library.snapshotAppendTarget(original.path, connection);
      if (current.identity.dev !== original.identity.dev || current.identity.ino !== original.identity.ino || current.parentIdentity.dev !== original.parentIdentity.dev || current.parentIdentity.ino !== original.parentIdentity.ino || current.rootIdentity.dev !== original.rootIdentity.dev || current.rootIdentity.ino !== original.rootIdentity.ino || !current.bytes.equals(original.bytes)) throw new Error("收件箱已变化，原文保持现状，请重新预览");
    };
    await check();
    // 每次预览使用独立备份名，拒绝覆盖任何既有文件。
    await fs.writeFile(backupPath, original.bytes, { flag: "wx", mode: 0o600 });
    if (!(await fs.readFile(backupPath)).equals(original.bytes)) throw new Error("收件箱备份未核实");
    const temporary = path.join(original.parent, `.tuyan-inbox-${randomUUID()}.tmp`);
    const handle = await fs.open(temporary, "wx", 0o600);
    try { await handle.writeFile(content, "utf8"); await handle.sync(); } finally { await handle.close(); }
    if (hash(await fs.readFile(temporary)) !== hash(content)) throw new Error("收件箱候选字节未核实");
    await check();
    await fs.rename(temporary, original.target);
    const saved = await library.snapshotAppendTarget(original.path, connection);
    if (hash(saved.bytes) !== hash(content)) throw new Error("收件箱写入后未核实，请检查原文件与保留的备份");
    return saved;
  } finally { locked.delete(original.target); }
}
