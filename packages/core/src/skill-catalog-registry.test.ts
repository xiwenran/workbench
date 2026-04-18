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
