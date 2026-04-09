import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  getVendoredBaoyuImageGenStatus,
  getVendoredBaoyuImageGenEntry,
  getVendoredBaoyuImagineEntry,
  getVendoredImagineRunnerPreset,
  getPreferredVendoredImagineRunnerPreset
} from "./baoyu-skill-vendor.js";

test("getVendoredBaoyuImageGenEntry returns the expected local script path", () => {
  const entry = getVendoredBaoyuImageGenEntry("/Users/xili/xhsbj");

  assert.equal(
    entry,
    path.join(
      "/Users/xili/xhsbj",
      "vendor/baoyu-skills/skills/baoyu-image-gen/scripts/main.ts"
    )
  );
});

test("getVendoredImagineRunnerPreset builds a baoyu-image-gen compatible runner config", () => {
  const preset = getVendoredImagineRunnerPreset("/Users/xili/xhsbj");

  assert.equal(preset.enabled, false);
  assert.equal(preset.command, "npx");
  assert.deepEqual(preset.args.slice(0, 3), ["-y", "bun", path.join("/Users/xili/xhsbj", "vendor/baoyu-skills/skills/baoyu-image-gen/scripts/main.ts")]);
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

test("getVendoredBaoyuImageGenStatus reports missing and present script state", async () => {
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
});
