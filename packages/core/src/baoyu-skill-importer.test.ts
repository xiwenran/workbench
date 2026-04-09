import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  importBaoyuImageGenFromLocalCheckout,
  importBaoyuSkillsFromLocalCheckout
} from "./baoyu-skill-importer.js";
import {
  getVendoredBaoyuImageGenStatus,
  getVendoredBaoyuImagineStatus
} from "./baoyu-skill-vendor.js";

test("importBaoyuImageGenFromLocalCheckout copies minimal upstream files into vendor workspace", async () => {
  const sourceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-source-"));
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-workspace-"));

  const sourceSkillRoot = path.join(sourceRoot, "skills/baoyu-image-gen");
  await fs.mkdir(path.join(sourceSkillRoot, "scripts"), { recursive: true });
  await fs.mkdir(path.join(sourceSkillRoot, "prompts"), { recursive: true });
  await fs.mkdir(path.join(sourceSkillRoot, "references"), { recursive: true });
  await fs.writeFile(path.join(sourceSkillRoot, "SKILL.md"), "# Real Skill\n", "utf8");
  await fs.writeFile(path.join(sourceSkillRoot, "scripts/main.ts"), "console.log('real')\n", "utf8");
  await fs.writeFile(path.join(sourceSkillRoot, "prompts/base.md"), "prompt body\n", "utf8");
  await fs.writeFile(path.join(sourceSkillRoot, "references/style.md"), "reference body\n", "utf8");

  const result = await importBaoyuImageGenFromLocalCheckout({
    sourceRoot,
    workspaceRoot
  });

  assert.equal(result.importedFiles.length, 4);
  assert.equal(result.vendorRoot, path.join(workspaceRoot, "vendor/baoyu-skills/skills/baoyu-image-gen"));

  const status = await getVendoredBaoyuImageGenStatus(workspaceRoot);
  assert.equal(status.available, true);
  assert.equal(status.isStub, false);
  assert.equal(status.layout.scripts, true);
  assert.equal(status.layout.prompts, true);
  assert.equal(status.layout.references, true);
});

test("importBaoyuSkillsFromLocalCheckout can import baoyu-imagine alongside baoyu-image-gen", async () => {
  const sourceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-source-"));
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-workspace-"));

  const imageGenRoot = path.join(sourceRoot, "skills/baoyu-image-gen");
  const imagineRoot = path.join(sourceRoot, "skills/baoyu-imagine");

  await fs.mkdir(path.join(imageGenRoot, "scripts/providers"), { recursive: true });
  await fs.mkdir(path.join(imagineRoot, "scripts/providers"), { recursive: true });
  await fs.mkdir(path.join(imagineRoot, "references/config"), { recursive: true });

  await fs.writeFile(path.join(imageGenRoot, "SKILL.md"), "# Legacy Skill\n", "utf8");
  await fs.writeFile(path.join(imageGenRoot, "scripts/main.ts"), "console.log('legacy')\n", "utf8");
  await fs.writeFile(path.join(imageGenRoot, "scripts/types.ts"), "export type T = string;\n", "utf8");
  await fs.writeFile(
    path.join(imageGenRoot, "scripts/providers/openai.ts"),
    "export const ok = true;\n",
    "utf8"
  );
  await fs.writeFile(path.join(imagineRoot, "SKILL.md"), "# Imagine Skill\n", "utf8");
  await fs.writeFile(path.join(imagineRoot, "scripts/main.ts"), "console.log('imagine')\n", "utf8");
  await fs.writeFile(path.join(imagineRoot, "scripts/types.ts"), "export type T = string;\n", "utf8");
  await fs.writeFile(
    path.join(imagineRoot, "scripts/providers/openai.ts"),
    "export const ok = true;\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(imagineRoot, "references/config/first-time-setup.md"),
    "setup\n",
    "utf8"
  );

  const result = await importBaoyuSkillsFromLocalCheckout({
    sourceRoot,
    workspaceRoot,
    skills: ["baoyu-image-gen", "baoyu-imagine"]
  });

  assert.deepEqual(result.importedSkills.sort(), ["baoyu-image-gen", "baoyu-imagine"]);

  const imageGenStatus = await getVendoredBaoyuImageGenStatus(workspaceRoot);
  const imagineStatus = await getVendoredBaoyuImagineStatus(workspaceRoot);

  assert.equal(imageGenStatus.available, true);
  assert.equal(imageGenStatus.isStub, false);
  assert.equal(imagineStatus.available, true);
  assert.equal(imagineStatus.isStub, false);
  assert.equal(imagineStatus.layout.references, true);
  await assert.doesNotReject(async () =>
    fs.readFile(
      path.join(workspaceRoot, "vendor/baoyu-skills/skills/baoyu-imagine/scripts/types.ts"),
      "utf8"
    )
  );
  await assert.doesNotReject(async () =>
    fs.readFile(
      path.join(
        workspaceRoot,
        "vendor/baoyu-skills/skills/baoyu-imagine/scripts/providers/openai.ts"
      ),
      "utf8"
    )
  );
});
