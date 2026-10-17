import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export interface RongjingTemplate { key: string; name: string; category?: string }
export type RongjingWorkerOptions = { dataRoot: string; timeoutMs?: number } & (
  { executable: string; python?: never; worker?: never } | { python: string; worker: string; executable?: never }
);
/** 安装版只从应用资源取冻结程序；开发版必须显式提供运行路径。 */
export async function resolveRongjingWorkerOptions(resourceRoot: string | undefined, dataRoot: string, env = process.env, platform = process.platform, arch = process.arch): Promise<RongjingWorkerOptions | undefined> {
  if (resourceRoot) {
    const executable = path.join(resourceRoot, "rongjing", `${platform}-${arch}`, platform === "win32" ? "tuyan-rongjing-worker.exe" : "tuyan-rongjing-worker");
    try { await fs.access(executable, 1); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    return { executable, dataRoot };
  }
  if (env.TUYAN_RONGJING_EXECUTABLE) return { executable: env.TUYAN_RONGJING_EXECUTABLE, dataRoot };
  if (env.TUYAN_RONGJING_WORKER && env.TUYAN_RONGJING_PYTHON) return { worker: env.TUYAN_RONGJING_WORKER, python: env.TUYAN_RONGJING_PYTHON, dataRoot };
  return undefined;
}
export async function confinedFile(root: string, file: string): Promise<string> {
  const resolved = path.resolve(file);
  const realRoot = await fs.realpath(root);
  const real = await fs.realpath(resolved);
  const relative = path.relative(realRoot, real);
  if (real !== resolved || !relative || relative.startsWith("..") || path.isAbsolute(relative) || !(await fs.stat(real)).isFile()) throw new Error("图片路径超出允许范围或包含符号链接");
  return real;
}
export function imageDimensions(data: Buffer): { width: number; height: number; extension: string } {
  if (data.length >= 24 && data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) {
    const width = data.readUInt32BE(16), height = data.readUInt32BE(20);
    if (width && height && width <= 30000 && height <= 30000) return { width, height, extension: "png" };
  }
  if (data[0] === 255 && data[1] === 216) {
    let offset = 2;
    while (offset + 9 < data.length) {
      if (data[offset] !== 255) break;
      const marker = data[offset + 1]!;
      const length = data.readUInt16BE(offset + 2);
      if ([192,193,194].includes(marker)) {
        const height = data.readUInt16BE(offset + 5), width = data.readUInt16BE(offset + 7);
        if (width && height) return { width, height, extension: "jpg" };
      }
      if (length < 2) break;
      offset += length + 2;
    }
  }
  throw new Error("请选择有效的 PNG 或 JPEG 图片");
}
export class RongjingWorker {
  constructor(private options: RongjingWorkerOptions) {}
  get dataRoot() { return this.options.dataRoot; }
  async run(command: "list-templates" | "create-template" | "update-template" | "inspect-image" | "process", args: string[], signal?: AbortSignal): Promise<any> {
    const { dataRoot } = this.options;
    const executable = this.options.executable ?? this.options.python;
    const prefix = this.options.executable ? [] : [this.options.worker!];
    if (![executable, ...prefix, dataRoot].every((file) => path.isAbsolute(file))) throw new Error("融景运行资源需要绝对路径");
    await fs.mkdir(dataRoot, { recursive: true });
    if (await fs.realpath(dataRoot) !== path.resolve(dataRoot)) throw new Error("融景数据目录包含符号链接");
    const requestId = randomUUID();
    const requestRoot = path.join(path.dirname(dataRoot), `${path.basename(dataRoot)}-requests`, requestId);
    await fs.mkdir(requestRoot, { recursive: true });
    if (await fs.realpath(requestRoot) !== requestRoot) throw new Error("融景请求目录包含符号链接");
    const result = path.join(requestRoot, "result.json");
    await new Promise<void>((resolve, reject) => {
      const env = Object.fromEntries(["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "WINDIR", "LANG", "LC_ALL"].flatMap((key) => process.env[key] ? [[key, process.env[key]!]] : []));
      const child = spawn(executable, [...prefix, "--data-root", dataRoot, "--result", result, "--request-id", requestId, command, ...args], { shell: false, stdio: ["ignore", "ignore", "pipe"], signal, env });
      let diagnostic = "";
      child.stderr.on("data", (chunk) => { diagnostic = (diagnostic + String(chunk)).slice(-2000); });
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("图片处理超时")); }, this.options.timeoutMs ?? 120000);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("close", (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`图片处理失败（${code}）${diagnostic ? "，请检查运行资源" : ""}`)); });
    });
    await confinedFile(requestRoot, result);
    if ((await fs.stat(result)).size > 4 * 1024 * 1024) throw new Error("融景返回结果过大");
    const reply = JSON.parse(await fs.readFile(result, "utf8"));
    if (reply.protocol !== "tuyan-rongjing/1" || reply.request_id !== requestId || reply.command !== command || reply.ok !== true || reply.exit_code !== 0 || !reply.data) throw new Error("融景返回结果校验失败");
    if (command === "process") {
      const output = args[args.indexOf("--output") + 1]!;
      if (typeof reply.data.output_dir !== "string") throw new Error("融景返回的输出目录不属于本次请求");
      const outputDir = path.resolve(reply.data.output_dir);
      const relativeOutput = path.relative(path.resolve(output), outputDir);
      if (relativeOutput.startsWith("..") || path.isAbsolute(relativeOutput) || await fs.realpath(output) !== path.resolve(output) || await fs.realpath(outputDir) !== outputDir) throw new Error("融景返回的输出目录不属于本次请求");
      if (!Array.isArray(reply.data.artifacts) || reply.data.artifacts.length !== 1) throw new Error("融景成图数量不正确");
      const artifact = reply.data.artifacts[0];
      await confinedFile(outputDir, artifact.path);
      const bytes = await fs.readFile(artifact.path);
      const dimensions = imageDimensions(bytes);
      if (dimensions.width !== artifact.width || dimensions.height !== artifact.height || createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) throw new Error("融景成图内容校验失败");
    }
    return reply.data;
  }
}
