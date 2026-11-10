import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { constants } from "node:fs";

const STRIP_PATTERNS = [
  /【[^】]*】/g, /\[[^\]]*\]/g, /（[^）]*）/g, /\([^)]*\)/g,
  /@[\w\u4e00-\u9fff]+/g,
  /公众号[：:·]?\s*[\w\u4e00-\u9fff]*/g, /小红书[：:·]?\s*[\w\u4e00-\u9fff]*/g,
  /抖音[：:·]?\s*[\w\u4e00-\u9fff]*/g, /微博[：:·]?\s*[\w\u4e00-\u9fff]*/g,
  /[Bb]站[：:·]?\s*[\w\u4e00-\u9fff]*/g, /知乎[：:·]?\s*[\w\u4e00-\u9fff]*/g,
  /快手[：:·]?\s*[\w\u4e00-\u9fff]*/g, /微信[：:·]?\s*[\w\u4e00-\u9fff]*/g,
  /头条[：:·]?\s*[\w\u4e00-\u9fff]*/g, /如有侵权[\w\u4e00-\u9fff]*/g,
  /侵权?删除?/g, /侵删/g, /转载[\w\u4e00-\u9fff]*/g, /版权[\w\u4e00-\u9fff]*/g,
  /免责[\w\u4e00-\u9fff]*/g, /仅供[\w\u4e00-\u9fff]*学习[\w\u4e00-\u9fff]*/g,
  /禁止[\w\u4e00-\u9fff]*商用[\w\u4e00-\u9fff]*/g, /来源[：:][\w\u4e00-\u9fff]*/g,
  /作者[：:][\w\u4e00-\u9fff]*/g, /出处[：:][\w\u4e00-\u9fff]*/g, /同名/g,
];
const ILLEGAL = /[<>:"/\\|?*\x00-\x1f]/g;
const MULTI_SEP = /[\s_\-—]+/g;
const RESERVED = new Set(["con", "prn", "aux", "nul", ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`), ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`)]);

export function cleanFilename(original: string, maxLength = 80): string {
  if (maxLength < 1) throw new Error("max_length 必须大于 0");
  let name = String(original);
  for (const pattern of STRIP_PATTERNS) name = name.replace(pattern, " ");
  name = name.replace(ILLEGAL, "").replace(MULTI_SEP, " ").trim().replace(/^[_\-—.·,，、;；!！~\s]+|[_\-—.·,，、;；!！~\s]+$/g, "");
  name = name.slice(0, maxLength).replace(/[ .]+$/g, "");
  if (!name) name = createHash("sha256").update(String(original)).digest("hex").slice(0, 8);
  if (RESERVED.has(name.toLowerCase())) name = `${name}_file`;
  return name;
}

export function sanitizeSourceName(source: string): string {
  const raw = path.basename(source);
  const stem = path.extname(raw) ? path.basename(raw, path.extname(raw)) : raw;
  return cleanFilename(stem);
}

function numberedName(name: string, attempt: number): string {
  return attempt === 1 ? name : `${name}_${attempt}`;
}

export async function allocateUniqueDirectory(parent: string, sourceName: string, maxAttempts = 10_000): Promise<string> {
  const root = path.resolve(parent);
  const stat = await fs.stat(root).catch(() => undefined);
  if (!stat?.isDirectory()) throw new Error(`输出根目录不存在或不是目录：${parent}`);
  const safe = sanitizeSourceName(sourceName);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const candidate = path.join(root, numberedName(safe, attempt));
    try { await fs.mkdir(candidate); return candidate; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new Error(`无法创建输出目录：${candidate}`); }
  }
  throw new Error(`无法分配唯一输出目录：${path.join(root, safe)}`);
}

export async function allocateUniqueFile(parent: string, filename: string, maxAttempts = 10_000): Promise<string> {
  const root = path.resolve(parent);
  const stat = await fs.stat(root).catch(() => undefined);
  if (!stat?.isDirectory()) throw new Error(`输出根目录不存在或不是目录：${parent}`);
  const raw = path.basename(filename);
  const suffix = path.extname(raw);
  const safe = sanitizeSourceName(raw);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const candidate = path.join(root, `${numberedName(safe, attempt)}${suffix}`);
    try { const handle = await fs.open(candidate, "wx"); await handle.close(); return candidate; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new Error(`无法创建输出文件：${candidate}`); }
  }
  throw new Error(`无法分配唯一输出文件：${path.join(root, raw)}`);
}

export async function copyFileExclusive(source: string, destination: string): Promise<void> {
  await fs.copyFile(source, destination, constants.COPYFILE_EXCL);
}

/** 把 job 结果按原版规则拷到导出根：有来源名则 {来源或_2}/{相对路径}，否则按文件名不覆盖分配。 */
export async function copyPublishedTree(
  target: string,
  results: { sourceKey?: string; sourceName?: string; publishRel?: string; imagePath: string; outputName?: string }[],
  readSource: (imagePath: string) => Promise<string>,
): Promise<string[]> {
  const files: string[] = [];
  const dirs = new Map<string, string>();
  for (const result of results) {
    const source = await readSource(result.imagePath);
    if (result.outputName) {
      const allocated = await allocateDewatermarkFile(target, result.outputName);
      await fs.copyFile(source, allocated);
      files.push(allocated);
      continue;
    }
    if ((result.sourceKey || result.sourceName) && result.publishRel) {
      const key = result.sourceKey || result.sourceName!;
      let dir = dirs.get(key);
      if (!dir) { dir = await allocateUniqueDirectory(target, result.sourceName || key); dirs.set(key, dir); }
      const relative = result.publishRel.split("/").filter(Boolean);
      if (!relative.length || relative.some(part => part === ".." || part.includes("\\") || part.includes("\0"))) throw new Error("成品相对路径无效");
      const destination = path.join(dir, ...relative);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await copyFileExclusive(source, destination);
      files.push(destination);
      continue;
    }
    const allocated = await allocateUniqueFile(target, path.basename(source));
    await fs.copyFile(source, allocated);
    files.push(allocated);
  }
  return files;
}

export function uniqueTemplateLabels(templates: { key: string; name: string; category?: string }[], keys: Iterable<string>): Map<string, string> {
  const wanted = new Set(keys);
  const used = templates.filter(template => wanted.has(template.key));
  const counts = new Map<string, number>();
  for (const template of used) counts.set(template.name, (counts.get(template.name) ?? 0) + 1);
  const labels = new Map<string, string>();
  for (const template of used) {
    const raw = (counts.get(template.name) ?? 0) > 1 ? `${template.category || "未分类"}-${template.name}` : template.name;
    labels.set(template.key, cleanFilename(raw));
  }
  return labels;
}

export async function allocateDewatermarkFile(parent: string, filename: string, maxAttempts = 10_000): Promise<string> {
  const root = path.resolve(parent);
  const stat = await fs.stat(root).catch(() => undefined);
  if (!stat?.isDirectory()) throw new Error(`输出根目录不存在或不是目录：${parent}`);
  const raw = path.basename(filename);
  const suffix = path.extname(raw);
  const safe = sanitizeSourceName(raw);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const candidate = path.join(root, attempt === 0 ? `${safe}${suffix}` : `${safe}_${attempt}${suffix}`);
    try { const handle = await fs.open(candidate, "wx"); await handle.close(); return candidate; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new Error(`无法创建输出文件：${candidate}`); }
  }
  throw new Error(`无法分配唯一输出文件：${path.join(root, raw)}`);
}
