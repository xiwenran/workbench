import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { getCatalog } from "./skill-catalog-registry.js";
import { buildVisualPrompt } from "./visual-prompt-builder.js";

const vendorRoot = path.join(process.cwd(), "vendor", "baoyu-skills", "skills");

test("buildVisualPrompt builds a cover prompt with selected dimensions and default aspect ratio", async () => {
  const result = await buildVisualPrompt({
    vendorRoot,
    catalog: getCatalog("baoyu-cover-image"),
    dimensions: {
      type: "hero",
      palette: "warm",
      rendering: "flat-vector",
      text: "title-only",
      mood: "balanced",
      font: "clean"
    },
    articleContext: "# 标题\n\n一段文章摘要"
  });

  assert.equal(result.aspectRatio, "16:9");
  assert.match(result.prompt, /## User Selected Dimensions/);
  assert.match(result.prompt, /Type: 视觉主图 \(hero\)/);
  assert.match(result.prompt, /Palette: 暖调 \(warm\)/);
  assert.match(result.prompt, /Rendering: 扁平矢量 \(flat-vector\)/);
  assert.match(result.prompt, /## Article Context/);
});

test("buildVisualPrompt falls back to inline base prompt when file is missing", async () => {
  const infographic = {
    ...getCatalog("baoyu-infographic"),
    basePromptFile: "references/missing-base-prompt.md",
    inlineBasePrompt: "# Inline infographic base"
  };

  const result = await buildVisualPrompt({
    vendorRoot,
    catalog: infographic,
    dimensions: {
      layout: "bento-grid",
      style: "craft-handmade"
    }
  });

  assert.match(result.prompt, /^# Inline infographic base/);
  assert.equal(result.aspectRatio, "1:1");
});

test("buildVisualPrompt creates per-image prompts from countKey dimensions", async () => {
  const result = await buildVisualPrompt({
    vendorRoot,
    catalog: getCatalog("baoyu-xhs-images"),
    dimensions: {
      preset: "notion",
      palette: "warm",
      count: "3"
    },
    articleContext: "# 小红书内容\n\n第一张\n\n第二张\n\n第三张"
  });

  assert.equal(result.aspectRatio, "3:4");
  assert.equal(result.perImagePrompts?.length, 3);
  assert.match(result.perImagePrompts?.[0] ?? "", /## Image Index 1\/3/);
  assert.match(result.perImagePrompts?.[2] ?? "", /## Image Index 3\/3/);
});

test("buildVisualPrompt splits illustrator prompts by article sections when count is implicit", async () => {
  const result = await buildVisualPrompt({
    vendorRoot,
    catalog: getCatalog("baoyu-article-illustrator"),
    dimensions: {
      style: "notion",
      palette: "warm"
    },
    articleContext: "# 文章\n\n## 第一章\n内容 A\n\n## 第二章\n内容 B"
  });

  assert.equal(result.aspectRatio, "16:9");
  assert.equal(result.perImagePrompts?.length, 2);
  assert.match(result.perImagePrompts?.[0] ?? "", /第一章/);
  assert.match(result.perImagePrompts?.[1] ?? "", /第二章/);
});

test("buildVisualPrompt clips illustrator per-image prompts to multiImageSpec.maxCount", async () => {
  const sections = Array.from({ length: 10 }, (_, i) => `## 第${i + 1}章\n内容 ${i + 1}`).join("\n\n");
  const result = await buildVisualPrompt({
    vendorRoot,
    catalog: getCatalog("baoyu-article-illustrator"),
    dimensions: {
      style: "notion",
      palette: "warm"
    },
    articleContext: `# 长文\n\n${sections}`
  });

  assert.equal(result.perImagePrompts?.length, 6);
  assert.match(result.perImagePrompts?.[0] ?? "", /## Image Index 1\/6/);
  assert.match(result.perImagePrompts?.[5] ?? "", /## Image Index 6\/6/);
});

test("buildVisualPrompt throws on missing required dimensions", async () => {
  await assert.rejects(
    () =>
      buildVisualPrompt({
        vendorRoot,
        catalog: getCatalog("baoyu-cover-image"),
        dimensions: {
          palette: "warm",
          rendering: "flat-vector",
          text: "title-only",
          mood: "balanced",
          font: "clean"
        }
      }),
    /Missing required dimension: type/
  );
});

test("buildVisualPrompt throws on invalid option values", async () => {
  await assert.rejects(
    () =>
      buildVisualPrompt({
        vendorRoot,
        catalog: getCatalog("baoyu-comic"),
        dimensions: {
          "art-style": "invalid-style",
          layout: "standard",
          tone: "warm",
          count: "2"
        }
      }),
    /Invalid option for dimension art-style/
  );
});
