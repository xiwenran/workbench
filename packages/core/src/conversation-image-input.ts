import path from "node:path";

export function conversationImageBytes(dataUrl: unknown): Buffer {
  if (typeof dataUrl !== "string" || dataUrl.length > 11_200_000 || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(dataUrl)) throw new Error("仅支持大小不超过 8 MB 的 PNG 图片");
  const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
  if (bytes.length < 45 || bytes.length > 8 * 1024 * 1024 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      bytes.subarray(12, 16).toString() !== "IHDR" || bytes.subarray(-8, -4).toString() !== "IEND") throw new Error("PNG 图片内容无效");
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!width || !height || width > 4096 || height > 4096) throw new Error("图片尺寸超出支持范围");
  return bytes;
}
export function conversationImageTarget(value: unknown): string {
  if (typeof value !== "string" || !path.isAbsolute(value) || !/\.png$/i.test(value) ||
      /(?:^|[\\/])(?:\.env[^\\/]*|\.ssh|\.git|[^\\/]*(?:credentials|secrets)[^\\/]*)(?:[\\/]|$)/i.test(value)) throw new Error("请选择普通目录中的 PNG 文件名");
  return value;
}
