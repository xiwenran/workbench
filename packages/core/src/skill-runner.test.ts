import test from "node:test";
import assert from "node:assert/strict";

import { SkillRunner, type SkillServiceAdapter } from "./skill-runner.js";
import type { WorkbenchSkill } from "./skill-types.js";

test("SkillRunner executes built-in content tools through the service adapter", async () => {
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
    runContentTool: async (input) => {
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
        name: "tuyan-html",
        providerId: "image-1",
        params: {
          markdown: "# 测试正文"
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
      skillName: "tuyan-html",
      providerId: "image-1",
      projectId: "project-1",
      params: {
        markdown: "# 测试正文"
      }
    }
  ]);
  assert.deepEqual(progress, [
    "tuyan-html:running",
    "tuyan-html:done"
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
    runContentTool: async () => ({ outputPath: "/tmp/generated.png", outputPaths: ["/tmp/generated.png"] }),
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
        skillName: "tuyan-cover",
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
      skillName: "tuyan-cover",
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
    "运行 tuyan-cover:running",
    "运行 tuyan-cover:done"
  ]);
});
