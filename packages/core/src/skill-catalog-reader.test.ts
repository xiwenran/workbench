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
  }
  await assert.rejects(readSkillCatalog("obsolete-workflow"), /重新选择/);
});
