import assert from "node:assert/strict";
import test from "node:test";
import { listVisualCatalogs, getCatalog } from "./skill-catalog-registry.js";
import { buildVisualPrompt } from "./visual-prompt-builder.js";
test("六入口都构造自包含说明与合法默认参数", async () => {
  for (const catalog of listVisualCatalogs()) {
    const result = await buildVisualPrompt({ catalog, dimensions: {}, articleContext: "用户材料" });
    assert.match(result.prompt, /用户材料/);
    assert.match(result.prompt, /工作台/);
    assert.match(result.prompt, /内容密度: 均衡 \(balanced\)/);
    assert.match(result.prompt, /阅读顺序|视觉层/);
    assert.ok(result.aspectRatio);
    assert.equal(result.perImagePrompts?.length ?? 1, catalog.multiImage ? Number(catalog.dimensions.find((item) => item.key === catalog.multiImageSpec?.countKey)?.default) : 1);
  }
});

test("所选密度和新增画幅实际进入提示词，并保留小红书封面与内页区分", async () => {
  for (const density of ["airy", "balanced", "rich"]) {
    const result = await buildVisualPrompt({ catalog: getCatalog("tuyan-cards"), dimensions: { density }, aspectRatio: "4:5" });
    assert.match(result.prompt, new RegExp(`内容密度: .*\\(${density}\\)`));
    assert.equal(result.aspectRatio, "4:5");
    assert.match(result.prompt, /封面用少量文字/);
    assert.match(result.prompt, /内容页标题降级/);
    if (density === "rich") assert.match(result.prompt, /实际材料.*必要时拆页.*不补造/);
  }
  const cover = await buildVisualPrompt({ catalog: getCatalog("tuyan-cover"), dimensions: {}, aspectRatio: "2.35:1" });
  assert.equal(cover.aspectRatio, "2.35:1");
  await assert.rejects(buildVisualPrompt({ catalog: getCatalog("tuyan-cover"), dimensions: { density: "unknown" } }), /Invalid option/);
});
test("拒绝未知旧参数、错误取值和不支持的画幅", async () => {
  const catalog = getCatalog("tuyan-cover");
  await assert.rejects(buildVisualPrompt({ catalog, dimensions: { obsolete: "value" } }), /重新选择/);
  await assert.rejects(buildVisualPrompt({ catalog, dimensions: { style: "unknown" } }), /Invalid option/);
  await assert.rejects(buildVisualPrompt({ catalog, dimensions: {}, aspectRatio: "99:1" }), /Unsupported aspect/);
});
test("材料完整保留且多图逐张编号", async () => {
  const articleContext = "保留正文".repeat(1000);
  const result = await buildVisualPrompt({ catalog: getCatalog("tuyan-cards"), dimensions: { count: "2" }, articleContext });
  assert.ok(result.prompt.includes(articleContext));
  assert.match(result.perImagePrompts![1]!, /Image Index 2\/2/);
});
