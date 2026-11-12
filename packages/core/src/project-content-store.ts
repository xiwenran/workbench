import { storageLstat, sameStorageIdentity, storageIdentityPair, windowsSafeIO } from './windows-safe-io.js';
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { listProjectArtifacts, trashArtifactFiles, type ProjectArtifactEntry } from "./artifact-store.js";
import type { KnowledgeIngestStoredRun } from "./knowledge-ingest-types.js";
import type { KnowledgeIntakeStoredRun } from "./knowledge-intake-types.js";
import { createHash } from "node:crypto";

export type ProjectContentStatus = "draft" | "confirmed";
export type ProjectContentKind = "text" | "image" | "pptx";

export interface ProjectContentItem {
  id: string;
  title: string;
  kind: ProjectContentKind;
  status: ProjectContentStatus;
  path: string;
  preview?: string;
  tool: string;
  timestamp: number;
  artifactId?: string;
  source?: { threadId?: string; turnId?: string; itemId?: string; hostSyncContext?: { routeId: string; sourceFileSha256: string; mapFingerprint: string; targetZoneSha256: string } };
}

interface SavedMetadata {
  id: string;
  title: string;
  createdAt: number;
  status: ProjectContentStatus;
  source?: ProjectContentItem["source"];
  knowledgeIngest?: KnowledgeIngestStoredRun;
  knowledgeIntake?: KnowledgeIntakeStoredRun;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function within(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function safeExistingFile(projectPath: string, candidate: string, strict = false): Promise<boolean> {
  try {
    const root = await fs.realpath(projectPath);
    const real = await fs.realpath(candidate);
    return within(root, real) && (await fs.stat(real)).isFile();
  } catch (error) {
    // 严格模式下只有确认不存在才视为无记录；读写错误交给调用方阻断后续写入。
    if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

async function readStatus(projectPath: string, strict = false): Promise<Record<string, ProjectContentStatus>> {
  try {
    const statusPath = path.join(projectPath, "content", "status.json");
    if (!(await safeExistingFile(projectPath, statusPath, strict))) return {};
    const parsed: unknown = JSON.parse(await fs.readFile(statusPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("确认记录格式错误");
    return Object.fromEntries(Object.entries(parsed).filter(([, value]) => value === "confirmed"));
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("确认记录无法读取或已损坏，已保留原文件，请先处理后重试");
    return {};
  }
}

function textTitle(name: string): string {
  return name.replace(/\.(md|txt|html)$/i, "").replace(/[-_]/g, " ");
}

function itemFromArtifact(artifact: ProjectArtifactEntry): ProjectContentItem[] {
  if (artifact.kind === "text-tool") {
    return [{
      id: artifact.id,
      title: textTitle(artifact.fileName),
      kind: artifact.isImage ? "image" : "text",
      status: "draft",
      path: artifact.path,
      preview: artifact.isImage ? artifact.path : undefined,
      tool: artifact.toolDir,
      timestamp: artifact.timestamp,
      artifactId: artifact.id
    }];
  }
  const paths = artifact.pptxPaths.length ? artifact.pptxPaths : artifact.imagePaths;
  if (!paths.length) return [];
  return [{
    id: `visual:${artifact.id}`,
    title: artifact.skillName,
    kind: artifact.pptxPaths.length ? "pptx" : "image",
    status: "draft",
    path: paths[0]!,
    preview: artifact.imagePaths[0],
    tool: artifact.skillName,
    timestamp: artifact.timestamp,
    artifactId: artifact.id
  }];
}

/** 文件夹为真相源；每次重新枚举，旧文件不会被复制或迁移。 */
export async function listProjectContents(
  projectPath: string,
  artifacts?: ProjectArtifactEntry[]
): Promise<ProjectContentItem[]> {
  const root = await fs.realpath(projectPath);
  const status = await readStatus(root);
  const items: ProjectContentItem[] = [];
  const normalized = path.join(root, "content", "normalized.md");
  if (await safeExistingFile(root, normalized)) {
    items.push({ id: "normalized", title: "当前正文", kind: "text", status: "draft", path: normalized,
      tool: "导入正文", timestamp: (await fs.stat(normalized)).mtimeMs });
  }

  const savedDir = path.join(root, "content", "items");
  const entries = await fs.readdir(savedDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const id = entry.name.slice(0, -5);
    if (!UUID_RE.test(id)) continue;
    const metaPath = path.join(savedDir, entry.name);
    const filePath = path.join(savedDir, `${id}.md`);
    if (!(await safeExistingFile(root, metaPath)) || !(await safeExistingFile(root, filePath))) continue;
    try {
      const meta = JSON.parse(await fs.readFile(metaPath, "utf8")) as SavedMetadata;
      if (meta.id !== id || typeof meta.title !== "string" || typeof meta.createdAt !== "number" || !Number.isFinite(meta.createdAt)) continue;
      items.push({ id, title: meta.title, kind: "text", status: meta.status === "confirmed" ? "confirmed" : "draft",
        path: filePath, tool: "创作会话", timestamp: meta.createdAt, source: meta.source });
    } catch { /* Ignore an incomplete metadata file. */ }
  }

  const discovered = artifacts ?? await listProjectArtifacts(root);
  for (const artifact of discovered) {
    if (artifact.kind === "visual" && artifact.skillName === "rongjing") continue;
    for (const item of itemFromArtifact(artifact)) {
      if (!(await safeExistingFile(root, item.path))) continue;
      if (item.preview && !(await safeExistingFile(root, item.preview))) item.preview = undefined;
      items.push(item);
    }
  }
  return items.map((item) => ({ ...item, status: status[item.id] === "confirmed" ? "confirmed" : item.status }))
    .sort((a, b) => b.timestamp - a.timestamp);
}

export async function getProjectContent(projectPath: string, contentId: string): Promise<{ item: ProjectContentItem; text?: string }> {
  const item = (await listProjectContents(projectPath)).find((candidate) => candidate.id === contentId);
  if (!item) throw new Error("内容不存在或不属于当前项目");
  if (!(await safeExistingFile(projectPath, item.path))) throw new Error("内容文件不可读取");
  return { item, text: item.kind === "text" ? await fs.readFile(item.path, "utf8") : undefined };
}

export async function saveProjectTextContent(projectPath: string, input: {
  title: string;
  text: string;
  source?: ProjectContentItem["source"];
}): Promise<ProjectContentItem> {
  if (typeof input.title !== "string" || !input.title.trim() || typeof input.text !== "string" || !input.text.trim()) {
    throw new Error("标题和正文不能为空");
  }
  if (Object.keys(input).some((key) => !["title", "text", "source"].includes(key))) throw new Error("正文保存不接受业务状态或额外字段");
  if (input.source && (typeof input.source !== "object" || Object.keys(input.source).some(key => !["threadId", "turnId", "itemId"].includes(key)) || Object.values(input.source).some((value) => value !== undefined && typeof value !== "string"))) {
    throw new Error("来源信息无效");
  }
  const root = await fs.realpath(projectPath);
  const contentDir = path.join(root, "content");
  if (await fs.lstat(contentDir).then((stat) => stat.isSymbolicLink()).catch(() => false)) throw new Error("内容目录不能是符号链接");
  const dir = path.join(contentDir, "items");
  if (await fs.lstat(dir).then((stat) => stat.isSymbolicLink()).catch(() => false)) throw new Error("内容目录不能是符号链接");
  await fs.mkdir(dir, { recursive: true });
  const id = randomUUID();
  const createdAt = Date.now();
  const title = input.title.trim().slice(0, 200);
  const filePath = path.join(dir, `${id}.md`);
  const meta: SavedMetadata = { id, title, createdAt, status: "draft", source: input.source };
  await fs.writeFile(filePath, input.text, { encoding: "utf8", flag: "wx" });
  await fs.writeFile(path.join(dir, `${id}.json`), JSON.stringify(meta, null, 2), { encoding: "utf8", flag: "wx" });
  return { id, title, kind: "text", status: "draft", path: filePath, tool: "创作会话", timestamp: createdAt, source: input.source };
}

/** 宿主专用业务状态；普通正文接口不能写入。记录沿用 content/items 资产，不复制会话日志。 */
export async function writeProjectKnowledgeIngest(projectPath: string, itemId: string, value: KnowledgeIngestStoredRun, storagePython?: string): Promise<void> {
  if (!UUID_RE.test(itemId) || value.run.id !== itemId || value.context.binding.runId !== itemId) throw new Error("沉淀记录身份不匹配");
  const root = await fs.realpath(projectPath);
  const dir = path.join(root, "content", "items");
  if (await fs.realpath(dir) !== dir) throw new Error("沉淀状态目录包含符号链接");
  const target = path.join(dir, `${itemId}.json`);
  if (!(await safeExistingFile(root, target)) || await fs.realpath(target) !== target || (await storageLstat(target)).isSymbolicLink()) throw new Error("沉淀状态文件不可写入");
  const before = await storageLstat(target);
  if (before.nlink !== 1 || before.size > 2 * 1024 * 1024) throw new Error("沉淀状态文件类型或大小不支持");
  if (process.platform === 'win32' && !storagePython) throw new Error('沉淀状态安全写入运行资源不可用，原记录未写入');
  const boundary = process.platform === 'win32' ? { root, rootIdentity: storageIdentityPair(await storageLstat(root)), parent: dir, parentIdentity: storageIdentityPair(await storageLstat(dir)), name: path.basename(target), identity: storageIdentityPair(before), limit: 2 * 1024 * 1024 } : undefined;
  const snapshot = boundary ? await windowsSafeIO(storagePython!, { ...boundary, operation: 'read' }, { maxOutput: 4 * 1024 * 1024 }) : undefined;
  if (snapshot && typeof snapshot.content !== 'string') throw new Error('沉淀状态原始字节未核实，原记录未写入');
  const original = snapshot ? Buffer.from(snapshot.content as string, 'base64') : await fs.readFile(target);
  const meta = JSON.parse(original.toString('utf8')) as SavedMetadata;
  if (meta.id !== itemId || typeof meta.title !== "string") throw new Error("沉淀状态元数据不匹配");
  const text = JSON.stringify({ ...meta, knowledgeIngest: value }, null, 2);
  if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error("沉淀结果记录超过 2 MiB 上限");
  if (boundary) { await windowsSafeIO(storagePython!, { ...boundary, operation: 'replace', before: createHash('sha256').update(original).digest('hex'), content: Buffer.from(text).toString('base64') }); return; }
  const temporary = path.join(dir, `${itemId}.${randomUUID()}.tmp`);
  await fs.writeFile(temporary, text, { encoding: "utf8", flag: "wx" });
  const current = await storageLstat(target);
  if (!sameStorageIdentity(before, current) || before.size !== current.size || before.mtimeMs !== current.mtimeMs || await fs.realpath(dir) !== dir) throw new Error("沉淀状态写入期间变化，结果尚未记录");
  await fs.rename(temporary, target);
}

export async function readProjectKnowledgeIngest(projectPath: string, itemId: string): Promise<KnowledgeIngestStoredRun> {
  if (!UUID_RE.test(itemId)) throw new Error("沉淀记录标识无效");
  const root = await fs.realpath(projectPath); const target = path.join(root, "content", "items", `${itemId}.json`);
  if (!(await safeExistingFile(root, target)) || await fs.realpath(target) !== target || (await fs.lstat(target)).size > 2 * 1024 * 1024) throw new Error("沉淀记录不可读取");
  const meta = JSON.parse(await fs.readFile(target, "utf8")) as SavedMetadata;
  if (meta.id !== itemId || !meta.knowledgeIngest || meta.knowledgeIngest.run?.id !== itemId) throw new Error("沉淀记录不存在或身份不匹配");
  return meta.knowledgeIngest;
}

export async function listProjectKnowledgeIngest(projectPath: string): Promise<KnowledgeIngestStoredRun[]> {
  const items = (await listProjectContents(projectPath, [])).filter((item) => UUID_RE.test(item.id) && item.tool === "创作会话");
  const result: KnowledgeIngestStoredRun[] = [];
  for (const item of items) {
    const target = path.join(projectPath, "content", "items", `${item.id}.json`);
    const meta = JSON.parse(await fs.readFile(target, "utf8")) as SavedMetadata;
    if (meta.knowledgeIngest !== undefined) result.push(await readProjectKnowledgeIngest(projectPath, item.id));
  }
  return result;
}

/** 宿主专用资料分流记录；普通正文保存接口拒绝业务元数据。 */
export async function writeProjectKnowledgeIntake(projectPath: string, itemId: string, value: KnowledgeIntakeStoredRun, storagePython?: string): Promise<void> {
  if (!UUID_RE.test(itemId) || value.run.id !== itemId || value.context.binding.runId !== itemId) throw new Error("分流记录身份不匹配");
  const root = await fs.realpath(projectPath);
  const dir = path.join(root, "content", "items");
  if (await fs.realpath(dir) !== dir) throw new Error("分流状态目录包含符号链接");
  const target = path.join(dir, `${itemId}.json`);
  if (!(await safeExistingFile(root, target)) || await fs.realpath(target) !== target) throw new Error("分流状态不可写入");
  const before = await storageLstat(target);
  if (!before.isFile() || before.nlink !== 1 || before.size > 2 * 1024 * 1024) throw new Error("分流状态文件不支持");
  if (process.platform === 'win32' && !storagePython) throw new Error('分流状态安全写入运行资源不可用，原记录未写入');
  const boundary = process.platform === 'win32' ? { root, rootIdentity: storageIdentityPair(await storageLstat(root)), parent: dir, parentIdentity: storageIdentityPair(await storageLstat(dir)), name: path.basename(target), identity: storageIdentityPair(before), limit: 2 * 1024 * 1024 } : undefined;
  const snapshot = boundary ? await windowsSafeIO(storagePython!, { ...boundary, operation: 'read' }, { maxOutput: 4 * 1024 * 1024 }) : undefined;
  if (snapshot && typeof snapshot.content !== 'string') throw new Error('分流状态原始字节未核实，原记录未写入');
  const original = snapshot ? Buffer.from(snapshot.content as string, 'base64') : await fs.readFile(target);
  const meta = JSON.parse(original.toString('utf8')) as SavedMetadata;
  if (meta.id !== itemId || typeof meta.title !== "string") throw new Error("分流状态元数据不匹配");
  const text = JSON.stringify({ ...meta, knowledgeIntake: value }, null, 2);
  if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error("分流记录超过 2 MiB");
  if (boundary) { await windowsSafeIO(storagePython!, { ...boundary, operation: 'replace', before: createHash('sha256').update(original).digest('hex'), content: Buffer.from(text).toString('base64') }); return; }
  const temp = path.join(dir, `${itemId}.${randomUUID()}.tmp`);
  await fs.writeFile(temp, text, { encoding: "utf8", flag: "wx" });
  const current = await storageLstat(target);
  if (!sameStorageIdentity(before, current) || before.size !== current.size || before.mtimeMs !== current.mtimeMs || await fs.realpath(dir) !== dir) throw new Error("分流状态写入期间变化");
  await fs.rename(temp, target);
}

export async function readProjectKnowledgeIntake(projectPath: string, itemId: string): Promise<KnowledgeIntakeStoredRun> {
  if (!UUID_RE.test(itemId)) throw new Error("分流记录标识无效");
  const root = await fs.realpath(projectPath); const target = path.join(root, "content", "items", `${itemId}.json`);
  if (!(await safeExistingFile(root, target)) || await fs.realpath(target) !== target || (await fs.lstat(target)).size > 2 * 1024 * 1024) throw new Error("分流记录不可读取");
  const meta = JSON.parse(await fs.readFile(target, "utf8")) as SavedMetadata;
  if (meta.id !== itemId || !meta.knowledgeIntake || meta.knowledgeIntake.run?.id !== itemId) throw new Error("分流记录不存在或身份不匹配");
  return meta.knowledgeIntake;
}

export async function listProjectKnowledgeIntake(projectPath: string): Promise<KnowledgeIntakeStoredRun[]> {
  const result: KnowledgeIntakeStoredRun[] = [];
  for (const item of (await listProjectContents(projectPath, [])).filter(item => UUID_RE.test(item.id) && item.tool === "创作会话")) {
    const meta = JSON.parse(await fs.readFile(path.join(projectPath, "content", "items", `${item.id}.json`), "utf8")) as SavedMetadata;
    if (meta.knowledgeIntake !== undefined) result.push(await readProjectKnowledgeIntake(projectPath, item.id));
  }
  return result;
}

/** 唯一预留 ID 的宿主草稿；恢复仅接受正文与来源元数据完整匹配，不修补半份文件。 */
export async function saveProjectIntakeDraft(projectPath: string, input: { id: string; title: string; text: string; expectedSha256: string; source: NonNullable<ProjectContentItem["source"]> }, recovering = false): Promise<ProjectContentItem> {
  if (!UUID_RE.test(input.id) || !input.text.trim() || createHash("sha256").update(input.text).digest("hex") !== input.expectedSha256) throw new Error("分流草稿身份或摘要无效");
  const root = await fs.realpath(projectPath); const dir = path.join(root, "content", "items");
  if (!recovering) {
    for (const directory of [path.join(root, "content"), dir]) {
      try {
        const stat = await fs.lstat(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("草稿目录不能是符号链接或其他文件");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await fs.mkdir(directory);
      }
      if (await fs.realpath(directory) !== directory) throw new Error("草稿目录包含符号链接");
    }
  }
  if (await fs.realpath(dir) !== dir) throw new Error("草稿目录包含符号链接");
  const filePath = path.join(dir, `${input.id}.md`); const metaPath = path.join(dir, `${input.id}.json`);
  if (!recovering) {
    const meta: SavedMetadata = { id: input.id, title: input.title, createdAt: Date.now(), status: "draft", source: input.source };
    await fs.writeFile(filePath, input.text, { encoding: "utf8", flag: "wx" });
    await fs.writeFile(metaPath, JSON.stringify(meta, null, 2), { encoding: "utf8", flag: "wx" });
  }
  for (const file of [filePath, metaPath]) {
    if (!(await safeExistingFile(root, file)) || await fs.realpath(file) !== file || (await fs.lstat(file)).nlink !== 1) throw new Error("草稿保存不完整或路径已变化，尚未核验");
  }
  const bytes = await fs.readFile(filePath); const meta = JSON.parse(await fs.readFile(metaPath, "utf8")) as SavedMetadata;
  if (createHash("sha256").update(bytes).digest("hex") !== input.expectedSha256 || meta.id !== input.id || meta.title !== input.title || !["draft", "confirmed"].includes(meta.status) || JSON.stringify(meta.source) !== JSON.stringify(input.source) || !Number.isFinite(meta.createdAt)) throw new Error("草稿字节或来源未核验，不会重试");
  if (await fs.realpath(dir) !== dir) throw new Error("草稿目录已变化");
  return { id: input.id, title: input.title, kind: "text", status: meta.status, path: filePath, tool: "创作会话", timestamp: meta.createdAt, source: meta.source };
}

const confirmationWrites = new Map<string, Promise<ProjectContentItem>>();
export async function confirmProjectContent(projectPath: string, contentId: string): Promise<ProjectContentItem> {
  const root = await fs.realpath(projectPath);
  const previous = confirmationWrites.get(root) ?? Promise.resolve();
  const write = previous.catch(() => undefined).then(() => confirmContent(root, contentId));
  confirmationWrites.set(root, write);
  try { return await write; }
  finally { if (confirmationWrites.get(root) === write) confirmationWrites.delete(root); }
}

async function writeConfirmation(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value, null, 2), { flag: "wx", mode: 0o600 });
  await fs.rename(temporary, file);
}

async function confirmContent(root: string, contentId: string): Promise<ProjectContentItem> {
  const item = (await listProjectContents(root)).find((candidate) => candidate.id === contentId);
  if (!item) throw new Error("内容不存在或不属于当前项目");
  if (item.status === "confirmed") return item;
  if (UUID_RE.test(contentId)) {
    const metaPath = path.join(root, "content", "items", `${contentId}.json`);
    if (!(await safeExistingFile(root, metaPath))) throw new Error("内容元数据不可写入");
    const meta = JSON.parse(await fs.readFile(metaPath, "utf8")) as SavedMetadata;
    if (meta.id !== contentId) throw new Error("内容元数据不匹配");
    await writeConfirmation(metaPath, { ...meta, status: "confirmed" });
  } else {
    const statusPath = path.join(root, "content", "status.json");
    const dir = path.dirname(statusPath);
    if (await fs.lstat(dir).then((stat) => stat.isSymbolicLink()).catch(() => false)) throw new Error("内容目录不能是符号链接");
    if (await fs.lstat(statusPath).then((stat) => stat.isSymbolicLink()).catch(() => false)) throw new Error("状态文件不能是符号链接");
    const status = await readStatus(root, true);
    status[contentId] = "confirmed";
    await fs.mkdir(dir, { recursive: true });
    await writeConfirmation(statusPath, status);
  }
  return { ...item, status: "confirmed" };
}

/** 新保存的正文也使用现有废纸篓逻辑；只接受当前项目清单中的 UUID 项。 */
export async function trashSavedProjectContent(projectPath: string, contentId: string, trashDir?: string) {
  if (!UUID_RE.test(contentId)) throw new Error("只能删除已保存的创作正文");
  const root = await fs.realpath(projectPath);
  const item = (await listProjectContents(root)).find((candidate) => candidate.id === contentId);
  if (!item || item.tool !== "创作会话") throw new Error("内容不存在或不属于当前项目");
  const metaPath = path.join(root, "content", "items", `${contentId}.json`);
  if (!(await safeExistingFile(root, metaPath)) || !(await safeExistingFile(root, item.path))) {
    throw new Error("内容文件不可删除");
  }
  return trashArtifactFiles([item.path, metaPath], trashDir);
}
