import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from 'node:crypto';

import { sortKnowledgeEntries, type KnowledgeSort } from './knowledge-sort.js';
import { windowsSafeIO } from './windows-safe-io.js';

export interface KnowledgeConnection { root: string; allowedDirectories: string[]; enabled: boolean; readonly: true; id?: string; activationNonce?: string; authorizationRevision?: string; rootIdentity?: { dev: number; ino: number } }
export interface KnowledgeLibraryRegistry { version: 2; activeId: string | null; libraries: KnowledgeConnection[]; activationNonce: string }
export const knowledgeConnectionScope = (connection: KnowledgeConnection) => createHash('sha256').update(JSON.stringify({ id: connection.id, authorizationRevision: connection.authorizationRevision, root: connection.root, rootIdentity: connection.rootIdentity, allowedDirectories: connection.allowedDirectories, enabled: connection.enabled })).digest('hex');
export interface KnowledgeEntry { path: string; name: string; type: "directory" | "file"; size?: number; modifiedAt?: string }
export interface KnowledgeCreateTarget {
  path: string; target: string; parent: string;
  rootIdentity: { dev: number; ino: number }; parentIdentity: { dev: number; ino: number };
}
export interface KnowledgeAppendTarget extends KnowledgeCreateTarget {
  identity: { dev: number; ino: number };
  bytes: Buffer; content: string;
}
export const KNOWLEDGE_LIMITS = { fileBytes: 1024 * 1024, results: 100, scanned: 2000, queryLength: 200 } as const;
export class KnowledgeLibraryError extends Error {
  constructor(message: string, public code: string, public status: 400 | 403 | 404 | 413 | 500 = 400) { super(message); }
}
const fail = (message: string, code: string, status: 400 | 403 | 404 | 413 | 500 = 400): never => { throw new KnowledgeLibraryError(message, code, status); };
const sensitive = (part: string) => part.startsWith(".") || /^node_modules$/i.test(part) || /credentials|secrets/i.test(part) || /^token(?:[.-]|$)/i.test(part) || /\.(?:key|pem)$/i.test(part);
function relative(value: unknown): string {
  if (value === ".") return ".";
  if (typeof value !== "string" || !value || path.isAbsolute(value) || value.includes("\\") || value.includes("\0")) return fail("请提供库内相对路径", "INVALID_PATH");
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || sensitive(part))) return fail("路径超出允许范围", "PATH_FORBIDDEN", 403);
  return parts.join("/");
}
const inside = (root: string, target: string) => target === root || target.startsWith(root + path.sep);

/** 单个用户显式授权的原库连接；仅 appData 保存连接元数据。 */
export class KnowledgeLibrary {
  private metadata: string;
  private mutations: Promise<unknown> = Promise.resolve();
  constructor(appDataDir: string, readonly storagePython?: string) { this.metadata = path.join(appDataDir, "knowledge-library.json"); }
  private async pinnedBytes(connection: KnowledgeConnection, target: string, limit: number, identity?: { dev: number; ino: number }): Promise<Buffer> {
    if (!this.storagePython) return fail('知识库安全读取运行资源不可用，请更新工作台', 'STORAGE_UNAVAILABLE', 500);
    const result = await windowsSafeIO(this.storagePython, { operation: 'read', root: connection.root, rootIdentity: connection.rootIdentity ? [connection.rootIdentity.dev, connection.rootIdentity.ino] : undefined, parent: path.dirname(target), name: path.basename(target), identity: identity ? [identity.dev, identity.ino] : undefined, limit }, { maxOutput: limit * 2 + 4096 });
    if (typeof result.content !== 'string') return fail('安全读取未返回正文', 'PATH_UNREADABLE', 403);
    return Buffer.from(result.content, 'base64');
  }
  async sortPreference(): Promise<{ order: KnowledgeSort }> {
    const file = path.join(path.dirname(this.metadata), 'knowledge-sort-preference.json');
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink()) return fail('排序配置必须为独立文件', 'CONFIG_INVALID', 500);
      const value: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).join(',') !== 'order' || !['name', 'modified'].includes((value as { order?: unknown }).order as string)) return fail('排序配置损坏', 'CONFIG_INVALID', 500);
      return value as { order: KnowledgeSort };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { order: 'name' };
      if (error instanceof KnowledgeLibraryError) throw error;
      return fail('无法读取知识库排序设置', 'CONFIG_UNREADABLE', 500);
    }
  }
  async saveSortPreference(input: unknown): Promise<{ order: KnowledgeSort }> {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).join(',') !== 'order' || !['name', 'modified'].includes((input as { order?: unknown }).order as string)) return fail('排序只接受 name 或 modified', 'INVALID_SORT_PREFERENCE');
    const order = (input as { order: KnowledgeSort }).order;
    await this.mutate(async () => {
      const file = path.join(path.dirname(this.metadata), 'knowledge-sort-preference.json');
      await fs.mkdir(path.dirname(file), { recursive: true });
      try { const stat = await fs.lstat(file); if (!stat.isFile() || stat.isSymbolicLink()) return fail('排序配置必须为独立文件', 'CONFIG_INVALID', 500); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const temporary = `${file}.${randomUUID()}.tmp`;
      await fs.writeFile(temporary, JSON.stringify({ order }), { mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, file);
    });
    return { order };
  }
  async usageRules(source: "obsidian" | "feishu" = "obsidian"): Promise<string> {
    if (!["obsidian", "feishu"].includes(source)) return fail("知识库来源无效", "INVALID_RULES");
    const file = path.join(path.dirname(this.metadata), source === "obsidian" ? "knowledge-usage-rules.json" : "feishu-knowledge-usage-rules.json");
    try {
      if ((await fs.lstat(file)).isSymbolicLink()) return fail("知识库规则配置不能指向外部文件", "CONFIG_INVALID", 500);
      const value: unknown = JSON.parse(await fs.readFile(file, "utf8"));
      if (!value || typeof value !== "object" || typeof (value as { rules?: unknown }).rules !== "string") return fail("知识库规则配置损坏", "CONFIG_INVALID", 500);
      return (value as { rules: string }).rules;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error; }
  }
  async saveUsageRules(input: unknown): Promise<{ rules: string }> {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).sort().join(",") !== "rules,source" || !["obsidian", "feishu"].includes(String((input as { source?: unknown }).source)) || typeof (input as { rules?: unknown }).rules !== "string" || (input as { rules: string }).rules.length > 20_000) return fail("规则需为不超过 20000 字符的正文", "INVALID_RULES");
    const rules = (input as { rules: string }).rules;
    const source = (input as { source: "obsidian" | "feishu" }).source;
    await this.mutate(async () => {
      await fs.mkdir(path.dirname(this.metadata), { recursive: true });
      const file = path.join(path.dirname(this.metadata), source === "obsidian" ? "knowledge-usage-rules.json" : "feishu-knowledge-usage-rules.json");
      try { if ((await fs.lstat(file)).isSymbolicLink()) return fail("知识库规则配置不能指向外部文件", "CONFIG_INVALID", 500); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(temporary, JSON.stringify({ rules }), { mode: 0o600, flag: "wx" });
      await fs.rename(temporary, file);
    });
    return { rules: await this.usageRules(source) };
  }
  private async registry(): Promise<KnowledgeLibraryRegistry> {
    let raw: string;
    try {
      const stat = await fs.lstat(this.metadata);
      if (!stat.isFile() || stat.isSymbolicLink()) return fail("连接配置必须为独立文件", "CONFIG_INVALID", 500);
      raw = await fs.readFile(this.metadata, "utf8");
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 2, activeId: null, libraries: [], activationNonce: "legacy" }; if (error instanceof KnowledgeLibraryError) throw error; return fail("无法读取知识库连接配置", "CONFIG_UNREADABLE", 500); }
    try {
      const parsed = JSON.parse(raw);
      if (parsed === null) return { version: 2, activeId: null, libraries: [], activationNonce: "legacy" };
      if (parsed.version !== 2) {
        const connection = this.parse(parsed);
        const id = knowledgeConnectionScope(connection);
        return { version: 2, activeId: id, libraries: [{ ...connection, id, authorizationRevision: "legacy" }], activationNonce: "legacy" };
      }
      if (Object.keys(parsed).sort().join(',') !== 'activationNonce,activeId,libraries,version' || typeof parsed.activationNonce !== 'string' || !parsed.activationNonce || !Array.isArray(parsed.libraries) || parsed.libraries.length > 32 || !(parsed.activeId === null || typeof parsed.activeId === 'string')) throw new Error('registry');
      const libraries = parsed.libraries.map((item: unknown) => {
        const connection = this.parse(item, true);
        if (!connection.id || !connection.authorizationRevision || !connection.rootIdentity && connection.authorizationRevision !== 'legacy') throw new Error('identity');
        return connection;
      });
      if (new Set(libraries.map((item: KnowledgeConnection) => item.id)).size !== libraries.length || new Set(libraries.map((item: KnowledgeConnection) => item.root)).size !== libraries.length || parsed.activeId !== null && !libraries.some((item: KnowledgeConnection) => item.id === parsed.activeId)) throw new Error('registry');
      return { ...parsed, libraries };
    } catch { return fail("知识库连接配置损坏，请重新登记", "CONFIG_INVALID", 500); }
  }
  private async load(): Promise<KnowledgeConnection | null> {
    const registry = await this.registry();
    const connection = registry.libraries.find(item => item.id === registry.activeId);
    return connection ? { ...connection, activationNonce: registry.activationNonce } : null;
  }
  private async persist(registry: KnowledgeLibraryRegistry) {
    await fs.mkdir(path.dirname(this.metadata), { recursive: true });
    try { if ((await fs.lstat(this.metadata)).isSymbolicLink()) return fail("连接配置不能指向外部文件", "CONFIG_INVALID", 500); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    // 仅用户登记、激活或撤销时写入；旧单连接读取不触发迁移。
    for (const connection of registry.libraries) delete connection.activationNonce;
    const temporary = `${this.metadata}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(registry, null, 2), { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, this.metadata);
  }
  private parse(input: unknown, stored = false): KnowledgeConnection {
    if (!input || typeof input !== "object" || Array.isArray(input)) return fail("连接参数无效", "INVALID_CONNECTION");
    const record = input as Record<string, unknown>;
    if (Object.keys(record).filter(key => !stored || !["id", "rootIdentity", "authorizationRevision"].includes(key)).sort().join(",") !== "allowedDirectories,enabled,readonly,root" || typeof record.root !== "string" || !path.isAbsolute(record.root) || record.root.includes("\0") || typeof record.enabled !== "boolean" || record.readonly !== true || !Array.isArray(record.allowedDirectories) || !record.allowedDirectories.length || record.allowedDirectories.length > 32) return fail("需明确库根、允许目录、启用状态和只读授权", "INVALID_CONNECTION");
    if (record.root.split(path.sep).filter(Boolean).some(sensitive)) return fail("库根不能指向隐藏或凭据目录", "PATH_FORBIDDEN", 403);
    if (stored && (typeof record.id !== 'string' || !record.id || typeof record.authorizationRevision !== 'string' || !record.authorizationRevision || record.rootIdentity !== undefined && (!record.rootIdentity || typeof record.rootIdentity !== 'object' || !Number.isSafeInteger((record.rootIdentity as { dev: number }).dev) || !Number.isSafeInteger((record.rootIdentity as { ino: number }).ino)))) return fail('库身份无效', 'CONFIG_INVALID', 500);
    return { ...(stored ? { id: record.id as string, authorizationRevision: record.authorizationRevision as string, rootIdentity: record.rootIdentity as KnowledgeConnection['rootIdentity'] } : {}), root: path.resolve(record.root), allowedDirectories: [...new Set(record.allowedDirectories.map(relative))], enabled: record.enabled, readonly: true };
  }
  private async resolve(connection: KnowledgeConnection, rel?: string, type?: "directory" | "file") {
    const target = rel ? path.join(connection.root, rel) : connection.root;
    try {
      const root = await fs.realpath(connection.root);
      if (root !== connection.root) return fail("库根包含符号链接，请选择真实目录", "SYMLINK_FORBIDDEN", 403);
      const resolved = await fs.realpath(target);
      if (!inside(root, resolved) || resolved !== target) return fail("符号链接或库外路径已拒绝", "SYMLINK_FORBIDDEN", 403);
      const stat = await fs.lstat(target);
      if (stat.isSymbolicLink() || (type === "directory" && !stat.isDirectory()) || (type === "file" && !stat.isFile())) return fail("路径类型无效", "INVALID_FILE_TYPE");
      return { target, stat };
    } catch (error) {
      if (error instanceof KnowledgeLibraryError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return fail("知识库目录或文件不存在", "PATH_MISSING", 404);
      return fail("知识库路径不可访问，请检查本机权限", "PATH_UNREADABLE", 403);
    }
  }
  private async validate(connection: KnowledgeConnection) {
    const { stat } = await this.resolve(connection, undefined, "directory");
    if (connection.rootIdentity && (connection.rootIdentity.dev !== stat.dev || connection.rootIdentity.ino !== stat.ino)) return fail("知识库根目录身份已变化，请重新登记", "ROOT_IDENTITY_CHANGED", 403);
    for (const directory of connection.allowedDirectories) await this.resolve(connection, directory, "directory");
  }
  async status() {
    const connection = await this.load();
    if (!connection) return { configured: false, connection: null, health: { ok: false, code: "NOT_CONFIGURED", error: "尚未登记知识库" } };
    try { await this.validate(connection); return { configured: true, connection, health: { ok: true } }; }
    catch (error) { if (!(error instanceof KnowledgeLibraryError)) throw error; return { configured: true, connection, health: { ok: false, code: error.code, error: error.message } }; }
  }
  private mutate(action: () => Promise<void>) {
    const result = this.mutations.then(action); this.mutations = result.catch(() => undefined); return result;
  }
  /** 兼容单连接调用：登记当前库并明确激活，不清除其他库。 */
  async register(input: unknown) { return this.registerLibrary(input, true); }
  /** 新增或更新库授权；默认仅登记，需单独激活。 */
  async registerLibrary(input: unknown, activate = false) {
    const connection = this.parse(input);
    await this.validate(connection);
    const { stat } = await this.resolve(connection, undefined, "directory");
    await this.mutate(async () => {
      const registry = await this.registry();
      const existing = registry.libraries.find(item => item.root === connection.root);
      if (!existing && registry.libraries.length >= 32) return fail('最多登记 32 个知识库', 'LIBRARY_LIMIT');
      const entry = { ...connection, id: existing && (!existing.rootIdentity || existing.rootIdentity.dev === stat.dev && existing.rootIdentity.ino === stat.ino) ? existing.id! : randomUUID(), authorizationRevision: randomUUID(), rootIdentity: { dev: stat.dev, ino: stat.ino } };
      registry.libraries = [...registry.libraries.filter(item => item.root !== entry.root), entry];
      if (activate || existing && registry.activeId === existing.id) registry.activeId = entry.id;
      registry.activationNonce = randomUUID();
      await this.persist(registry);
    });
    return this.status();
  }
  async libraries() {
    const registry = await this.registry();
    return { activeId: registry.activeId, libraries: await Promise.all(registry.libraries.map(async connection => {
      try { await this.validate(connection); return { ...connection, health: { ok: true } }; }
      catch (error) { if (!(error instanceof KnowledgeLibraryError)) throw error; return { ...connection, health: { ok: false, code: error.code, error: error.message } }; }
    })) };
  }
  async activateLibrary(id: unknown) {
    if (typeof id !== 'string') return fail('请选择已登记的知识库', 'INVALID_LIBRARY');
    await this.mutate(async () => {
      const registry = await this.registry(); const connection = registry.libraries.find(item => item.id === id);
      if (!connection) return fail('知识库未登记', 'LIBRARY_MISSING', 404);
      await this.validate(connection);
      registry.activeId = id; registry.activationNonce = randomUUID(); await this.persist(registry);
    });
    return this.status();
  }
  async removeLibrary(id: unknown) {
    if (typeof id !== 'string') return fail('请选择已登记的知识库', 'INVALID_LIBRARY');
    await this.mutate(async () => {
      const registry = await this.registry();
      if (!registry.libraries.some(item => item.id === id)) return fail('知识库未登记', 'LIBRARY_MISSING', 404);
      registry.libraries = registry.libraries.filter(item => item.id !== id);
      if (registry.activeId === id) registry.activeId = null;
      registry.activationNonce = randomUUID(); await this.persist(registry);
    });
    return this.status();
  }
  async remove() {
    const registry = await this.registry();
    if (registry.activeId) return this.removeLibrary(registry.activeId);
    return this.status();
  }
  async referenceConnection(libraryId: unknown, authorizationRevision: unknown): Promise<KnowledgeConnection> {
    if (typeof libraryId !== 'string' || typeof authorizationRevision !== 'string') return fail('引用缺少知识库授权身份，请重新选择', 'REFERENCE_CONTEXT_CHANGED', 403);
    const registry = await this.registry();
    const connection = registry.libraries.find(item => item.id === libraryId);
    if (!connection?.enabled || connection.authorizationRevision !== authorizationRevision) return fail('引用知识库授权已变化或撤销，请重新选择', 'REFERENCE_CONTEXT_CHANGED', 403);
    await this.validate(connection);
    return connection;
  }
  async readFromLibrary(libraryId: unknown, authorizationRevision: unknown, value: unknown) {
    const connection = await this.referenceConnection(libraryId, authorizationRevision);
    const result = await this.readWith(connection, this.allowed(connection, value));
    await this.referenceConnection(libraryId, authorizationRevision);
    return result;
  }
  private async authorized() {
    const connection = await this.load();
    if (!connection) return fail("尚未登记知识库", "NOT_CONFIGURED", 403);
    if (!connection.enabled) return fail("知识库未启用", "NOT_ENABLED", 403);
    await this.validate(connection); return connection;
  }
  async assertConnection(expected: KnowledgeConnection) {
    const current = await this.load();
    if (!current?.enabled || JSON.stringify(current) !== JSON.stringify(expected)) return fail("巡检期间知识库连接已切换或授权已撤销，请重新运行", "CONNECTION_CHANGED", 403);
    await this.validate(expected);
  }
  private allowed(connection: KnowledgeConnection, value: unknown) {
    const rel = relative(value);
    if (!connection.allowedDirectories.some((dir) => dir === "." || rel === dir || rel.startsWith(dir + "/"))) return fail("路径不在已授权目录内", "PATH_FORBIDDEN", 403);
    return rel;
  }
  /** 校验单次确认的新页目标，不改变只读连接或授予模型写权限。 */
  async validateCreateTarget(value: unknown, expected: KnowledgeConnection): Promise<KnowledgeCreateTarget> {
    await this.assertConnection(expected);
    const rel = this.allowed(expected, value);
    if (!rel.endsWith(".md") || rel.split("/").some((part) => /[\x00-\x1f\x7f<>:"|?*]/.test(part) || /[.\s]$/.test(part) || /^\s/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) return fail("新知识页需要合法的 .md 相对路径", "INVALID_CREATE_PATH");
    const { stat: rootStat } = await this.resolve(expected, undefined, "directory");
    const parentRel = path.posix.dirname(rel);
    const { target: parent, stat: parentStat } = await this.resolve(expected, parentRel === "." ? undefined : parentRel, "directory");
    const target = path.join(expected.root, rel);
    try { await fs.lstat(target); return fail("目标已存在，请重新选择新文件名；现有文件不会覆盖", "TARGET_EXISTS"); }
    catch (error) { if (error instanceof KnowledgeLibraryError) throw error; if ((error as NodeJS.ErrnoException).code !== "ENOENT") return fail("无法检查新页目标", "PATH_UNREADABLE", 403); }
    await this.assertConnection(expected);
    return { path: rel, target, parent, rootIdentity: { dev: rootStat.dev, ino: rootStat.ino }, parentIdentity: { dev: parentStat.dev, ino: parentStat.ino } };
  }
  /** 读取单次追加的既有目标；严格保留 UTF-8 原字节，不开放通用写权限。 */
  async snapshotAppendTarget(value: unknown, expected: KnowledgeConnection): Promise<KnowledgeAppendTarget> {
    await this.assertConnection(expected);
    const rel = this.allowed(expected, value);
    if (!rel.toLowerCase().endsWith(".md")) return fail("追加目标需要是现存 Markdown 文件", "INVALID_FILE_TYPE");
    const { stat: rootStat } = await this.resolve(expected, undefined, "directory");
    const parentRel = path.posix.dirname(rel);
    const { target: parent, stat: parentStat } = await this.resolve(expected, parentRel === "." ? undefined : parentRel, "directory");
    const { target } = await this.resolve(expected, rel, "file");
    if (process.platform === 'win32') {
      const before = await fs.lstat(target);
      const bytes = await this.pinnedBytes(expected, target, KNOWLEDGE_LIMITS.fileBytes, before);
      let content: string;
      try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
      catch { return fail('已有知识页不是有效的 UTF-8 文字', 'TARGET_INVALID_UTF8'); }
      await this.assertConnection(expected);
      const freshRoot = await this.resolve(expected, undefined, 'directory');
      const freshParent = await this.resolve(expected, parentRel === '.' ? undefined : parentRel, 'directory');
      const current = await this.resolve(expected, rel, 'file');
      if (rootStat.dev !== freshRoot.stat.dev || rootStat.ino !== freshRoot.stat.ino || parentStat.dev !== freshParent.stat.dev || parentStat.ino !== freshParent.stat.ino || before.dev !== current.stat.dev || before.ino !== current.stat.ino || before.mtimeMs !== current.stat.mtimeMs || before.ctimeMs !== current.stat.ctimeMs) return fail('读取期间知识页或父目录已变化，请重新预览', 'TARGET_CHANGED');
      return { path: rel, target, parent, rootIdentity: { dev: rootStat.dev, ino: rootStat.ino }, parentIdentity: { dev: parentStat.dev, ino: parentStat.ino }, identity: { dev: before.dev, ino: before.ino }, bytes, content };
    }
    const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await handle.stat();
      if (!before.isFile()) return fail("追加目标需要是普通文件", "INVALID_FILE_TYPE");
      if (before.nlink !== 1) return fail("追加目标存在硬链接，请选择独立知识页", "HARDLINK_FORBIDDEN", 403);
      if (before.size > KNOWLEDGE_LIMITS.fileBytes) return fail("文件超过读取上限（1 MiB）", "FILE_TOO_LARGE", 413);
      const buffer = Buffer.alloc(KNOWLEDGE_LIMITS.fileBytes + 1); let total = 0;
      while (total < buffer.length) { const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null); if (!bytesRead) break; total += bytesRead; }
      const after = await handle.stat(); const current = await this.resolve(expected, rel, "file");
      if (total > KNOWLEDGE_LIMITS.fileBytes) return fail("文件超过读取上限（1 MiB）", "FILE_TOO_LARGE", 413);
      if (before.dev !== after.dev || before.ino !== after.ino || after.dev !== current.stat.dev || after.ino !== current.stat.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) return fail("读取期间知识页已变化，请重新预览", "TARGET_CHANGED");
      const bytes = buffer.subarray(0, total); let content: string;
      try { content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
      catch { return fail("已有知识页不是有效的 UTF-8 文字", "TARGET_INVALID_UTF8"); }
      await this.assertConnection(expected);
      const freshRoot = await this.resolve(expected, undefined, "directory");
      const freshParent = await this.resolve(expected, parentRel === "." ? undefined : parentRel, "directory");
      if (rootStat.dev !== freshRoot.stat.dev || rootStat.ino !== freshRoot.stat.ino || parentStat.dev !== freshParent.stat.dev || parentStat.ino !== freshParent.stat.ino) return fail("知识页父目录已变化，请重新预览", "TARGET_CHANGED");
      return { path: rel, target, parent, rootIdentity: { dev: rootStat.dev, ino: rootStat.ino }, parentIdentity: { dev: parentStat.dev, ino: parentStat.ino }, identity: { dev: after.dev, ino: after.ino }, bytes, content };
    } finally { await handle.close(); }
  }
  private async entries(connection: KnowledgeConnection, directory: string) {
    const { target } = await this.resolve(connection, directory, "directory");
    try { return await fs.opendir(target); } catch { return fail("目录不可读取", "PATH_UNREADABLE", 403); }
  }
  async list(directory: unknown, expected?: KnowledgeConnection) {
    if (expected) await this.assertConnection(expected);
    const connection = expected ?? await this.authorized();
    const rel = this.allowed(connection, directory);
    const entries: KnowledgeEntry[] = []; let scanned = 0; let truncated = false;
    for await (const item of await this.entries(connection, rel)) {
      if (++scanned > KNOWLEDGE_LIMITS.scanned) { truncated = true; break; }
      if (sensitive(item.name) || (!item.isDirectory() && !item.name.toLowerCase().endsWith(".md"))) continue;
      const file = rel === "." ? item.name : `${rel}/${item.name}`;
      const { stat } = await this.resolve(connection, file);
      if (!stat.isDirectory() && !stat.isFile()) continue;
      entries.push({ path: file, name: item.name, type: stat.isDirectory() ? "directory" : "file", ...(stat.isFile() ? { size: stat.size, modifiedAt: stat.mtime.toISOString() } : {}) });
    }
    if (expected) await this.assertConnection(expected);
    return { entries: sortKnowledgeEntries(entries).slice(0, KNOWLEDGE_LIMITS.results), scanned: Math.min(scanned, KNOWLEDGE_LIMITS.scanned), truncated: truncated || entries.length > KNOWLEDGE_LIMITS.results };
  }
  /** 阅读目录专用：完整扫描后排序分页；自动化仍使用原有有界 list。 */
  async listPage(directory: unknown, input: { order: KnowledgeSort; cursor?: string; activationNonce?: string }) {
    if (!input || !['name', 'modified'].includes(input.order) || (input.activationNonce !== undefined && typeof input.activationNonce !== 'string')) return fail('目录排序参数无效', 'INVALID_DIRECTORY_PAGE');
    let previous: { snapshot: string; offset: number } | undefined;
    if (input.cursor !== undefined) {
      try {
        if (typeof input.cursor !== 'string' || input.cursor.length > 1000) throw new Error('cursor');
        previous = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'));
        if (!previous || Object.keys(previous).sort().join(',') !== 'offset,snapshot' || !/^[a-f0-9]{64}$/.test(previous.snapshot) || !Number.isSafeInteger(previous.offset) || previous.offset <= 0 || previous.offset % KNOWLEDGE_LIMITS.results !== 0) throw new Error('cursor');
      } catch { return fail('目录分页标识无效，请刷新目录', 'INVALID_DIRECTORY_PAGE'); }
    }
    const connection = await this.authorized();
    if (input.activationNonce !== undefined && input.activationNonce !== connection.activationNonce) return fail('知识库连接已变化，请刷新目录', 'CONNECTION_CHANGED', 403);
    await this.assertConnection(connection);
    const rel = this.allowed(connection, directory);
    const before = await this.resolve(connection, rel, 'directory');
    const entries: KnowledgeEntry[] = []; let scanned = 0;
    for await (const item of await this.entries(connection, rel)) {
      if (++scanned > KNOWLEDGE_LIMITS.scanned) return fail('此目录超过 2000 项，无法完成全目录排序；请缩小授权目录或进入子目录。', 'DIRECTORY_SCAN_LIMIT', 413);
      if (sensitive(item.name) || (!item.isDirectory() && !item.name.toLowerCase().endsWith('.md'))) continue;
      const file = rel === '.' ? item.name : `${rel}/${item.name}`;
      const { stat } = await this.resolve(connection, file);
      if (!stat.isDirectory() && !stat.isFile()) continue;
      entries.push({ path: file, name: item.name, type: stat.isDirectory() ? 'directory' : 'file', ...(stat.isFile() ? { size: stat.size, modifiedAt: stat.mtime.toISOString() } : {}) });
    }
    await this.assertConnection(connection);
    const after = await this.resolve(connection, rel, 'directory');
    if (before.stat.dev !== after.stat.dev || before.stat.ino !== after.stat.ino || before.stat.mtimeMs !== after.stat.mtimeMs || before.stat.ctimeMs !== after.stat.ctimeMs) return fail('目录读取期间已变化，请刷新后重试', 'DIRECTORY_CHANGED');
    const sorted = sortKnowledgeEntries(entries, input.order);
    const snapshot = createHash('sha256').update(JSON.stringify([knowledgeConnectionScope(connection), connection.activationNonce, rel, input.order, sorted])).digest('hex');
    if (previous && (previous.snapshot !== snapshot || previous.offset >= sorted.length)) return fail('目录或排序已变化，请刷新后重新加载', 'DIRECTORY_CHANGED');
    const offset = previous?.offset ?? 0, end = offset + KNOWLEDGE_LIMITS.results;
    return { entries: sorted.slice(offset, end), scanned, total: sorted.length, nextCursor: end < sorted.length ? Buffer.from(JSON.stringify({ snapshot, offset: end })).toString('base64url') : null };
  }
  private async readWith(connection: KnowledgeConnection, rel: string) {
    if (!rel.toLowerCase().endsWith(".md")) return fail("仅可读取 Markdown 文件", "INVALID_FILE_TYPE");
    const { target, stat: resolved } = await this.resolve(connection, rel, "file");
    if (process.platform === 'win32') {
      const bytes = await this.pinnedBytes(connection, target, KNOWLEDGE_LIMITS.fileBytes, resolved);
      return { path: rel, name: path.basename(rel), content: bytes.toString('utf8'), size: bytes.length, modifiedAt: resolved.mtime.toISOString() };
    }
    const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return fail("仅可读取普通文件", "INVALID_FILE_TYPE");
      const current = await this.resolve(connection, rel, "file");
      if (current.stat.dev !== stat.dev || current.stat.ino !== stat.ino) return fail("读取期间文件路径发生变化，请重试", "PATH_CHANGED", 403);
      if (stat.size > KNOWLEDGE_LIMITS.fileBytes) return fail("文件超过读取上限（1 MiB）", "FILE_TOO_LARGE", 413);
      const buffer = Buffer.alloc(KNOWLEDGE_LIMITS.fileBytes + 1);
      let total = 0;
      while (total < buffer.length) { const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null); if (!bytesRead) break; total += bytesRead; }
      if (total > KNOWLEDGE_LIMITS.fileBytes) return fail("文件超过读取上限（1 MiB）", "FILE_TOO_LARGE", 413);
      return { path: rel, name: path.basename(rel), content: buffer.subarray(0, total).toString("utf8"), size: total, modifiedAt: stat.mtime.toISOString() };
    } finally { await handle.close(); }
  }
  async read(value: unknown, expected?: KnowledgeConnection) {
    if (expected) await this.assertConnection(expected);
    const connection = expected ?? await this.authorized();
    const result = await this.readWith(connection, this.allowed(connection, value));
    if (expected) await this.assertConnection(expected);
    return result;
  }
  async asset(value: unknown, expectedScope?: unknown): Promise<{ data: Uint8Array; contentType: string }> {
    let connection: KnowledgeConnection;
    if (expectedScope === undefined) connection = await this.authorized();
    else {
      const registry = await this.registry(); const selected = registry.libraries.find(item => knowledgeConnectionScope(item) === expectedScope);
      if (typeof expectedScope !== 'string' || !selected?.enabled) return fail('图片所属知识库授权已撤销或变化，请刷新原文', 'ASSET_SCOPE_CHANGED', 403);
      connection = await this.referenceConnection(selected.id, selected.authorizationRevision);
    }
    const rel = this.allowed(connection, value);
    const mime: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
    const contentType = mime[path.posix.extname(rel).toLowerCase()];
    if (!contentType) return fail('当前只支持库内 PNG、JPEG、GIF 和 WebP 图片', 'ASSET_TYPE_UNSUPPORTED');
    const { target } = await this.resolve(connection, rel, 'file');
    if (process.platform === 'win32') {
      const data = await this.pinnedBytes(connection, target, 10 * 1024 * 1024);
      if (expectedScope === undefined) await this.assertConnection(connection); else await this.referenceConnection(connection.id, connection.authorizationRevision);
      const valid = contentType === 'image/png' ? data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : contentType === 'image/jpeg' ? data[0] === 255 && data[1] === 216 && data[2] === 255
        : contentType === 'image/gif' ? /^(GIF87a|GIF89a)$/.test(data.subarray(0, 6).toString('ascii'))
        : data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP';
      if (!valid) return fail('图片内容与文件类型不匹配', 'ASSET_INVALID');
      return { data, contentType };
    }
    const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await handle.stat();
      if (before.nlink !== 1) return fail('图片必须是独立普通文件，不能使用硬链接', 'ASSET_HARDLINK_FORBIDDEN', 403);
      if (!before.isFile() || before.size > 10 * 1024 * 1024) return fail('图片超过 10 MiB 读取上限', 'ASSET_TOO_LARGE', 413);
      const bytes = Buffer.alloc(before.size + 1); let total = 0;
      while (total < bytes.length) { const next = await handle.read(bytes, total, bytes.length - total, null); if (!next.bytesRead) break; total += next.bytesRead; }
      const after = await handle.stat(); const current = await this.resolve(connection, rel, 'file');
      if (total !== before.size || before.ino !== after.ino || before.dev !== after.dev || after.ino !== current.stat.ino || after.dev !== current.stat.dev || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) return fail('图片读取期间发生变化，请刷新后重试', 'ASSET_CHANGED', 403);
      if (expectedScope === undefined) await this.assertConnection(connection);
      else await this.referenceConnection(connection.id, connection.authorizationRevision);
      const data = bytes.subarray(0, total);
      const valid = contentType === 'image/png' ? data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : contentType === 'image/jpeg' ? data[0] === 255 && data[1] === 216 && data[2] === 255
        : contentType === 'image/gif' ? /^(GIF87a|GIF89a)$/.test(data.subarray(0, 6).toString('ascii'))
        : data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP';
      if (!valid) return fail('图片内容与文件类型不匹配', 'ASSET_INVALID');
      return { data, contentType };
    } finally { await handle.close(); }
  }
  async search(query: unknown, expected?: KnowledgeConnection) {
    if (typeof query !== "string" || !query.trim() || query.length > KNOWLEDGE_LIMITS.queryLength) return fail("搜索词需为 1—200 个字符", "INVALID_QUERY");
    if (expected) await this.assertConnection(expected);
    const connection = expected ?? await this.authorized(); const needle = query.trim().toLowerCase();
    const queue = connection.allowedDirectories.filter((dir, index, all) => !all.some((other, n) => n !== index && (other === "." || dir.startsWith(other + "/"))));
    const results: { path: string; name: string; snippet: string }[] = []; let scanned = 0; let truncated = false;
    outer: while (queue.length) {
      const directory = queue.shift()!;
      for await (const item of await this.entries(connection, directory)) {
        if (expected) await this.assertConnection(expected);
        if (++scanned > KNOWLEDGE_LIMITS.scanned) { truncated = true; break outer; }
        if (sensitive(item.name)) continue;
        const rel = directory === "." ? item.name : `${directory}/${item.name}`;
        if (item.isSymbolicLink()) return fail("搜索遇到符号链接，请移出授权目录", "SYMLINK_FORBIDDEN", 403);
        if (item.isDirectory()) { await this.resolve(connection, rel, "directory"); queue.push(rel); continue; }
        if (!item.isFile() || !item.name.toLowerCase().endsWith(".md")) continue;
        const file = await this.readWith(connection, rel);
        const position = file.content.toLowerCase().indexOf(needle);
        if (position < 0 && !file.name.toLowerCase().includes(needle)) continue;
        results.push({ path: rel, name: file.name, snippet: file.content.slice(Math.max(0, position - 60), Math.max(0, position - 60) + 240) });
        if (results.length >= KNOWLEDGE_LIMITS.results) { truncated = true; break outer; }
      }
    }
    if (expected) await this.assertConnection(expected);
    return { results, scanned: Math.min(scanned, KNOWLEDGE_LIMITS.scanned), truncated };
  }
}
