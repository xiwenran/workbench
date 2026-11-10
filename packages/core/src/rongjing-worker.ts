import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export interface RongjingTemplate { key: string; name: string; category?: string }
export type RongjingWorkerOptions = { dataRoot: string; timeoutMs?: number; beforeRun?: () => Promise<void> } & (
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
function finiteSize(width: number, height: number) {
  return width > 0 && height > 0 && width <= 30000 && height <= 30000;
}
export function imageDimensions(data: Buffer): { width: number; height: number; extension: string } {
  if (data.length >= 24 && data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) {
    const width = data.readUInt32BE(16), height = data.readUInt32BE(20);
    if (finiteSize(width, height)) return { width, height, extension: "png" };
  }
  if (data[0] === 255 && data[1] === 216) {
    let offset = 2;
    while (offset + 9 < data.length) {
      if (data[offset] !== 255) break;
      const marker = data[offset + 1]!;
      const length = data.readUInt16BE(offset + 2);
      if ([192,193,194].includes(marker)) {
        const height = data.readUInt16BE(offset + 5), width = data.readUInt16BE(offset + 7);
        if (finiteSize(width, height)) return { width, height, extension: "jpg" };
      }
      if (length < 2) break;
      offset += length + 2;
    }
  }
  if (data.length >= 30 && data.subarray(0, 4).toString() === "RIFF" && data.subarray(8, 12).toString() === "WEBP") {
    const type = data.subarray(12, 16).toString();
    let width = 0, height = 0;
    if (type === "VP8X" && data.length >= 30 && data.readUInt32LE(16) === 10 && !(data[20]! & 2)) { width = data.readUIntLE(24, 3) + 1; height = data.readUIntLE(27, 3) + 1; }
    else if (type === "VP8L" && data.length >= 25 && data[20] === 0x2f) { const bits = data.readUInt32LE(21); width = (bits & 0x3fff) + 1; height = ((bits >>> 14) & 0x3fff) + 1; }
    else if (type === "VP8 " && data.length >= 30 && !(data[20]! & 1) && data.subarray(23, 26).equals(Buffer.from([0x9d, 1, 0x2a]))) { width = data.readUInt16LE(26) & 0x3fff; height = data.readUInt16LE(28) & 0x3fff; }
    if (finiteSize(width, height)) return { width, height, extension: "webp" };
  }
  if (data.length >= 26 && data[0] === 0x42 && data[1] === 0x4d) {
    const width = data.readInt32LE(18), height = Math.abs(data.readInt32LE(22));
    if (finiteSize(width, height)) return { width, height, extension: "bmp" };
  }
  if (data.length >= 8 && ((data[0] === 0x49 && data[1] === 0x49 && data[2] === 0x2a && data[3] === 0) || (data[0] === 0x4d && data[1] === 0x4d && data[2] === 0 && data[3] === 0x2a))) {
    const little = data[0] === 0x49;
    const u16 = (offset: number) => little ? data.readUInt16LE(offset) : data.readUInt16BE(offset);
    const u32 = (offset: number) => little ? data.readUInt32LE(offset) : data.readUInt32BE(offset);
    const ifd = u32(4);
    if (ifd + 2 <= data.length) {
      const count = u16(ifd);
      let width = 0, height = 0;
      for (let i = 0; i < count; i++) {
        const entry = ifd + 2 + i * 12;
        if (entry + 12 > data.length) break;
        const tag = u16(entry), typ = u16(entry + 2), value = typ === 3 ? u16(entry + 8) : u32(entry + 8);
        if (tag === 256) width = value;
        if (tag === 257) height = value;
      }
      if (finiteSize(width, height)) return { width, height, extension: "tif" };
    }
  }
  throw new Error("请选择有效的 PNG、JPEG、BMP、WebP 或 TIFF 图片");
}
export class RongjingWorker {
  constructor(private options: RongjingWorkerOptions) {}
  get dataRoot() { return this.options.dataRoot; }
  async run(command: "list-templates" | "create-template" | "update-template" | "inspect-image" | "process" | "workspace", args: string[], signal?: AbortSignal, request?: {payload?: unknown; secrets?: unknown; onProgress?: (done:number,total:number)=>void}): Promise<any> {
    await this.options.beforeRun?.();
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
    if (command === 'workspace') {
      const payload = path.join(requestRoot, 'payload.json');
      await fs.writeFile(payload, JSON.stringify(request?.payload ?? {}), {flag:'wx',mode:0o600});
      args=[...args,'--payload',payload];
    }
    await new Promise<void>((resolve, reject) => {
      const env = Object.fromEntries(["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "WINDIR", "LANG", "LC_ALL"].flatMap((key) => process.env[key] ? [[key, process.env[key]!]] : []));
      const child = spawn(executable, [...prefix, "--data-root", dataRoot, "--result", result, "--request-id", requestId, command, ...args], { shell: false, stdio: ["pipe", "pipe", "pipe"], signal, env });
      child.stdin.on('error',()=>undefined);
      child.stdin.end(JSON.stringify(request?.secrets ?? {}));
      let lines='';
      child.stdout.on('data',chunk=>{
        lines=(lines+String(chunk)).slice(-65536);
        let newline:number;
        while((newline=lines.indexOf('\n'))>=0) {
          const line=lines.slice(0,newline); lines=lines.slice(newline+1);
          try { const event=JSON.parse(line); if(event.event==='progress'&&Number.isInteger(event.done)&&Number.isInteger(event.total)&&event.done>=0&&event.total>0&&event.done<=event.total) request?.onProgress?.(event.done,event.total); } catch { /* 普通 CLI 输出不作为进度事件。 */ }
        }
      });
      child.stderr.resume();
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("图片处理超时")); }, this.options.timeoutMs ?? (command==='workspace'?1800000:120000));
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("close", (code) => { clearTimeout(timer); code === null ? reject(new Error('图片处理已停止')) : resolve(); });
    });
    await confinedFile(requestRoot, result);
    if ((await fs.stat(result)).size > 4 * 1024 * 1024) throw new Error("融景返回结果过大");
    const reply = JSON.parse(await fs.readFile(result, "utf8"));
    if (reply.protocol !== "tuyan-rongjing/1" || reply.request_id !== requestId || reply.command !== command) throw new Error("融景返回结果校验失败");
    if(reply.ok!==true||reply.exit_code!==0||!reply.data) {
      const message=reply.error?.message;
      throw new Error(typeof message==='string'&&/^[\u3400-\u9fff]/.test(message)&&message.length<120&&!/[\/\\\n]/.test(message)?message:'图片处理失败，请检查运行资源和任务参数');
    }
    if (command === "process" || (command === 'workspace' && Array.isArray(reply.data.artifacts))) {
      const output = args[args.indexOf("--output") + 1]!;
      if (typeof reply.data.output_dir !== "string") throw new Error("融景返回的输出目录不属于本次请求");
      const outputDir = path.resolve(reply.data.output_dir);
      const relativeOutput = path.relative(path.resolve(output), outputDir);
      if (relativeOutput.startsWith("..") || path.isAbsolute(relativeOutput) || await fs.realpath(output) !== path.resolve(output) || await fs.realpath(outputDir) !== outputDir) throw new Error("融景返回的输出目录不属于本次请求");
      if (!Array.isArray(reply.data.artifacts) || !reply.data.artifacts.length || (command==='process'&&reply.data.artifacts.length!==1)) throw new Error("融景成图数量不正确");
      for (const artifact of reply.data.artifacts) {
        await confinedFile(outputDir, artifact.path);
        const hash=createHash('sha256');
        const {createReadStream}=await import('node:fs');
        for await (const block of createReadStream(artifact.path)) hash.update(block);
        if(hash.digest('hex')!==artifact.sha256) throw new Error('融景成品内容校验失败');
        if(artifact.kind==='video') { if(path.extname(artifact.path).toLowerCase()!=='.mp4'||!Number.isInteger(artifact.width)||!Number.isInteger(artifact.height)||artifact.width<=0||artifact.height<=0) throw new Error('视频成品格式无效'); }
        else { const dimensions=imageDimensions(await fs.readFile(artifact.path)); if(dimensions.width!==artifact.width||dimensions.height!==artifact.height) throw new Error('融景成图内容校验失败'); }
      }
    }
    return reply.data;
  }
}
