import test from "node:test";
import assert from "node:assert/strict";

import { listVisualCatalogs } from "./skill-catalog-registry.js";

test("卡片新增毛毡童话风格，其他入口和默认值保持", () => {
  const catalogs = listVisualCatalogs();
  assert.deepEqual(catalogs.map((catalog) => catalog.dimensions.find((dimension) => dimension.key === "style")!.options.length), [5, 4, 4, 4, 4, 2]);
  const cards = catalogs[0]!.dimensions.find((dimension) => dimension.key === "style")!.options;
  assert.deepEqual(cards.map((option) => option.value), ["cards-journal", "cards-bold", "cards-memo", "cards-felt-playground", "cards-editorial"]);
  for (const option of cards) assert.equal(option.previewPages![1]!.url, `/workflow-previews/${option.value}-${option.value === "cards-bold" ? "plan" : "structure"}.png`);
  assert.deepEqual(catalogs[5]!.dimensions.find((dimension) => dimension.key === "style")!.options.map((option) => option.value), ["slides-teaching", "slides-reporting"]);
});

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

test("六入口提供三档内容密度，画幅按用途扩充且保留默认值", () => {
  const expected = [
    ["3:4", "1:1", "16:9", "4:5"],
    ["3:4", "1:1", "16:9", "4:5"],
    ["3:4", "1:1", "16:9", "3:2", "4:3", "2.35:1"],
    ["3:4", "1:1", "16:9", "4:5"],
    ["16:9", "4:3", "3:2", "1:1"],
    ["16:9", "4:3"]
  ];
  listVisualCatalogs().forEach((catalog, index) => {
    assert.deepEqual(catalog.aspectRatios.map((ratio) => ratio.value), expected[index]);
    assert.equal(catalog.aspectRatios.filter((ratio) => ratio.default).length, 1);
    const density = catalog.dimensions.find((dimension) => dimension.key === "density")!;
    assert.equal(density.default, "balanced");
    assert.deepEqual(density.options.map((option) => option.value), ["airy", "balanced", "rich"]);
    assert.match(density.options[2]!.description!, /实际材料.*必要时拆页.*不补造/);
  });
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

test("毛毡童话模板按题材变化并传递真实材料与软件展示边界", () => {
  const cards = listVisualCatalogs()[0]!;
  const style = cards.dimensions.find(d => d.key === "style")!;
  const option = style.options.find(o => o.value === "cards-felt-playground")!;
  assert.equal(style.default, "cards-journal");
  assert.match(option.description!, /随题材变化|随主题变化/);
  assert.match(option.description!, /真实截图/);
  assert.equal(option.previewPages!.length, 4);
  assert.ok(cards.quickPresets!.some(p => p.dimensions.style === option.value));
});
