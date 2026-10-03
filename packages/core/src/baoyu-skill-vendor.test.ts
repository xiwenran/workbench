import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

test("打包资源入口为 main.js，开发资源仍为 main.ts", async () => {
  const { getVendoredSkillEntry } = await import("./baoyu-skill-vendor.js");
  const prior = process.env["CONTENT_WORKBENCH_PACKAGED"];
  try {
    process.env["CONTENT_WORKBENCH_PACKAGED"] = "1";
    assert.equal(getVendoredSkillEntry("/resources", "baoyu-imagine"), "/resources/vendor/baoyu-skills/skills/baoyu-imagine/scripts/main.js");
    delete process.env["CONTENT_WORKBENCH_PACKAGED"];
    assert.equal(getVendoredSkillEntry("/workspace", "baoyu-imagine"), "/workspace/vendor/baoyu-skills/skills/baoyu-imagine/scripts/main.ts");
  } finally {
    if (prior === undefined) delete process.env["CONTENT_WORKBENCH_PACKAGED"]; else process.env["CONTENT_WORKBENCH_PACKAGED"] = prior;
  }
});

import {
  getVendoredBaoyuImageGenStatus,
  getVendoredBaoyuImageGenEntry,
  getVendoredBaoyuImagineEntry,
  getVendoredSkillStatus,
  getVendoredImagineRunnerPreset,
  getPreferredVendoredImagineRunnerPreset
} from "./baoyu-skill-vendor.js";

test("getVendoredBaoyuImageGenEntry returns the expected local script path", () => {
  const entry = getVendoredBaoyuImageGenEntry("/workspace");

  assert.equal(
    entry,
    path.join(
      "/workspace",
      "vendor/baoyu-skills/skills/baoyu-image-gen/scripts/main.ts"
    )
  );
});

test("getVendoredImagineRunnerPreset builds a baoyu-image-gen compatible runner config", () => {
  const preset = getVendoredImagineRunnerPreset("/workspace");

  assert.equal(preset.enabled, false);
  assert.equal(preset.command, "npx");
  assert.deepEqual(preset.args.slice(0, 3), ["-y", "bun", path.join("/workspace", "vendor/baoyu-skills/skills/baoyu-image-gen/scripts/main.ts")]);
  assert.equal(preset.contract, "baoyu-image-gen");
});

test("getPreferredVendoredImagineRunnerPreset prefers baoyu-imagine when present", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-vendor-"));
  const imagineEntry = getVendoredBaoyuImagineEntry(tempRoot);
  await fs.mkdir(path.dirname(imagineEntry), { recursive: true });
  await fs.writeFile(imagineEntry, "console.log('real imagine')\n", "utf8");

  const preset = await getPreferredVendoredImagineRunnerPreset(tempRoot);

  assert.deepEqual(preset.args.slice(0, 3), ["-y", "bun", imagineEntry]);
  assert.equal(preset.contract, "baoyu-image-gen");
});

test("getVendored skill status reports cli and knowledge layouts correctly", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-vendor-"));

  const missing = await getVendoredBaoyuImageGenStatus(tempRoot);
  assert.equal(missing.available, false);
  assert.equal(missing.isStub, false);
  assert.equal(missing.layout.scripts, false);
  assert.equal(missing.layout.prompts, false);
  assert.equal(missing.layout.references, false);

  const scriptPath = getVendoredBaoyuImageGenEntry(tempRoot);
  await fs.mkdir(path.dirname(scriptPath), { recursive: true });
  await fs.mkdir(path.join(tempRoot, "vendor/baoyu-skills/skills/baoyu-image-gen/prompts"), { recursive: true });
  await fs.mkdir(path.join(tempRoot, "vendor/baoyu-skills/skills/baoyu-image-gen/references"), { recursive: true });
  await fs.writeFile(
    scriptPath,
    "console.error('This is a compatibility stub for vendored baoyu-image-gen.')\n",
    "utf8"
  );

  const present = await getVendoredBaoyuImageGenStatus(tempRoot);
  assert.equal(present.available, true);
  assert.equal(present.entryPath, scriptPath);
  assert.equal(present.isStub, true);
  assert.equal(present.layout.scripts, true);
  assert.equal(present.layout.prompts, true);
  assert.equal(present.layout.references, true);
  const skillRoot = path.join(
    tempRoot,
    "vendor/baoyu-skills/skills/baoyu-cover-image"
  );
  await fs.mkdir(path.join(skillRoot, "references"), { recursive: true });
  await fs.writeFile(
    path.join(skillRoot, "SKILL.md"),
    "---\nname: baoyu-cover-image\n---\n",
    "utf8"
  );

  const status = await getVendoredSkillStatus(tempRoot, "baoyu-cover-image");

  assert.equal(status.available, true);
  assert.equal(status.kind, "knowledge");
  assert.equal(
    status.entryPath,
    path.join(skillRoot, "scripts/main.ts")
  );
  assert.equal(status.isStub, false);
  assert.equal(status.layout.scripts, false);
  assert.equal(status.layout.prompts, false);
  assert.equal(status.layout.references, true);
});
