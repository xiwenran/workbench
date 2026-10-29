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
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

export interface VisualArtifactGroup {
  kind: "visual";
  /** `${skillName}::${timestamp}`，前端用作 key / 删除入参 */
  id: string;
  skillName: string;
  timestamp: number;
  imagePaths: string[];
  promptPaths: string[];
  /** 幻灯片等非图片视觉产物；与同次图片、提示词按相同键分组。 */
  pptxPaths: string[];
  edit?: VisualEditMetadata;
  editPath?: string;
}

export interface VisualEditMetadata {
  schemaVersion: 1;
  projectId: string;
  skillName: string;
  dimensions: Record<string, string>;
  aspectRatio: string;
  extraRequirements: string;
  sourceMode: "project" | "paste";
  sourceText: string;
  imagePaths: string[];
  promptFilePaths: string[];
  pptxPath?: string;
}

/** 文字工具产物（`text-tools/<tool>/` 下单个文件，见 workbench-service.ts 的 *Standalone 方法） */
export interface TextToolArtifactItem {
  kind: "text-tool";
  /** `text-tool::${toolDir}::${fileName}`，前端用作 key / 删除入参 */
  id: string;
  /** 子目录名，如 translate / format / html / url-to-markdown / youtube / images */
  toolDir: string;
  fileName: string;
  path: string;
  /** 文件是否为图片（images/ 工具产物的压缩图），用于前端决定缩略图还是文件图标 */
  isImage: boolean;
  timestamp: number;
}

export type ProjectArtifactEntry = VisualArtifactGroup | TextToolArtifactItem;

// 文件名末尾形如 `-1700000000000.ext` 的时间戳（各 *Standalone 方法统一用 `${prefix}-${Date.now()}.${ext}` 命名）
const TRAILING_TIMESTAMP_RE = /-(\d{10,})\.[a-zA-Z0-9]+$/;

const IMAGE_EXT_RE = /\.(png|jpg|jpeg|webp|svg)$/i;
// {skillName}-{timestamp}-{suffix}.{ext}
const IMAGE_NAME_RE = /^(.+)-(\d{10,})-(\d+)\.[a-zA-Z0-9]+$/;
// prompt-{skillName}-{timestamp}-{suffix}.md
const PROMPT_NAME_RE = /^prompt-(.+)-(\d{10,})-(\d+)\.md$/;
const PPTX_NAME_RE = /^(.+)-(\d{10,})-(\d+)\.pptx$/i;
const EDIT_NAME_RE = /^edit-(.+)-(\d{10,})\.json$/;

function pad2(n: number): string {
  return n.toString().padStart(2, "0");
}

/** 生成类似 Finder 的冲突后缀时间戳，如 "2026-07-10 14.30.05"（与 project-store.ts 保持一致格式） */
function conflictTimestamp(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours()
  )}.${pad2(date.getMinutes())}.${pad2(date.getSeconds())}`;
}

/** 废纸篓里尚未被占用的目标名：同名时加时间戳与随机后缀，直到 lstat 确认无此项（含失效链接）。 */
async function freeTrashPath(trashDir: string, baseName: string): Promise<string> {
  const parsed = path.parse(baseName);
  let candidate = path.join(trashDir, baseName);
  while (await fs.lstat(candidate).then(() => true, () => false)) {
    candidate = path.join(trashDir, `${parsed.name} ${conflictTimestamp(new Date())} ${randomUUID().slice(0, 6)}${parsed.ext}`);
  }
  return candidate;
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
      group = { kind: "visual", id: key, skillName, timestamp, imagePaths: [], promptPaths: [], pptxPaths: [] };
      groups.set(key, group);
    }
    return group;
  }

  for (const name of entries) {
    const editMatch = name.match(EDIT_NAME_RE);
    if (editMatch) {
      const [, skillName, timestampStr] = editMatch;
      const editPath = path.join(visualsDir, name);
      const group = groupFor(skillName!, Number.parseInt(timestampStr!, 10));
      group.editPath = editPath;
      try {
        const edit = JSON.parse(await fs.readFile(editPath, "utf8")) as VisualEditMetadata;
        if (edit.schemaVersion === 1 && edit.skillName === skillName &&
            typeof edit.projectId === "string" && typeof edit.sourceText === "string" &&
            typeof edit.aspectRatio === "string" && typeof edit.extraRequirements === "string" &&
            edit.dimensions && typeof edit.dimensions === "object" && !Array.isArray(edit.dimensions) &&
            Array.isArray(edit.imagePaths) && Array.isArray(edit.promptFilePaths) &&
            (edit.sourceMode === "project" || edit.sourceMode === "paste")) {
          group.edit = edit;
        }
      } catch {
        // An incomplete metadata file cannot be used to restore edit settings.
      }
      continue;
    }
    const promptMatch = name.match(PROMPT_NAME_RE);
    if (promptMatch) {
      const [, skillName, timestampStr] = promptMatch;
      groupFor(skillName!, Number.parseInt(timestampStr!, 10)).promptPaths.push(
        path.join(visualsDir, name)
      );
      continue;
    }
    const pptxMatch = name.match(PPTX_NAME_RE);
    if (pptxMatch) {
      const [, skillName, timestampStr] = pptxMatch;
      groupFor(skillName!, Number.parseInt(timestampStr!, 10)).pptxPaths.push(path.join(visualsDir, name));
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
    group.pptxPaths.sort();
  }

  return Array.from(groups.values()).sort((a, b) => b.timestamp - a.timestamp);
}

/** 列出某项目下全部文字工具产物（`text-tools/<tool>/` 下的文件），按时间倒序 */
export async function listProjectTextToolArtifacts(projectPath: string): Promise<TextToolArtifactItem[]> {
  const textToolsDir = path.join(projectPath, "text-tools");
  let toolDirs: string[];
  try {
    const entries = await fs.readdir(textToolsDir, { withFileTypes: true });
    toolDirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }

  const items: TextToolArtifactItem[] = [];
  for (const toolDir of toolDirs) {
    const dirPath = path.join(textToolsDir, toolDir);
    let fileNames: string[];
    try {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      fileNames = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
    } catch {
      continue;
    }

    for (const fileName of fileNames) {
      const filePath = path.join(dirPath, fileName);
      const trailingMatch = fileName.match(TRAILING_TIMESTAMP_RE);
      let timestamp: number;
      if (trailingMatch) {
        timestamp = Number.parseInt(trailingMatch[1]!, 10);
      } else {
        const stat = await fs.stat(filePath);
        timestamp = stat.mtimeMs;
      }

      items.push({
        kind: "text-tool",
        id: `text-tool::${toolDir}::${fileName}`,
        toolDir,
        fileName,
        path: filePath,
        isImage: IMAGE_EXT_RE.test(fileName),
        timestamp
      });
    }
  }

  return items.sort((a, b) => b.timestamp - a.timestamp);
}

/** 历史记录页数据源：合并内容做图产物（visuals/）与文字工具产物（text-tools/），按时间倒序 */
export async function listProjectArtifacts(projectPath: string): Promise<ProjectArtifactEntry[]> {
  const [visuals, textTools] = await Promise.all([
    listProjectVisualArtifacts(projectPath),
    listProjectTextToolArtifacts(projectPath)
  ]);
  return [...visuals, ...textTools].sort((a, b) => b.timestamp - a.timestamp);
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
      const destPath = await freeTrashPath(trashDir, path.basename(sourcePath));
      try {
        await fs.rename(sourcePath, destPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EXDEV") {
          try {
            // 目标已存在时直接报错而不覆盖；只有本次复制创建的残缺文件才清理。
            await fs.copyFile(sourcePath, destPath, fsConstants.COPYFILE_EXCL);
          } catch (cpError) {
            if ((cpError as NodeJS.ErrnoException).code !== "EEXIST") await fs.rm(destPath, { force: true });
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
