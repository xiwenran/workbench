import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { NativeSkill } from "./conversation-types.js";

const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 512;
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

function requireSkillPath(value: string) {
  const parts = value.split(/[\\/]/);
  if (!path.isAbsolute(value) || path.basename(value) !== "SKILL.md" ||
      parts.some((part) => /^(?:\.ssh|\.git|hooks|\.env.*|.*credentials.*|.*secrets.*)$/i.test(part))) {
    throw new Error("路径未通过技能文件边界检查");
  }
}

/** 输入只能是当前原生 skills/list 返回的文件，不接受登记或扫描路径。 */
export async function identifyNativeSkills(skills: NativeSkill[]): Promise<NativeSkill[]> {
  let totalBytes = 0;
  const result: NativeSkill[] = [];
  // 顺序读取；单文件、累计字节与数量均有上限，不向前端返回正文。
  for (const [index, skill] of skills.entries()) {
    let identity: NonNullable<NativeSkill["identity"]>;
    try {
      if (index >= MAX_FILES || totalBytes >= MAX_TOTAL_BYTES) throw new Error("本次重复检查达到读取上限");
      requireSkillPath(skill.path);
      const real = await fs.realpath(skill.path);
      requireSkillPath(real);
      const before = await fs.lstat(real);
      if (!before.isFile()) throw new Error("技能文件不是普通文件");
      if (before.size > MAX_FILE_BYTES || before.size + totalBytes > MAX_TOTAL_BYTES) throw new Error("技能文件超过读取上限");
      const handle = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) throw new Error("技能文件在检查时发生变化");
        const buffer = Buffer.alloc(Math.min(MAX_FILE_BYTES + 1, MAX_TOTAL_BYTES - totalBytes + 1));
        let bytes = 0;
        while (bytes < buffer.length) {
          const read = await handle.read(buffer, bytes, buffer.length - bytes, null);
          if (!read.bytesRead) break;
          bytes += read.bytesRead;
        }
        totalBytes += bytes;
        const after = await handle.stat();
        if (bytes > MAX_FILE_BYTES || totalBytes > MAX_TOTAL_BYTES) throw new Error("技能文件超过读取上限");
        if (bytes !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs || await fs.realpath(skill.path) !== real) throw new Error("技能文件在检查时发生变化");
        identity = { status: "checked", sourceKey: digest(real), contentHash: digest(buffer.subarray(0, bytes)) };
      } finally { await handle.close(); }
    } catch (cause) {
      identity = { status: "unchecked", reason: cause instanceof Error ? cause.message : "技能文件无法读取" };
    }
    result.push({ ...skill, identity });
  }
  return result;
}
