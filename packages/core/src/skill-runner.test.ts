import test from "node:test";
import assert from "node:assert/strict";

import { SkillRunner, type SkillServiceAdapter } from "./skill-runner.js";
import type { WorkbenchSkill } from "./skill-types.js";

test("SkillRunner executes vendored skill steps through the service adapter", async () => {
  const calls: Array<{
    skillName: string;
    params: Record<string, string | number | boolean>;
    projectId: string;
    providerId?: string;
  }> = [];
  const progress: string[] = [];

  const adapter: SkillServiceAdapter = {
    enhanceContent: async () => ({ outputPath: "", text: "" }),
    translateProject: async () => ({ outputPath: "" }),
    generateVisual: async () => ({ imagePath: "", imagePaths: [] }),
    runCatalogVisualSkill: async () => ({ imagePaths: [], promptFilePaths: [] }),
    exportHtml: async () => ({ outputPath: "" }),
    exportPptx: async () => ({ outputPath: "" }),
    runVendoredSkill: async (input) => {
      calls.push(input);
      return { outputPath: "/tmp/generated.png", outputPaths: ["/tmp/generated.png"] };
    },
    getDefaultProviderId: () => "llm-1",
    getDefaultImageProviderId: () => "image-1"
  };

  const skill: WorkbenchSkill = {
    id: "skill-1",
    name: "Runner",
    description: "Runner",
    steps: [
      {
        type: "skill",
        name: "baoyu-imagine",
        providerId: "image-1",
        params: {
          "--prompt-file": "/tmp/prompt.txt",
          "--output-stem": "generated"
        }
      }
    ]
  };

  const runner = new SkillRunner(adapter);
  await runner.run(skill, "project-1", (item) => {
    progress.push(`${item.stepName}:${item.status}`);
  });

  assert.deepEqual(calls, [
    {
      skillName: "baoyu-imagine",
      providerId: "image-1",
      projectId: "project-1",
      params: {
        "--prompt-file": "/tmp/prompt.txt",
        "--output-stem": "generated"
      }
    }
  ]);
  assert.deepEqual(progress, [
    "baoyu-imagine:running",
    "baoyu-imagine:done"
  ]);
});

test("SkillRunner executes catalog visual steps through the service adapter", async () => {
  const calls: Array<{
    skillName: string;
    dimensions: Record<string, string>;
    projectId: string;
    providerId?: string;
    aspectRatio?: string;
  }> = [];
  const progress: string[] = [];

  const adapter: SkillServiceAdapter = {
    enhanceContent: async () => ({ outputPath: "", text: "" }),
    translateProject: async () => ({ outputPath: "" }),
    generateVisual: async () => ({ imagePath: "", imagePaths: [] }),
    runCatalogVisualSkill: async (input) => {
      calls.push(input);
      return { imagePaths: ["/tmp/generated.png"], promptFilePaths: ["/tmp/prompt.md"] };
    },
    exportHtml: async () => ({ outputPath: "" }),
    exportPptx: async () => ({ outputPath: "" }),
    runVendoredSkill: async () => ({ outputPath: "/tmp/generated.png", outputPaths: ["/tmp/generated.png"] }),
    getDefaultProviderId: () => "llm-1",
    getDefaultImageProviderId: () => "image-1"
  };

  const skill: WorkbenchSkill = {
    id: "skill-catalog",
    name: "Catalog Runner",
    description: "Catalog Runner",
    steps: [
      {
        type: "catalog-visual",
        skillName: "baoyu-cover-image",
        providerId: "image-1",
        aspectRatio: "1:1",
        dimensions: {
          type: "hero",
          palette: "warm",
          rendering: "flat-vector",
          text: "title-only",
          mood: "balanced",
          font: "clean"
        }
      }
    ]
  };

  const runner = new SkillRunner(adapter);
  await runner.run(skill, "project-2", (item) => {
    progress.push(`${item.stepName}:${item.status}`);
  });

  assert.deepEqual(calls, [
    {
      skillName: "baoyu-cover-image",
      providerId: "image-1",
      aspectRatio: "1:1",
      projectId: "project-2",
      dimensions: {
        type: "hero",
        palette: "warm",
        rendering: "flat-vector",
        text: "title-only",
        mood: "balanced",
        font: "clean"
      }
    }
  ]);
  assert.deepEqual(progress, [
    "运行 baoyu-cover-image:running",
    "运行 baoyu-cover-image:done"
  ]);
});
