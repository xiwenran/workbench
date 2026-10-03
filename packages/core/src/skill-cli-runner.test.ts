import test from "node:test";
import assert from "node:assert/strict";

import { createSkillCliRunner } from "./skill-cli-runner.js";
import { BAOYU_IMAGINE_SKILL_SCHEMA } from "./skill-schemas/baoyu-imagine.js";

test("打包 CLI 使用 main.js 与结构化参数，只给所属 Electron 子任务注入 RunAsNode", async () => {
  const priorPackaged = process.env["CONTENT_WORKBENCH_PACKAGED"];
  const priorNode = process.env["CONTENT_WORKBENCH_NODE_PATH"];
  process.env["CONTENT_WORKBENCH_PACKAGED"] = "1";
  process.env["CONTENT_WORKBENCH_NODE_PATH"] = "/application/Electron";
  try {
    let invocation: import("./skill-cli-runner.js").SkillCliShellInvocation | undefined;
    const runner = createSkillCliRunner({ workspaceRoot: "/resources", execLike: async (value) => { invocation = value; return "{}"; } });
    await runner.run({ schema: BAOYU_IMAGINE_SKILL_SCHEMA, projectId: "p", outputDir: "/project/out", params: { "--prompt-file": "/project/a ' &.txt" } });
    assert.equal(invocation?.executable, "/application/Electron");
    assert.equal(invocation?.args?.[0], "/resources/vendor/baoyu-skills/skills/baoyu-imagine/scripts/main.js");
    assert.ok(invocation?.args?.includes("/project/a ' &.txt"));
    assert.deepEqual(invocation?.env, { ELECTRON_RUN_AS_NODE: "1" });
    assert.doesNotMatch(invocation?.cmd ?? "", /--import|tsx/);
  } finally {
    if (priorPackaged === undefined) delete process.env["CONTENT_WORKBENCH_PACKAGED"]; else process.env["CONTENT_WORKBENCH_PACKAGED"] = priorPackaged;
    if (priorNode === undefined) delete process.env["CONTENT_WORKBENCH_NODE_PATH"]; else process.env["CONTENT_WORKBENCH_NODE_PATH"] = priorNode;
  }
});

test("createSkillCliRunner builds the vendored baoyu imagine command and extracts output paths", async () => {
  let invocation:
    | {
        cmd: string;
        cwd?: string;
        env?: Record<string, string | undefined>;
      }
    | undefined;

  const runner = createSkillCliRunner({
    workspaceRoot: "/tmp/workspace",
    execLike: async (input) => {
      invocation = input;
      return JSON.stringify({
        outputPath: "/tmp/project/skills/baoyu-imagine/generated.png",
        mimeType: "image/png"
      });
    }
  });

  const result = await runner.run({
    schema: BAOYU_IMAGINE_SKILL_SCHEMA,
    projectId: "project-1",
    outputDir: "/tmp/project/skills/baoyu-imagine",
    params: {
      "--prompt-file": "/tmp/project/content/prompt.txt",
      "--output-stem": "generated",
      "--provider": "openai",
      "--quality": "2k",
      "--format": "png"
    },
    env: {
      OPENAI_API_KEY: "secret"
    }
  });

  assert.match(invocation?.cmd ?? "", /'node'/);
  assert.match(invocation?.cmd ?? "", /'--import'/);
  assert.match(invocation?.cmd ?? "", /'tsx'/);
  assert.match(invocation?.cmd ?? "", /baoyu-imagine\/scripts\/main\.ts/);
  assert.match(invocation?.cmd ?? "", /--prompt-file/);
  assert.match(invocation?.cmd ?? "", /--output-dir/);
  assert.match(invocation?.cmd ?? "", /--provider/);
  assert.doesNotMatch(invocation?.cmd ?? "", /--output-stem/);
  assert.doesNotMatch(invocation?.cmd ?? "", /--format/);
  assert.deepEqual(invocation?.env, {
    OPENAI_API_KEY: "secret"
  });
  assert.equal(result.outputPath, "/tmp/project/skills/baoyu-imagine/generated.png");
  assert.deepEqual(result.outputPaths, ["/tmp/project/skills/baoyu-imagine/generated.png"]);
  assert.deepEqual(result.parsed, {
    outputPath: "/tmp/project/skills/baoyu-imagine/generated.png",
    mimeType: "image/png"
  });
});

test("createSkillCliRunner validates required parameters before invoking the shell", async () => {
  const runner = createSkillCliRunner({
    workspaceRoot: "/tmp/workspace",
    execLike: async () => {
      throw new Error("should not run");
    }
  });

  await assert.rejects(
    () =>
      runner.run({
        schema: BAOYU_IMAGINE_SKILL_SCHEMA,
        projectId: "project-1",
        outputDir: "/tmp/project/skills/baoyu-imagine",
        params: {
          "--output-stem": "generated"
        }
      }),
    /Missing required skill parameter: --prompt-file/
  );
});
