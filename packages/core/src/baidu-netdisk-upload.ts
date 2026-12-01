import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { ProductWorkspaceError, projectFile, requestObject, requiredText } from "./xiaohongshu-product-workspace.js";

// Official contract verified 2026-10-21:
// https://pan.baidu.com/union/doc/基础网盘服务/上传/{预上传,获取上传域名,分片上传,创建文件}/
const blockSize = 4 * 1024 * 1024;
const digest = (value: Uint8Array | string) => createHash("md5").update(value).digest("hex");
interface Receipt { key: string; status: "preparing" | "submitting" | "unknown" | "uploaded"; remotePath: string; size: number; md5: string; fsId?: string }
export interface BaiduNetdiskUploadOptions {
  appDataDir: string;
  getProjectRoot(projectId: string): Promise<string>;
  credentials: { available(): Promise<boolean>; readAccessToken(): Promise<string | null> };
  fetch?: typeof fetch;
  /** Optional transport-independent readback, used after uncertain final submission. */
  findRemote?: (remotePath: string) => Promise<{ path: string; size: number; md5?: string; fsId: string } | null>;
}
export class BaiduNetdiskUploadService {
  private readonly active = new Set<string>();
  constructor(private readonly options: BaiduNetdiskUploadOptions) {}
  private async readReceipt(file: string): Promise<Receipt | undefined> {
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16384) throw new Error();
      const receipt = JSON.parse(await fs.readFile(file, "utf8")) as Receipt;
      if (!receipt || !/^[a-f0-9]{64}$/.test(receipt.key) || !["preparing", "submitting", "unknown", "uploaded"].includes(receipt.status) ||
          typeof receipt.remotePath !== "string" || !Number.isSafeInteger(receipt.size) || receipt.size <= 0 || !/^[a-f0-9]{32}$/.test(receipt.md5)) throw new Error();
      return receipt;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new ProductWorkspaceError("上传记录无法读取，请先核对记录。");
    }
  }
  private async request(url: URL, body?: URLSearchParams | FormData): Promise<Record<string, any>> {
    try {
      const response = await (this.options.fetch ?? fetch)(url, { method: body ? "POST" : "GET", body, redirect: "error", signal: AbortSignal.timeout(120000), headers: { "User-Agent": "pan.baidu.com" } });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (!result || typeof result !== "object" || (result.errno !== undefined && result.errno !== 0) || (result.error_code !== undefined && result.error_code !== 0)) throw new Error();
      return result;
    } catch { throw new ProductWorkspaceError("百度网盘请求失败，请检查配置或回查任务状态。"); }
  }
  private url(base: string, params: Record<string, string>, token: string) {
    const url = new URL(base);
    url.search = new URLSearchParams({ ...params, access_token: token }).toString();
    return url;
  }
  private async findRemote(remotePath: string, token: string) {
    if (this.options.findRemote) return this.options.findRemote(remotePath);
    // Paginate until the explicitly selected directory is exhausted; never search the account.
    for (let start = 0; ; start += 1000) {
      const result = await this.request(this.url("https://pan.baidu.com/rest/2.0/xpan/file", { method: "list", dir: path.posix.dirname(remotePath), start: String(start), limit: "1000" }, token));
      if (!Array.isArray(result.list)) throw new ProductWorkspaceError("上传回查结果无效。");
      const item = result.list.find((item: any) => item.path === remotePath);
      if (item) return { path: item.path as string, size: Number(item.size), md5: item.md5 as string | undefined, fsId: String(item.fs_id) };
      if (result.list.length < 1000) return null;
    }
  }
  async upload(input: unknown) {
    const data = requestObject(input);
    if (data.mode !== undefined && data.mode !== 'single') throw new ProductWorkspaceError('整目录任务请使用已接入的目录上传服务，不能按单文件执行。');
    if (data.confirmed !== true) throw new ProductWorkspaceError("上传前须确认本次项目文件与网盘目标目录。");
    const projectId = requiredText(data.projectId, "项目");
    const source = await projectFile(this.options.getProjectRoot, projectId, requiredText(data.sourcePath, "文件"));
    const remoteDirectory = requiredText(data.remoteDirectory, "网盘目录");
    if (!/^\/apps\/[^/]+(?:\/[^/]+)*\/?$/.test(remoteDirectory) || remoteDirectory.includes("\\") || remoteDirectory.split("/").some(part => part === "." || part === "..")) throw new ProductWorkspaceError("上传目录须为当前百度应用的 /apps/应用名/ 下明确目录。");
    const remotePath = path.posix.join(remoteDirectory, path.basename(source));
    if (!(await this.options.credentials.available())) throw new ProductWorkspaceError("安全凭据存储不可用。");
    const token = await this.options.credentials.readAccessToken();
    if (!token) throw new ProductWorkspaceError("请先配置百度文件上传授权。");
    const handle = await fs.open(source, "r");
    try {
      const initial = await handle.stat();
      if (!initial.isFile() || initial.size <= 0 || initial.size > 4 * 1024 ** 3) throw new ProductWorkspaceError("请选择非空且不超过 4 GB 的项目文件。");
      const blocks: string[] = [];
      const full = createHash("md5");
      for (let position = 0; position < initial.size; position += blockSize) {
        const buffer = Buffer.alloc(Math.min(blockSize, initial.size - position));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (bytesRead !== buffer.length) throw new ProductWorkspaceError("源文件已变化，请重新选择。");
        blocks.push(digest(buffer)); full.update(buffer);
      }
      const md5 = full.digest("hex");
      const key = createHash("sha256").update(JSON.stringify([projectId, source, remotePath, md5])).digest("hex");
      if (this.active.has(remotePath)) throw new ProductWorkspaceError("该网盘目标正在上传，请等待当前任务。");
      this.active.add(remotePath);
      try {
        const folder = path.join(this.options.appDataDir, "product-workspace", "uploads");
        await fs.mkdir(folder, { recursive: true });
        const targetKey = createHash("sha256").update(remotePath).digest("hex");
        const journal = path.join(folder, `target-${targetKey}.json`);
        const save = async (receipt: Receipt) => {
          const temporary = `${journal}.${randomUUID()}.tmp`;
          await fs.writeFile(temporary, JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
          await fs.rename(temporary, journal);
        };
        let previous = await this.readReceipt(journal);
        if (!previous) {
          // 承接旧版按来源登记的未知结果；换文件不能绕过原目标的提交状态。
          const legacy: Receipt[] = [];
          for (const name of (await fs.readdir(folder)).filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
            const receipt = await this.readReceipt(path.join(folder, name));
            if (receipt?.remotePath === remotePath) legacy.push(receipt);
          }
          previous = legacy.find(receipt => ["submitting", "unknown"].includes(receipt.status)) ?? legacy.find(receipt => receipt.status === "uploaded") ?? legacy[0];
          if (previous) await save(previous);
        }
        if (previous?.status === "uploaded") {
          const found = await this.findRemote(remotePath, token);
          if (found && found.path === remotePath && found.size === previous.size && found.fsId === previous.fsId) {
            if (previous.key !== key) throw new ProductWorkspaceError("目标已有上传文件，请选择新的目录或文件名。");
            return previous;
          }
          throw new ProductWorkspaceError("已有上传记录与网盘文件不一致，请先核对。");
        }
        if (previous?.status === "unknown" || previous?.status === "submitting") {
          const found = await this.findRemote(remotePath, token);
          if (found && found.path === remotePath && found.size === previous.size && found.md5 === previous.md5 && found.fsId && found.fsId !== "undefined") {
            const receipt: Receipt = { ...previous, status: "uploaded", fsId: found.fsId };
            await save(receipt);
            if (previous.key !== key) throw new ProductWorkspaceError("已确认上次文件存在，请为当前文件选择新的目录或文件名。");
            return receipt;
          }
          throw new ProductWorkspaceError("上次提交结果未知，未确认到一致文件；请回查网盘，暂不重复上传。", "EXTERNAL_RESULT_UNKNOWN");
        }
        const receipt: Receipt = { key, status: "preparing", remotePath, size: initial.size, md5 };
        if (await this.findRemote(remotePath, token)) throw new ProductWorkspaceError("目标文件已存在，请选用新的目录或文件名。");
        await save(receipt);
        const params = { path: remotePath, size: String(initial.size), isdir: "0", rtype: "1", block_list: JSON.stringify(blocks) };
        const pre = await this.request(this.url("https://pan.baidu.com/rest/2.0/xpan/file", { method: "precreate" }, token), new URLSearchParams({ ...params, autoinit: "1" }));
        if (typeof pre.uploadid !== "string" || !pre.uploadid || !Array.isArray(pre.block_list)) throw new ProductWorkspaceError("百度预上传结果无效。");
        const requested: number[] = pre.block_list.length ? pre.block_list : [0];
        if (requested.some(i => !Number.isInteger(i) || i < 0 || i >= blocks.length) || new Set(requested).size !== requested.length) throw new ProductWorkspaceError("百度分片列表无效。");
        const located = await this.request(this.url("https://d.pcs.baidu.com/rest/2.0/pcs/file", { method: "locateupload", appid: "250528", path: remotePath, uploadid: pre.uploadid, upload_version: "2.0" }, token));
        const endpoint = located.servers?.find((entry: any) => typeof entry.server === "string" && entry.server.startsWith("https://"))?.server;
        if (!endpoint) throw new ProductWorkspaceError("百度上传域名不可用。");
        const host = new URL(endpoint);
        if (host.protocol !== "https:" || !host.hostname.endsWith(".baidu.com") || host.username || host.password || host.port) throw new ProductWorkspaceError("百度上传域名无效。");
        for (const i of requested) {
          const buffer = Buffer.alloc(Math.min(blockSize, initial.size - i * blockSize));
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, i * blockSize);
          if (bytesRead !== buffer.length || digest(buffer) !== blocks[i]) throw new ProductWorkspaceError("源文件已变化，请重新选择。");
          const body = new FormData(); body.set("file", new Blob([new Uint8Array(buffer)]), path.basename(source));
          const result = await this.request(this.url(new URL("/rest/2.0/pcs/superfile2", host).href, { method: "upload", type: "tmpfile", path: remotePath, uploadid: pre.uploadid, partseq: String(i) }, token), body);
          if (result.md5 !== blocks[i]) throw new ProductWorkspaceError("上传分片校验不一致。");
        }
        const final = await handle.stat();
        if (initial.size !== final.size || initial.mtimeMs !== final.mtimeMs) throw new ProductWorkspaceError("源文件已变化，请重新选择。");
        receipt.status = "submitting"; await save(receipt);
        try {
          const result = await this.request(this.url("https://pan.baidu.com/rest/2.0/xpan/file", { method: "create" }, token), new URLSearchParams({ ...params, uploadid: pre.uploadid }));
          if (result.path !== remotePath || Number(result.size) !== initial.size || !result.fs_id) throw new ProductWorkspaceError("百度创建文件结果待核对。");
          receipt.status = "uploaded"; receipt.fsId = String(result.fs_id); await save(receipt); return receipt;
        } catch {
          receipt.status = "unknown"; await save(receipt);
          throw new ProductWorkspaceError("创建文件提交结果未知，请回查网盘；本任务不会自动重复提交。", "EXTERNAL_RESULT_UNKNOWN");
        }
      } finally { this.active.delete(remotePath); }
    } finally { await handle.close(); }
  }
}
