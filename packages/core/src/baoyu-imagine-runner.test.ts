import test from "node:test";
import assert from "node:assert/strict";

import {
  buildBaoyuImagineSmokeCommand,
  createBaoyuImagineRunner
} from "./baoyu-imagine-runner.js";

test("createBaoyuImagineRunner writes prompt artifacts through the configured command", async () => {
  let invocation:
    | {
        cmd: string;
        cwd?: string;
      }
    | undefined;

  const runner = createBaoyuImagineRunner(
    {
      enabled: true,
      command: "bun",
      args: ["run", "baoyu-imagine"],
      workingDirectory: "/tmp/baoyu-skills",
      outputFormat: "png"
    },
    async (input) => {
      invocation = input;
      return JSON.stringify({
        outputPath: "/tmp/project/visual/cover/runner-image.png",
        mimeType: "image/png",
        extension: "png"
      });
    }
  );

  const result = await runner.generate({
    prompt: "A bold editorial cover image",
    promptPath: "/tmp/project/visual/cover/prompt.txt",
    outputDir: "/tmp/project/visual/cover",
    stem: "runner-image"
  });

  assert.equal(invocation?.cwd, "/tmp/baoyu-skills");
  assert.match(invocation?.cmd ?? "", /'bun'/);
  assert.match(invocation?.cmd ?? "", /'baoyu-imagine'/);
  assert.match(invocation?.cmd ?? "", /--prompt-file/);
  assert.equal(result.outputPath, "/tmp/project/visual/cover/runner-image.png");
  assert.equal(result.extension, "png");
});

test("createBaoyuImagineRunner supports baoyu-image-gen style promptfiles and image output", async () => {
  let invocation:
    | {
        cmd: string;
        cwd?: string;
      }
    | undefined;

  const runner = createBaoyuImagineRunner(
    {
      enabled: true,
      command: "npx",
      args: ["-y", "bun", "/tmp/vendor/baoyu-skills/skills/baoyu-image-gen/scripts/main.ts"],
      workingDirectory: "/tmp/vendor/baoyu-skills",
      outputFormat: "png",
      contract: "baoyu-image-gen"
    },
    async (input) => {
      invocation = input;
      return JSON.stringify({
        outputPath: "/tmp/project/visual/cover/generated.png",
        mimeType: "image/png",
        extension: "png"
      });
    }
  );

  await runner.generate({
    prompt: "A bold editorial cover image",
    promptPath: "/tmp/project/visual/cover/prompt.txt",
    outputDir: "/tmp/project/visual/cover",
    stem: "generated"
  });

  assert.match(invocation?.cmd ?? "", /--promptfiles/);
  assert.match(invocation?.cmd ?? "", /--image/);
  assert.match(invocation?.cmd ?? "", /--json/);
});

test("buildBaoyuImagineSmokeCommand reuses configured runtime and appends help", () => {
  const cmd = buildBaoyuImagineSmokeCommand({
    enabled: true,
    command: "node",
    args: ["--import", "tsx", "/tmp/vendor/baoyu-skills/skills/baoyu-imagine/scripts/main.ts"],
    workingDirectory: "/tmp/vendor/baoyu-skills",
    outputFormat: "png",
    contract: "baoyu-image-gen"
  });

  assert.match(cmd, /'node'/);
  assert.match(cmd, /'--import'/);
  assert.match(cmd, /'tsx'/);
  assert.match(cmd, /baoyu-imagine\/scripts\/main\.ts/);
  assert.match(cmd, /'--help'/);
});
