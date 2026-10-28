import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * 永久删除会话前，把它的记录文件复制一份到废纸篓，需要时可手动放回原目录。
 * 只接受工作台独立引擎目录下 sessions／archived_sessions 里的 .jsonl 普通文件，路径含链接一律拒绝。
 */
export async function backupThreadFileToTrash(input: {
  home: string; threadId: string; threadPath: unknown; trashDir?: string;
}): Promise<string> {
  const { home, threadId, threadPath } = input;
  const trashDir = input.trashDir ?? path.join(os.homedir(), ".Trash");
  if (typeof threadPath !== "string" || !path.isAbsolute(threadPath) || path.normalize(threadPath) !== threadPath) throw new Error("找不到会话记录文件，已停止删除");
  if (!path.isAbsolute(home) || await fs.realpath(home) !== home) throw new Error("会话目录无效，已停止删除");
  const relative = path.relative(home, threadPath);
  const parts = relative.split(path.sep);
  if (path.isAbsolute(relative) || parts.some(part => !part || part === "." || part === "..") || !["sessions", "archived_sessions"].includes(parts[0]!) || !parts.at(-1)!.endsWith(".jsonl")) throw new Error("会话记录不在工作台独立引擎目录内，已停止删除");
  let target = home;
  for (const part of parts) { target = path.join(target, part); if ((await fs.lstat(target)).isSymbolicLink()) throw new Error("会话记录路径含重定向，已停止删除"); }
  if (!(await fs.lstat(target)).isFile()) throw new Error("会话记录不是普通文件，已停止删除");
  await fs.mkdir(trashDir, { recursive: true });
  const base = `工作台会话-${threadId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  let destination = path.join(trashDir, `${base}.jsonl`);
  for (let index = 1; await fs.lstat(destination).then(() => true, () => false); index += 1) destination = path.join(trashDir, `${base} ${index}.jsonl`);
  await fs.copyFile(target, destination, (await import("node:fs")).constants.COPYFILE_EXCL);
  return destination;
}
