import test from "node:test";
import assert from "node:assert/strict";

import { listVisualCatalogs } from "./skill-catalog-registry.js";

test("visual catalog quickPresets reference only valid dimension values", () => {
  for (const catalog of listVisualCatalogs()) {
    const dimMap = new Map(catalog.dimensions.map((dim) => [dim.key, dim]));

    for (const preset of catalog.quickPresets ?? []) {
      for (const [key, value] of Object.entries(preset.dimensions)) {
        const dim = dimMap.get(key);
        assert.ok(
          dim,
          `[${catalog.skillName}] preset '${preset.id}' uses unknown dimension '${key}'`
        );

        const match = dim.options.find((opt) => opt.value === value);
        assert.ok(
          match,
          `[${catalog.skillName}] preset '${preset.id}' dimension '${key}' value '${value}' not in options`
        );
      }
    }
  }
});

test("visual catalog dimension defaults reference valid options", () => {
  for (const catalog of listVisualCatalogs()) {
    for (const dim of catalog.dimensions) {
      if (!dim.default) continue;
      const match = dim.options.find((opt) => opt.value === dim.default);
      assert.ok(
        match,
        `[${catalog.skillName}] dimension '${dim.key}' default '${dim.default}' not in options`
      );
    }
  }
});

test("visual catalogs expose screenshot directories for thumbnail-backed dimensions", () => {
  const catalogs = new Map(listVisualCatalogs().map((catalog) => [catalog.skillName, catalog]));

  assert.equal(
    catalogs.get("baoyu-xhs-images")?.dimensions.find((dim) => dim.key === "style")?.screenshotDir,
    "xhs-images-styles"
  );
  assert.equal(
    catalogs.get("baoyu-xhs-images")?.dimensions.find((dim) => dim.key === "layout")?.screenshotDir,
    "xhs-images-layouts"
  );
  assert.equal(
    catalogs.get("baoyu-infographic")?.dimensions.find((dim) => dim.key === "layout")
      ?.screenshotDir,
    "infographic-layouts"
  );
  assert.equal(
    catalogs.get("baoyu-infographic")?.dimensions.find((dim) => dim.key === "style")
      ?.screenshotDir,
    "infographic-styles"
  );
  assert.equal(
    catalogs.get("baoyu-comic")?.dimensions.find((dim) => dim.key === "layout")?.screenshotDir,
    "comic-layouts"
  );
  assert.equal(
    catalogs.get("baoyu-comic")?.dimensions.find((dim) => dim.key === "art-style")?.screenshotDir,
    undefined
  );
  assert.equal(
    catalogs.get("baoyu-article-illustrator")?.dimensions.find((dim) => dim.key === "style")
      ?.screenshotDir,
    "article-illustrator-styles"
  );
});
