import assert from "node:assert/strict";
import test from "node:test";
import { groupSkills } from "./skill-groups.js";
import type { NativeSkill } from "@core/conversation-types.js";

test("说明归组保留同源入口、多来源与同名不同说明，失败项独立，搜索命中组内路径", () => {
  const skill = (path: string, sourceKey: string, contentHash: string): NativeSkill => ({ name: "同名", description: "说明", path, identity: { status: "checked", sourceKey, contentHash } });
  const first = skill("/first/SKILL.md", "first", "same");
  const alias = skill("/alias/SKILL.md", "first", "same");
  const second = { ...skill("/second/SKILL.md", "second", "same"), enabled: false };
  const different = skill("/different/SKILL.md", "different", "different");
  const failed: NativeSkill = { name: "同名", description: "说明", path: "/failed/SKILL.md", identity: { status: "unchecked", reason: "读取失败" } };
  assert.match(groupSkills([first, alias])[0].note, /同一来源/);
  const groups = groupSkills([first, alias, second, different, failed, { ...failed, path: "/other-failed/SKILL.md" }]);
  assert.equal(groups.length, 4);
  assert.ok(groups.every((group) => group.conflictNames.includes("同名")));
  assert.match(groups[0].note, /说明相同，多个来源/);
  assert.deepEqual(groups[0].sources, [first, alias, second]);
  assert.equal(groups[0].sources[2].enabled, false);
  assert.match(groups[2].note, /未完成重复检查：读取失败/);
  assert.deepEqual(groupSkills([first, second, different], "second")[0].sources, [first, second]);
  assert.deepEqual(groupSkills([first, different], "different")[0].conflictNames, ["同名"]);
  assert.deepEqual(groupSkills([first, { ...different, name: "其他名称" }])[0].conflictNames, []);
  assert.deepEqual(groupSkills([first, { ...first }])[0].conflictNames, []);
});
