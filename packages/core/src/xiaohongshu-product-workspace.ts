import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import type { BaiduNetdiskUploadService } from "./baidu-netdisk-upload.js";

export class ProductWorkspaceError extends Error {
  constructor(message: string, readonly code?: "EXTERNAL_RESULT_UNKNOWN") { super(message); }
}
export interface ProductSettings {
  mcp: { url: string; tokenConfigured: boolean };
  upload: { clientId: string; accessTokenConfigured: boolean };
  qianfan: { bitBrowserUrl: string; windowId: string; shopName: string };
  feishu: { appId: string; appToken: string; productTableId: string; skuTableId: string };
  capabilities: { secretStorage: boolean };
}
export interface ProductSettingsHooks {
  read(): Promise<ProductSettings>;
  update(input: unknown): Promise<ProductSettings>;
  setSecret(input: unknown): Promise<unknown>;
  check(target: "mcp" | "upload" | "qianfan"): Promise<{ status: string; message: string }>;
  mcpCall?(tool: string, args: Record<string, unknown>): Promise<unknown>;
}
export interface ProductTemplate { id: string; name: string; previewUrl: string; referencePath: string; custom: boolean }
export interface ProductTemplateSet extends ProductTemplate { images: ProductTemplate[] }
export function groupProductTemplates(templates: ProductTemplate[]): ProductTemplateSet[] {
  const groups = new Map<string, ProductTemplateSet>();
  for (const template of templates) {
    const name = template.name.split(/\s*·\s*/, 1)[0].trim();
    const group = groups.get(name);
    if (group) { group.images.push(template); group.custom = group.custom && template.custom; }
    else groups.set(name, { ...template, name, images: [template] });
  }
  return [...groups.values()];
}
export interface ProductWorkspaceOptions {
  appDataDir: string;
  managedCodexHome: string;
  resourcesDir: string;
  configPath?: string;
  getProjectRoot(projectId: string): Promise<string>;
  settings: ProductSettingsHooks;
  upload?: BaiduNetdiskUploadService;
}
const builtins = [["blue-orange", "蓝白＋亮橙"], ["purple-yellow", "紫白＋亮黄"], ["teal-coral", "青绿＋珊瑚橙"],
  ["college", "蓝黄学院 · 大字卡片"], ["college-panel", "蓝黄学院 · 信息面板"], ["college-note", "蓝黄学院 · 便签拼贴"], ["editorial", "黑白杂志"]] as const;
export function insideDirectory(root: string, target: string) {
  const relative = path.relative(root, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
export function requestObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ProductWorkspaceError("请求格式无效。");
  return value as Record<string, unknown>;
}
export function requiredText(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim() || value.length > 4096 || /[\x00-\x1f]/.test(value)) throw new ProductWorkspaceError(`${label}无效。`);
  return value.trim();
}
export async function projectFile(getRoot: ProductWorkspaceOptions["getProjectRoot"], projectId: string, source: string) {
  const originalRoot = path.resolve(await getRoot(projectId));
  const root = await fs.realpath(originalRoot);
  const candidate = path.resolve(root, source);
  if (!insideDirectory(root, candidate) && !insideDirectory(originalRoot, candidate)) throw new ProductWorkspaceError("文件必须属于当前项目。");
  const file = await fs.realpath(candidate);
  if (!insideDirectory(root, file) || !(await fs.stat(file)).isFile()) throw new ProductWorkspaceError("文件必须属于当前项目。");
  for (const target of [candidate, file]) {
    if (path.relative(root, target).split(path.sep).some(segment => /^(?:\.git|\.ssh|\.aws|\.env.*)$|credentials|secrets|\.(?:key|pem)$/i.test(segment))) throw new ProductWorkspaceError("不能读取受保护文件。");
  }
  return file;
}
function imageType(bytes: Uint8Array) {
  const b = Buffer.from(bytes);
  if (b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return "png";
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return "jpg";
  if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "webp";
  throw new ProductWorkspaceError("请选择 PNG、JPEG 或 WebP 图片。");
}
export class XiaohongshuProductWorkspaceService {
  private readonly activeShares = new Set<string>();
  constructor(private readonly options: ProductWorkspaceOptions) {}
  private library() { return path.join(this.options.appDataDir, "product-workspace", "templates"); }
  private template(id: string, name: string, referencePath: string, custom: boolean): ProductTemplate {
    return { id, name, referencePath, custom, previewUrl: `/api/xiaohongshu-products/templates/${encodeURIComponent(id)}/preview` };
  }
  private async templates() {
    const result: ProductTemplate[] = [];
    for (const [id, name] of builtins) {
      const file = path.join(this.options.resourcesDir, "skills", "xiaohongshu-product-upload", "assets", "product-marketing", `${id}.png`);
      await fs.access(file);
      result.push(this.template(id, name, file, false));
    }
    let entries: string[];
    try { entries = await fs.readdir(this.library()); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return result; throw error; }
    for (const id of entries.filter(name => /^custom-[a-f0-9-]{36}$/.test(name)).sort()) {
      const folder = path.join(this.library(), id);
      const data = JSON.parse(await fs.readFile(path.join(folder, "template.json"), "utf8"));
      if (typeof data.name !== "string" || !["png", "jpg", "webp"].includes(data.extension)) throw new ProductWorkspaceError("模板登记损坏。");
      result.push(this.template(id, data.name, path.join(folder, `reference.${data.extension}`), true));
    }
    return result;
  }
  async workspace(projectId: string) {
    const root = await fs.realpath(await this.options.getProjectRoot(requiredText(projectId, "项目")));
    const binding = (name: string) => ({ name, path: path.join(this.options.managedCodexHome, "skills", name, "SKILL.md") });
    const configPath = this.options.configPath ?? path.join(this.options.appDataDir, "product-workspace", "config.json");
    await fs.mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
    const temporary = `${configPath}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(await this.options.settings.read(), null, 2), { mode: 0o600, flag: "wx" });
    await fs.rename(temporary, configPath);
    return {
      templates: groupProductTemplates(await this.templates()),
      bindings: {
        templates: binding("xiaohongshu-product-upload"),
        drive: binding("baidu-netdisk"),
        upload: binding("xiaohongshu-product-upload"),
        ops: binding("xiaohongshu-shop-ops")
      },
      outputDirectory: path.join(root, "商品"),
      configPath
    };
  }
  async addTemplate(input: unknown) {
    const data = requestObject(input);
    const name = requiredText(data.name, "模板名称");
    if (name.length > 80) throw new ProductWorkspaceError("模板名称最多 80 字。");
    const source = await projectFile(this.options.getProjectRoot, requiredText(data.projectId, "项目"), requiredText(data.referencePath, "参考图"));
    const handle = await fs.open(source, "r");
    let bytes: Buffer;
    try {
      if ((await handle.stat()).size > 20 * 1024 * 1024) throw new ProductWorkspaceError("参考图不能超过 20 MB。");
      bytes = await handle.readFile();
    } finally { await handle.close(); }
    const extension = imageType(bytes);
    const id = `custom-${randomUUID()}`;
    const folder = path.join(this.library(), id);
    await fs.mkdir(folder, { recursive: true });
    const file = path.join(folder, `reference.${extension}`);
    await fs.writeFile(file, bytes, { flag: "wx" });
    await fs.writeFile(path.join(folder, "template.json"), JSON.stringify({ name, extension }), { flag: "wx" });
    return this.template(id, name, file, true);
  }
  /** 自建模板移入模板库内的回收区（`.trash`），可手动找回；内置参考模板不能删除。 */
  async trashTemplate(id: string) {
    if (!/^custom-[a-f0-9-]{36}$/.test(id)) throw new ProductWorkspaceError("只能删除自建模板。");
    const folder = path.join(this.library(), id);
    try { await fs.access(path.join(folder, "template.json")); } catch { throw new ProductWorkspaceError("模板不存在或已删除。"); }
    const trash = path.join(this.library(), ".trash");
    await fs.mkdir(trash, { recursive: true });
    await fs.rename(folder, path.join(trash, `${id}-${Date.now()}`));
    return { trashed: true };
  }
  async preview(id: string) {
    const item = (await this.templates()).find(item => item.id === id);
    if (!item) throw new ProductWorkspaceError("模板不存在。");
    const root = await fs.realpath(item.custom ? this.library() : this.options.resourcesDir);
    const file = await fs.realpath(item.referencePath);
    if (!insideDirectory(root, file)) throw new ProductWorkspaceError("模板路径无效。");
    const bytes = await fs.readFile(file);
    const type = imageType(bytes);
    return { bytes, contentType: type === "jpg" ? "image/jpeg" : `image/${type}` };
  }
  async createBatch(input: unknown) {
    const data = requestObject(input);
    const name = requiredText(data.productName, "商品名称");
    if (name === "." || name === ".." || /[\\/:*?"<>|]/.test(name) || name.length > 100) throw new ProductWorkspaceError("商品名称不能包含路径字符。");
    const root = await fs.realpath(await this.options.getProjectRoot(requiredText(data.projectId, "项目")));
    let product = root;
    for (const segment of ["商品", name]) {
      product = path.join(product, segment);
      try { await fs.mkdir(product); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      if (!insideDirectory(root, await fs.realpath(product))) throw new ProductWorkspaceError("输出目录必须属于当前项目。");
    }
    const batch = path.join(product, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`);
    await fs.mkdir(batch);
    const directories = Object.fromEntries(await Promise.all(["主图", "详情图", "规格图"].map(async name => { const dir = path.join(batch, name); await fs.mkdir(dir); return [name, dir]; })));
    return { batchDirectory: batch, directories };
  }
  settings() { return this.options.settings.read(); }
  updateSettings(input: unknown) { return this.options.settings.update(input); }
  setSecret(input: unknown) { return this.options.settings.setSecret(input); }
  check(input: unknown) {
    const target = requestObject(input).target;
    if (target !== "mcp" && target !== "upload" && target !== "qianfan") throw new ProductWorkspaceError("检查目标无效。");
    return this.options.settings.check(target);
  }
  upload(input: unknown) {
    if (!this.options.upload) throw new ProductWorkspaceError("本地文件上传尚未配置。");
    return this.options.upload.upload(input);
  }
  async execute(projectId: string, operation: string, input: unknown): Promise<unknown> {
    const args = requestObject(input);
    switch (operation) {
      case "workspace": return { projectId, ...await this.workspace(projectId) };
      case "resolve_template": {
        const id = requiredText(args.id, "模板");
        const template = groupProductTemplates(await this.templates()).find(item => item.id === id || item.images.some(image => image.id === id));
        if (!template) throw new ProductWorkspaceError("所选模板已不存在，请刷新后重选。");
        const referencePaths = await Promise.all(template.images.map(async image => { await this.preview(image.id); return fs.realpath(image.referencePath); }));
        return { name: template.name, referencePath: referencePaths[0], referencePaths, outputDirectory: path.join(await fs.realpath(await this.options.getProjectRoot(projectId)), "商品") };
      }
      case "create_batch": return this.createBatch({ ...args, projectId });
      case "save_template": return this.addTemplate({ ...args, projectId });
      case "netdisk_upload": return this.upload({ ...args, projectId });
      case "check_connection": return this.check(args);
      case "mcp_call": {
        if (!this.options.settings.mcpCall) throw new ProductWorkspaceError("网盘 MCP 尚未配置。");
        const tool = requiredText(args.tool, "网盘工具");
        const payload = requestObject(args.arguments);
        if (tool === "file_sharelink_set") {
          if (args.confirmed !== true) throw new ProductWorkspaceError("创建分享前需确认本次资料与分享范围。");
          return this.shareOnce(projectId, payload, args.reconcile === undefined ? undefined : requestObject(args.reconcile));
        }
        return this.options.settings.mcpCall(tool, payload);
      }
      default: throw new ProductWorkspaceError("商品操作不支持。");
    }
  }
  private async shareOnce(projectId: string, args: Record<string, unknown>, reconcile?: Record<string, unknown>): Promise<unknown> {
    const call = (tool: string, payload: Record<string, unknown>) => this.options.settings.mcpCall!(tool, payload);
    const identity = (value: unknown, depth = 0): string | undefined => {
      if (depth > 6 || !value) return;
      if (typeof value === "string") { if (value.length > 65536) return; try { return identity(JSON.parse(value), depth + 1); } catch { return; } }
      if (Array.isArray(value)) { for (const item of value) { const found = identity(item, depth + 1); if (found) return found; } return; }
      if (typeof value === "object") {
        const record = value as Record<string, unknown>;
        for (const name of ["uk", "user_id", "baidu_name"]) if (typeof record[name] === "string" || typeof record[name] === "number") return `${name}:${record[name]}`;
        for (const item of Object.values(record)) { const found = identity(item, depth + 1); if (found) return found; }
      }
      return;
    };
    const account = identity(await call("user_info", {}));
    if (!account) throw new ProductWorkspaceError("无法确认网盘账号，请先检查连接。");
    const canonical = JSON.stringify(Object.fromEntries(Object.entries(args).sort(([a], [b]) => a.localeCompare(b))));
    const key = createHash("sha256").update(JSON.stringify([projectId, account, canonical])).digest("hex");
    const directory = path.join(this.options.appDataDir, "product-workspace", "share-requests");
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, `${key}.json`);
    if (this.activeShares.has(key)) throw new ProductWorkspaceError("此分享正在提交，请等待当前操作结束后回查。");
    this.activeShares.add(key);
    try {
      let previous: { status: string; result?: unknown } | undefined;
      try { previous = JSON.parse(await fs.readFile(file, "utf8")); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (reconcile) {
        const previousInvalid = previous?.status === "responded" && !verifiedShareResult(previous.result, args, true).ok;
        if (!previous || (!["unknown", "submitting"].includes(previous.status) && !previousInvalid)) throw new ProductWorkspaceError("此分享没有需要回查的未知提交。");
        if (Object.keys(reconcile).some(key => !["confirmed", "outcome", "note", "url", "extractCode"].includes(key)) || reconcile.confirmed !== true) throw new ProductWorkspaceError("请先由用户确认本次账号与资料的实际回查结果。");
        const note = requiredText(reconcile.note, "回查依据");
        if (note.length > 512) throw new ProductWorkspaceError("回查依据最多 512 字。");
        let result: unknown;
        let status: string;
        if (reconcile.outcome === "exists") {
          const extractCode = reconcile.extractCode;
          const expectedPwd = expectedSharePwd(args);
          if (!expectedPwd) throw new ProductWorkspaceError("原分享请求缺少可核对提取码，请先核对原记录。");
          if (typeof extractCode !== "string" || !/^[A-Za-z0-9]{4}$/.test(extractCode) || extractCode !== expectedPwd) throw new ProductWorkspaceError("分享提取码与链接不一致。");
          const normalized = normalizeBaiduShareUrl(requiredText(reconcile.url, "已核对分享链接"), extractCode);
          if (!normalized) throw new ProductWorkspaceError("请提供已核对的百度网盘分享链接。");
          result = { status: "recovered", url: normalized, extractCode };
          status = "responded";
        } else if (reconcile.outcome === "absent") {
          result = { status: "retry_allowed", message: "已登记用户确认未创建的回查结果；本次没有创建分享。再次创建前须取得用户明确授权。" };
          status = "retry_allowed";
        } else throw new ProductWorkspaceError("回查结果须为 exists 或 absent。");
        await fs.writeFile(file, JSON.stringify({ status, result, note, checkedAt: new Date().toISOString() }), { mode: 0o600 });
        return result;
      }
      if (previous?.status === "responded") {
        const checked = verifiedShareResult(previous.result, args, true);
        return checked.ok ? checked.value : { status: "unknown", message: checked.message };
      }
      if (previous && previous.status !== "retry_allowed") return { status: "unknown", message: "此分享已有未确认的提交，请先回查，不重复创建。" };
      await fs.writeFile(file, JSON.stringify({ status: "submitting" }), { flag: previous ? "w" : "wx", mode: 0o600 });
      try {
        const checked = verifiedShareResult(await call("file_sharelink_set", args), args, false);
        if (!checked.ok) {
          await fs.writeFile(file, JSON.stringify({ status: "unknown" }), { mode: 0o600 });
          return { status: "unknown", message: checked.message };
        }
        await fs.writeFile(file, JSON.stringify({ status: "responded", result: checked.value }), { mode: 0o600 });
        return checked.value;
      } catch {
        await fs.writeFile(file, JSON.stringify({ status: "unknown" }), { mode: 0o600 });
        return { status: "unknown", message: "分享提交结果未知，请回查网盘后再决定后续操作。" };
      }
    } finally { this.activeShares.delete(key); }
  }
}

function expectedSharePwd(args: Record<string, unknown>): string | null {
  const raw = args.pwd;
  const pwd = typeof raw === "string" ? raw : typeof raw === "number" && Number.isInteger(raw) ? String(raw) : null;
  return pwd && /^[A-Za-z0-9]{4}$/.test(pwd) ? pwd : null;
}

function expectedSharePeriod(args: Record<string, unknown>): number | null {
  const raw = args.period;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw)) return Number(raw);
  return null;
}

function normalizeBaiduShareUrl(raw: string, pwd: string, allowLegacyFrom = false): string | null {
  if (!/^[A-Za-z0-9]{4}$/.test(pwd) || /[\s\x00-\x1f\x7f]/.test(raw) || !raw.startsWith("https://pan.baidu.com/")) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.origin !== "https://pan.baidu.com" || url.username || url.password || url.hash) return null;
  const shortMatch = /^\/s\/([A-Za-z0-9_-]{1,256})$/.exec(url.pathname);
  if (shortMatch) {
    let seenPwd = false;
    for (const [key, value] of url.searchParams.entries()) {
      if (key === "pwd" && !seenPwd && value === pwd) seenPwd = true;
      else if (allowLegacyFrom && key === "from") continue;
      else return null;
    }
    return `https://pan.baidu.com/s/${shortMatch[1]}?pwd=${pwd}`;
  }
  if (url.pathname === "/netdisk/share") {
    let surl: string | null = null;
    let seenPwd = false;
    for (const [key, value] of url.searchParams.entries()) {
      if (key === "surl" && surl === null && /^[A-Za-z0-9_-]{1,255}$/.test(value)) surl = value;
      else if (key === "pwd" && !seenPwd && value === pwd) seenPwd = true;
      else if (allowLegacyFrom && key === "from") continue;
      else return null;
    }
    return surl ? `https://pan.baidu.com/s/1${surl}?pwd=${pwd}` : null;
  }
  return null;
}

function verifiedShareResult(
  result: unknown,
  args: Record<string, unknown>,
  isHistoricalReread: boolean,
): { ok: true; value: unknown } | { ok: false; message: string } {
  if (!result || typeof result !== "object" || Array.isArray(result)) return { ok: true, value: result };
  const root = structuredClone(result) as Record<string, unknown>;
  if (root.success === false || (root.errno !== undefined && root.errno !== 0) || (root.error_code !== undefined && root.error_code !== 0)) {
    return { ok: true, value: result };
  }
  const target = root.data && typeof root.data === "object" && !Array.isArray(root.data)
    ? root.data as Record<string, unknown>
    : root;
  const expectedPwd = expectedSharePwd(args);
  const expectedPeriod = expectedSharePeriod(args);
  const rawPwd = target.pwd ?? target.extractCode;
  const observedPwd = typeof rawPwd === "string" ? rawPwd
    : typeof rawPwd === "number" && Number.isInteger(rawPwd) ? String(rawPwd)
    : null;
  const rawPeriod = target.period ?? root.period;
  const observedPeriod = typeof rawPeriod === "number" && Number.isInteger(rawPeriod) && rawPeriod >= 0 ? rawPeriod
    : typeof rawPeriod === "string" && /^\d+$/.test(rawPeriod) ? Number(rawPeriod)
    : null;
  if (expectedPwd !== null && observedPwd !== null && observedPwd !== expectedPwd) {
    return { ok: false, message: "分享回执提取码与原请求不一致，请先核对。" };
  }
  if (expectedPeriod !== null && observedPeriod !== null && observedPeriod !== expectedPeriod) {
    return { ok: false, message: "分享回执有效期与原请求不一致，请先核对。" };
  }
  const pwd = observedPwd ?? expectedPwd;
  if (!pwd) return { ok: true, value: result };
  const matches: Array<[string, string]> = [];
  for (const field of ["link", "url", "short_url"] as const) {
    const candidate = target[field];
    if (typeof candidate !== "string") continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.origin === "https://pan.baidu.com" && parsed.searchParams.getAll("pwd").some(code => code !== pwd)) {
        return { ok: false, message: "分享链接提取码与原请求不一致，请先核对。" };
      }
    } catch { /* ignore non-URL candidates */ }
    const normalized = normalizeBaiduShareUrl(candidate, pwd, isHistoricalReread);
    if (normalized) matches.push([candidate, normalized]);
  }
  if (matches.length === 0) return { ok: true, value: result };
  if (new Set(matches.map(([, normalized]) => normalized)).size !== 1) {
    return { ok: false, message: "分享回执包含冲突的分享链接，请先核对。" };
  }
  const [rawLink, normalized] = matches[0]!;
  const targetField = typeof target.link === "string" || typeof target.url !== "string" ? "link" : "url";
  if (target[targetField] === normalized) return { ok: true, value: result };
  if (targetField === "link" && target.raw_link === undefined) target.raw_link = rawLink;
  target[targetField] = normalized;
  return { ok: true, value: root };
}
