import test from "node:test";
import assert from "node:assert/strict";
import type { SkillCatalog } from "@core/skill-catalog-types.js";
import { defaultSettingsDraft, EMPTY_SETTINGS, getVisibleQuickPresets, initialImageProviderId } from "./presets.js";

test("fresh draft uses Codex imaging while existing explicit choice wins", () => {
  assert.equal(defaultSettingsDraft(EMPTY_SETTINGS, "").imageProviders[0]?.kind, "codex-cli");
  const settings = {
    ...EMPTY_SETTINGS,
    imageProviders: [
      { id: "codex", kind: "codex-cli" as const, label: "Codex" },
      { id: "custom", kind: "openai-images" as const, label: "自定义" }
    ],
    defaultImageProviderId: "custom"
  };
  assert.equal(initialImageProviderId(settings), "custom");
  assert.equal(initialImageProviderId({ ...settings, defaultImageProviderId: "missing" }), "");
  assert.equal(defaultSettingsDraft(settings, "").imageProviders[0]?.id, "codex");
});

test("visible presets keep built-ins intact and add saved custom dimensions", () => {
  const catalog = {
    skillName: "test-skill",
    quickPresets: [
      { id: "one", label: "内置一", dimensions: { style: "warm" } },
      { id: "two", label: "内置二", dimensions: { style: "cool" } }
    ]
  } as unknown as SkillCatalog;
  const visible = getVisibleQuickPresets(catalog, {
    "test-skill": {
      hiddenBuiltinIds: ["one"],
      customPresets: [{ id: "custom-one", label: "自建", dimensions: { style: "warm" } }]
    }
  });
  assert.deepEqual(visible.map((item) => item.id), ["two", "custom-one"]);
  assert.equal(catalog.quickPresets.length, 2);
  assert.deepEqual(getVisibleQuickPresets(catalog).map((item) => item.id), ["one", "two"]);
});
