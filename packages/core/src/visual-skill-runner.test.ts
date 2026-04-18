import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runCatalogVisual } from "./visual-skill-runner.js";
import type { AppSettings } from "./types.js";

function createSettings(): AppSettings {
  return {
    projectRoot: "/tmp/projects",
    providers: [],
    imageProviders: [
      {
        id: "image-1",
        kind: "openai-images",
        label: "Image Provider",
        apiKey: "test-key",
        model: "gpt-image-1"
      }
    ],
    extensions: []
  };
}

test("runCatalogVisual writes prompts and runs baoyu-imagine once per prompt", async () => {
  const workspaceRoot = process.cwd();
  const vendorRoot = path.join(workspaceRoot, "vendor", "baoyu-skills", "skills");
  const projectPath = await fs.mkdtemp(path.join(os.tmpdir(), "catalog-visual-project-"));
  await fs.mkdir(path.join(projectPath, "content"), { recursive: true });
  await fs.writeFile(
    path.join(projectPath, "content", "normalized.md"),
    "# 项目\n\n## 一\nA\n\n## 二\nB",
    "utf8"
  );

  const invocations: Array<{ cmd: string; env?: Record<string, string | undefined> }> = [];
  const result = await runCatalogVisual({
    skillName: "baoyu-article-illustrator",
    dimensions: {
      style: "notion",
      palette: "warm"
    },
    projectId: "project-1",
    projectPath,
    vendorRoot,
    workspaceRoot,
    settings: createSettings(),
    shellExec: async (input) => {
      invocations.push({ cmd: input.cmd, env: input.env });
      const outputStem = input.cmd.match(/'--output-stem' '([^']+)'/)?.[1] ?? "generated";
      const outputPath = path.join(projectPath, "visuals", `${outputStem}.png`);
      await fs.writeFile(outputPath, "png", "utf8");
      return JSON.stringify({ outputPath });
    }
  });

  assert.equal(result.promptFilePaths.length, 2);
  assert.equal(result.imagePaths.length, 2);
  assert.equal(invocations.length, 2);
  assert.match(invocations[0]?.cmd ?? "", /'--ar' '16:9'/);
  assert.equal(invocations[0]?.env?.OPENAI_API_KEY, "test-key");
});

test("runCatalogVisual wraps underlying failures with skill context", async () => {
  const workspaceRoot = process.cwd();
  const vendorRoot = path.join(workspaceRoot, "vendor", "baoyu-skills", "skills");
  const projectPath = await fs.mkdtemp(path.join(os.tmpdir(), "catalog-visual-fail-"));
  await fs.mkdir(path.join(projectPath, "content"), { recursive: true });
  await fs.writeFile(
    path.join(projectPath, "content", "normalized.md"),
    "# 项目\n\n正文",
    "utf8"
  );

  await assert.rejects(
    () =>
      runCatalogVisual({
        skillName: "baoyu-cover-image",
        dimensions: {
          type: "hero",
          palette: "warm",
          rendering: "flat-vector",
          text: "title-only",
          mood: "balanced",
          font: "clean"
        },
        projectId: "project-1",
        projectPath,
        vendorRoot,
        workspaceRoot,
        settings: createSettings(),
        shellExec: async () => {
          throw new Error("exec failed");
        }
      }),
    /\[visual-skill-runner\] baoyu-cover-image: exec failed/
  );
});
