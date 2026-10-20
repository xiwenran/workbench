import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const MAX_BYTES = 25 * 1024 * 1024;
const MIME_EXTENSIONS: Record<string, string> = {
  "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif",
  "application/pdf": ".pdf", "text/plain": ".txt", "text/csv": ".csv", "application/json": ".json",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
};
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

function imageExtension(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return ".png";
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return ".jpg";
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(Buffer.from(bytes.subarray(0, 6)).toString("ascii"))) return ".gif";
  if (bytes.length >= 12 && Buffer.from(bytes.subarray(0, 4)).toString("ascii") === "RIFF" && Buffer.from(bytes.subarray(8, 12)).toString("ascii") === "WEBP") return ".webp";
}

export function clipboardFileContent(name: unknown, mime: unknown, data: unknown): { extension: string; bytes: Uint8Array } {
  if (typeof name !== "string" || !name || name.length > 180 || /[\\/\x00-\x1f]/.test(name) ||
      /^(?:\.env|\.ssh|\.git$)/i.test(name) || /(?:credentials|secrets)/i.test(name) || /\.(?:key|pem)$/i.test(name)) {
    throw new Error("剪贴板文件名不可用或属于受保护资料");
  }
  if (typeof mime !== "string" || mime.length > 120) throw new Error("剪贴板文件类型无效");
  if (!(data instanceof Uint8Array) || !data.byteLength || data.byteLength > MAX_BYTES) throw new Error("剪贴板文件为空或超过 25 MB");
  const originalExtension = path.extname(name).toLowerCase();
  const typeExtension = MIME_EXTENSIONS[mime.toLowerCase()];
  const detectedImage = imageExtension(data);
  if (mime.toLowerCase().startsWith("image/") && typeExtension && !detectedImage) throw new Error("剪贴板图片内容与格式不符");
  const extension = detectedImage ?? (typeExtension && !mime.toLowerCase().startsWith("image/") ? typeExtension
    : /^\.[a-z0-9]{1,16}$/.test(originalExtension) && !IMAGE_EXTENSIONS.has(originalExtension) ? originalExtension : ".bin");
  return { extension, bytes: data };
}

export async function saveClipboardFile(root: string, name: unknown, mime: unknown, data: unknown): Promise<string> {
  if (!path.isAbsolute(root)) throw new Error("工作台附件保存位置不可用");
  const { extension, bytes } = clipboardFileContent(name, mime, data);
  const directory = path.join(root, "conversation-clipboard");
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  if (path.relative(directory, await fs.realpath(directory)) !== "") throw new Error("剪贴板附件目录不可用");
  const target = path.join(directory, `${randomUUID()}${extension}`);
  await fs.writeFile(target, bytes, { flag: "wx", mode: 0o600 });
  return target;
}
