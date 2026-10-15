import assert from "node:assert/strict";
import test from "node:test";
import { listVisualCatalogs, getCatalog } from "./skill-catalog-registry.js";
import { buildVisualPrompt } from "./visual-prompt-builder.js";
test("六入口都构造自包含说明与合法默认参数", async () => {
  for (const catalog of listVisualCatalogs()) {
    const result = await buildVisualPrompt({ catalog, dimensions: {}, articleContext: "用户材料" });
    assert.match(result.prompt, /用户材料/);
    assert.match(result.prompt, /图言/);
    assert.match(result.prompt, /阅读顺序|视觉层/);
    assert.ok(result.aspectRatio);
    assert.equal(result.perImagePrompts?.length ?? 1, catalog.multiImage ? Number(catalog.dimensions.find((item) => item.key === catalog.multiImageSpec?.countKey)?.default) : 1);
  }
});
test("拒绝未知旧参数、错误取值和不支持的画幅", async () => {
  const catalog = getCatalog("tuyan-cover");
  await assert.rejects(buildVisualPrompt({ catalog, dimensions: { obsolete: "value" } }), /重新选择/);
  await assert.rejects(buildVisualPrompt({ catalog, dimensions: { composition: "unknown" } }), /Invalid option/);
  await assert.rejects(buildVisualPrompt({ catalog, dimensions: {}, aspectRatio: "99:1" }), /Unsupported aspect/);
});
test("材料完整保留且多图逐张编号", async () => {
  const articleContext = "保留正文".repeat(1000);
  const result = await buildVisualPrompt({ catalog: getCatalog("tuyan-cards"), dimensions: { count: "2" }, articleContext });
  assert.ok(result.prompt.includes(articleContext));
  assert.match(result.perImagePrompts![1]!, /Image Index 2\/2/);
});
