import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { TranslationWorkflow } from "./translation-workflow.js";

test("TranslationWorkflow splits long content and writes translation output", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cw-translation-"));
  const projectPath = path.join(tempRoot, "project");
  await fs.mkdir(path.join(projectPath, "translations"), { recursive: true });

  const workflow = new TranslationWorkflow({
    provider: {
      async chat(input) {
        return {
          text: `[${input.targetLanguage}] ${input.content.slice(0, 30)}`
        };
      }
    },
    chunkThreshold: 40,
    chunkSize: 40
  });

  const result = await workflow.run({
    projectPath,
    sourceContent:
      "Paragraph one with enough words to force chunking.\n\nParagraph two also has enough words to force chunking and merge.",
    sourceLanguage: "en",
    targetLanguage: "zh-CN",
    mode: "standard"
  });

  assert.equal(result.chunks.length >= 2, true);
  const output = await fs.readFile(result.outputPath, "utf8");
  assert.match(output, /\[zh-CN\]/);
});
