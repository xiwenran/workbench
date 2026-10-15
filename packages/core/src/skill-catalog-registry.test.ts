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

test("风格使用真实 PNG，小红书整套四页且参数不引用参考文件", () => {
  for (const catalog of listVisualCatalogs()) {
    for (const dimension of catalog.dimensions) {
      assert.equal("screenshotDir" in dimension, false);
      for (const option of dimension.options) {
        assert.equal("referenceFile" in option, false);
        assert.ok(option.description);
        if (option.previewUrl) {
          assert.match(option.previewUrl, /^\/workflow-previews\/[a-z-]+\.png$/);
          if (catalog.skillName === "tuyan-cards") {
            assert.equal(option.previewPages?.length, 4);
            assert.deepEqual(option.previewPages!.map((page) => page.label), ["封面", "内容 1", "内容 2", "收尾"]);
            assert.equal(option.previewPages![0]!.url, option.previewUrl);
            assert.equal(new Set(option.previewPages!.map((page) => page.url)).size, 4);
            for (const page of option.previewPages!) assert.match(page.url, /^\/workflow-previews\/[a-z-]+\.png$/);
          } else assert.equal(option.previewPages, undefined);
        }
      }
    }
  }
});
