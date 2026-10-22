import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";

import { mergeSlideImagesToPptx } from "./slide-deck-runner.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL0NwAAAABJRU5ErkJggg==",
  "base64"
);

test("mergeSlideImagesToPptx 生成非空的 16:9 图片型 PPTX", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "slide-deck-runner-"));
  const imagePath = path.join(dir, "slide-1.png");
  const outputPath = path.join(dir, "slides.pptx");
  await fs.writeFile(imagePath, PNG_1X1);

  await mergeSlideImagesToPptx({ imagePaths: [imagePath], outputPath });

  const pptx = await fs.readFile(outputPath);
  assert.ok(pptx.byteLength > 0);
  assert.equal(pptx.subarray(0, 2).toString("utf8"), "PK");
  const archive = await JSZip.loadAsync(pptx);
  const pictures = archive.file(/^ppt\/media\/.*\.png$/);
  assert.equal(pictures.length, 1);
  assert.deepEqual(await pictures[0]!.async("nodebuffer"), PNG_1X1);
  assert.match(await archive.file("ppt/slides/slide1.xml")!.async("string"), /<p:pic>/);
});

test("mergeSlideImagesToPptx 拒绝不受 PPT 支持的图片格式", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "slide-deck-runner-"));
  const imagePath = path.join(dir, "slide-1.svg");
  await fs.writeFile(imagePath, "<svg/>", "utf8");

  await assert.rejects(
    mergeSlideImagesToPptx({ imagePaths: [imagePath], outputPath: path.join(dir, "slides.pptx") }),
    /PNG、JPG 或 JPEG/
  );
});
