import fs from "node:fs/promises";
import path from "node:path";

import PptxGenJS from "pptxgenjs";

// pptxgenjs 在不同打包环境下可能以 CommonJS default export 暴露。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const pptxgen: typeof PptxGenJS = (PptxGenJS as any).default ?? PptxGenJS;

const SUPPORTED_IMAGE_EXTENSION = new Set(["png", "jpg", "jpeg"]);

export interface SlideDeckPptxInput {
  imagePaths: string[];
  promptPaths?: string[];
  outputPath: string;
}

/**
 * 用已落盘的幻灯片图片合并 PPTX。语义与 baoyu-slide-deck 的 merge-to-pptx 一致：
 * 每页整图铺满 16:9 画布，并把同页 prompt 写入讲者备注。
 */
export async function mergeSlideImagesToPptx(input: SlideDeckPptxInput): Promise<void> {
  if (input.imagePaths.length === 0) {
    throw new Error("没有可合并的幻灯片图片");
  }

  const pptx = new (pptxgen as any)();
  pptx.layout = "LAYOUT_16x9";
  pptx.author = "baoyu-slide-deck";
  pptx.subject = "Generated Slide Deck";

  for (let index = 0; index < input.imagePaths.length; index += 1) {
    const imagePath = input.imagePaths[index]!;
    const extension = path.extname(imagePath).slice(1).toLowerCase();
    if (!SUPPORTED_IMAGE_EXTENSION.has(extension)) {
      throw new Error(`第 ${index + 1} 页图片格式不受 PPT 支持：.${extension || "未知"}。请使用 PNG、JPG 或 JPEG 出图服务。`);
    }
    const binary = await fs.readFile(imagePath);
    if (binary.byteLength === 0) {
      throw new Error(`第 ${index + 1} 页图片文件为空：${imagePath}`);
    }
    const mimeType = extension === "png" ? "image/png" : "image/jpeg";
    const slide = pptx.addSlide();
    slide.addImage({
      data: `data:${mimeType};base64,${binary.toString("base64")}`,
      x: 0,
      y: 0,
      w: "100%",
      h: "100%",
      sizing: { type: "cover", w: "100%", h: "100%" }
    });
    const promptPath = input.promptPaths?.[index];
    if (promptPath) {
      const prompt = await fs.readFile(promptPath, "utf8");
      if (prompt.trim()) slide.addNotes(prompt);
    }
  }

  await fs.mkdir(path.dirname(input.outputPath), { recursive: true });
  await pptx.writeFile({ fileName: input.outputPath });
  const stat = await fs.stat(input.outputPath);
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error(`PPTX 合并失败，未生成有效文件：${input.outputPath}`);
  }
}
