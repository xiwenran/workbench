import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  getCatalog,
  listVisualCatalogs
} from "./skill-catalog-registry.js";
import { readSkillCatalog } from "./skill-catalog-reader.js";

const workspaceRoot = process.cwd();
const vendorRoot = path.join(workspaceRoot, "vendor", "baoyu-skills", "skills");

test("listVisualCatalogs returns the 6 supported visual catalogs including slide deck", () => {
  const catalogs = listVisualCatalogs();

  assert.equal(catalogs.length, 6);
  assert.deepEqual(
    catalogs.map((catalog) => catalog.skillName).sort(),
    [
      "baoyu-article-illustrator",
      "baoyu-comic",
      "baoyu-cover-image",
      "baoyu-infographic",
      "baoyu-slide-deck",
      "baoyu-xhs-images"
    ]
  );
});

test("readSkillCatalog loads baoyu-cover-image with descriptor defaults", async () => {
  const catalog = await readSkillCatalog(vendorRoot, "baoyu-cover-image");

  assert.equal(catalog.displayName, "封面图");
  assert.equal(catalog.aspectRatios.find((item) => item.default)?.value, "16:9");
  assert.equal(catalog.dimensions.find((item) => item.key === "palette")?.options.length, 11);
  assert.equal(catalog.basePromptFile, "references/base-prompt.md");
});

test("readSkillCatalog loads baoyu-infographic with 21x21 dimensions", async () => {
  const catalog = await readSkillCatalog(vendorRoot, "baoyu-infographic");

  assert.equal(catalog.multiImage, false);
  assert.equal(catalog.dimensions.find((item) => item.key === "layout")?.options.length, 21);
  assert.equal(catalog.dimensions.find((item) => item.key === "style")?.options.length, 21);
  assert.ok(catalog.inlineBasePrompt);
});

test("readSkillCatalog loads baoyu-xhs-images as multi-image with count dimension", async () => {
  const catalog = await readSkillCatalog(vendorRoot, "baoyu-xhs-images");

  assert.equal(catalog.multiImage, true);
  assert.deepEqual(catalog.multiImageSpec, {
    minCount: 1,
    maxCount: 10,
    countKey: "count"
  });
  assert.equal(catalog.aspectRatios.length, 1);
  assert.equal(catalog.aspectRatios[0]?.value, "3:4");
});

test("readSkillCatalog loads baoyu-comic and baoyu-article-illustrator multi-image settings", async () => {
  const comic = await readSkillCatalog(vendorRoot, "baoyu-comic");
  const illustrator = await readSkillCatalog(vendorRoot, "baoyu-article-illustrator");

  assert.equal(comic.multiImageSpec?.maxCount, 8);
  assert.equal(comic.dimensions.find((item) => item.key === "preset")?.required, false);
  assert.equal(illustrator.multiImageSpec?.countKey, undefined);
  assert.match(illustrator.multiImageSpec?.description ?? "", /章节数自动决定/);
});

test("readSkillCatalog warns when frontmatter identity differs from registry descriptor", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "catalog-reader-"));
  const skillDir = path.join(tempRoot, "baoyu-cover-image");
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(
    path.join(skillDir, "SKILL.md"),
    `---
name: mismatched-cover
description: wrong description
version: 0.0.1
---

# Mock Skill
`,
    "utf8"
  );

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message?: unknown, ...args: unknown[]) => {
    warnings.push([message, ...args].map((value) => String(value)).join(" "));
  };

  try {
    const catalog = await readSkillCatalog(tempRoot, "baoyu-cover-image");
    assert.equal(catalog.skillName, getCatalog("baoyu-cover-image").skillName);
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /frontmatter identity mismatch/i);
});
