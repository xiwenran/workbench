/**
 * artifact-store.ts —— 内容做图产物的历史列表与回收站式删除
 *
 * 不新造存储体系：直接扫描 visual-skill-runner.ts 实际写入的
 * `{projectPath}/visuals/` 目录（图片文件 `{skillName}-{timestamp}-{suffix}.{ext}`
 * + 提示词文件 `prompt-{skillName}-{timestamp}-{suffix}.md`），
 * 按 (skillName, timestamp) 分组还原成一条条「生成记录」。
 *
 * 删除复用 project-store.ts #moveToTrash 的既有模式：
 * 移入 macOS 废纸篓（~/.Trash）、同名冲突加时间戳后缀、
 * 跨文件系统（EXDEV）退化为 copy + rm。
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface VisualArtifactGroup {
  /** `${skillName}::${timestamp}`，前端用作 key / 删除入参 */
  id: string;
  skillName: string;
  timestamp: number;
  imagePaths: string[];
  promptPaths: string[];
}

const IMAGE_EXT_RE = /\.(png|jpg|jpeg|webp|svg)$/i;
// {skillName}-{timestamp}-{suffix}.{ext}
const IMAGE_NAME_RE = /^(.+)-(\d{10,})-(\d+)\.[a-zA-Z0-9]+$/;
// prompt-{skillName}-{timestamp}-{suffix}.md
const PROMPT_NAME_RE = /^prompt-(.+)-(\d{10,})-(\d+)\.md$/;

function pad2(n: number): string {
  return n.toString().padStart(2, "0");
}

/** 生成类似 Finder 的冲突后缀时间戳，如 "2026-07-10 14.30.05"（与 project-store.ts 保持一致格式） */
function conflictTimestamp(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours()
  )}.${pad2(date.getMinutes())}.${pad2(date.getSeconds())}`;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

/** 列出某项目下全部内容做图产物，按分组时间倒序 */
export async function listProjectVisualArtifacts(projectPath: string): Promise<VisualArtifactGroup[]> {
  const visualsDir = path.join(projectPath, "visuals");
  let entries: string[];
  try {
    entries = await fs.readdir(visualsDir);
  } catch {
    return [];
  }

  const groups = new Map<string, VisualArtifactGroup>();

  function groupFor(skillName: string, timestamp: number): VisualArtifactGroup {
    const key = `${skillName}::${timestamp}`;
    let group = groups.get(key);
    if (!group) {
      group = { id: key, skillName, timestamp, imagePaths: [], promptPaths: [] };
      groups.set(key, group);
    }
    return group;
  }

  for (const name of entries) {
    const promptMatch = name.match(PROMPT_NAME_RE);
    if (promptMatch) {
      const [, skillName, timestampStr] = promptMatch;
      groupFor(skillName!, Number.parseInt(timestampStr!, 10)).promptPaths.push(
        path.join(visualsDir, name)
      );
      continue;
    }
    if (!IMAGE_EXT_RE.test(name)) continue;
    const imageMatch = name.match(IMAGE_NAME_RE);
    if (imageMatch) {
      const [, skillName, timestampStr] = imageMatch;
      groupFor(skillName!, Number.parseInt(timestampStr!, 10)).imagePaths.push(
        path.join(visualsDir, name)
      );
    }
  }

  for (const group of groups.values()) {
    group.imagePaths.sort();
    group.promptPaths.sort();
  }

  return Array.from(groups.values()).sort((a, b) => b.timestamp - a.timestamp);
}

export interface TrashArtifactFilesResult {
  /** 成功移入废纸篓的原始文件路径（含 ENOENT 视为已不存在、按已完成处理的路径） */
  trashed: string[];
  /** 移动失败的文件及原因，不影响其余文件继续处理 */
  failed: { path: string; message: string }[];
}

/**
 * 将给定的一批产物文件移入废纸篓（不删除目录本身，逐文件移动）。
 * 调用方负责先校验路径确实在目标项目文件夹内。
 *
 * 单个文件失败不中断整批：ENOENT（文件已不存在）视为已完成直接跳过；
 * 其他错误记入 failed 并继续处理剩余文件，避免部分成功时前 N-1 个
 * 文件已入废纸篓、后续报错导致整体 500、状态不一致。
 */
export async function trashArtifactFiles(
  filePaths: string[],
  trashDir: string = path.join(os.homedir(), ".Trash")
): Promise<TrashArtifactFilesResult> {
  await fs.mkdir(trashDir, { recursive: true });
  const trashed: string[] = [];
  const failed: { path: string; message: string }[] = [];

  for (const sourcePath of filePaths) {
    try {
      const baseName = path.basename(sourcePath);
      let destPath = path.join(trashDir, baseName);
      if (await pathExists(destPath)) {
        const parsed = path.parse(baseName);
        destPath = path.join(trashDir, `${parsed.name} ${conflictTimestamp(new Date())}${parsed.ext}`);
      }
      try {
        await fs.rename(sourcePath, destPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EXDEV") {
          try {
            await fs.copyFile(sourcePath, destPath);
          } catch (cpError) {
            await fs.rm(destPath, { force: true });
            throw cpError;
          }
          await fs.rm(sourcePath, { force: true });
        } else {
          throw error;
        }
      }
      trashed.push(sourcePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        trashed.push(sourcePath);
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      failed.push({ path: sourcePath, message });
    }
  }

  return { trashed, failed };
}
