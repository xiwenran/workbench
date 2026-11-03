import assert from "node:assert/strict";
import test from "node:test";
import { readSkillCatalog } from "./skill-catalog-reader.js";
import { listVisualCatalogs } from "./skill-catalog-registry.js";
test("六个原创目录不依赖外部目录且未知入口明确失败", async () => {
  const catalogs = listVisualCatalogs();
  assert.deepEqual(catalogs.map((item) => item.skillName), ["tuyan-cards", "tuyan-infographic", "tuyan-cover", "tuyan-comic", "tuyan-illustration", "tuyan-slides"]);
  for (const item of catalogs) {
    assert.equal(await readSkillCatalog(item.skillName), item);
    assert.ok(item.inlineBasePrompt);
    assert.equal("basePromptFile" in item, false);
    const visible = item.dimensions.filter((dimension) => !["count", "slides", "density"].includes(dimension.key));
    assert.deepEqual(visible.map((dimension) => dimension.key), ["style"]);
    assert.equal(visible[0]!.options.length, item.skillName === "tuyan-slides" ? 2 : item.skillName === "tuyan-cards" ? 5 : 4);
    for (const option of visible[0]!.options) {
      assert.match(option.previewUrl!, /\.png$/);
      assert.ok(option.description && option.description.length > 30);
      assert.equal(option.previewPages?.length ?? 1, item.skillName === "tuyan-cards" ? 4 : 1);
    }
  }
  await assert.rejects(readSkillCatalog("obsolete-workflow"), /重新选择/);
});
