import path from "node:path";

import type { SkillParamDef, SkillParamSchema, SkillOutputDef } from "./skill-param-schema.js";

export interface SkillCliShellInvocation {
  cmd: string;
  executable?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
}

export type ExecLike = (input: SkillCliShellInvocation) => Promise<string>;

export interface SkillCliRunner {
  run(input: {
    schema: SkillParamSchema;
    params: Record<string, string | number | boolean>;
    projectId: string;
    outputDir: string;
    env?: Record<string, string | undefined>;
  }): Promise<{
    outputPath?: string;
    outputPaths?: string[];
    stdout: string;
    parsed: unknown;
  }>;
}

export function shellQuote(value: string) {
  // null byte 在 POSIX shell 中会截断参数，需过滤
  const safe = value.replaceAll("\x00", "");
  return `'${safe.replaceAll("'", `'\\''`)}'`;
}

export function joinCommand(command: string, args: string[]) {
  return [command, ...args].map(shellQuote).join(" ");
}

function isEmptyValue(value: string | number | boolean | undefined) {
  return value === undefined || value === "";
}

function resolveParamValue(
  param: SkillParamDef,
  params: Record<string, string | number | boolean>,
  outputDir: string
) {
  if (param.key === "--output-dir") {
    return params[param.key] ?? outputDir;
  }

  return params[param.key];
}

function validateRequiredParams(
  schema: SkillParamSchema,
  params: Record<string, string | number | boolean>,
  outputDir: string
) {
  for (const param of schema.params) {
    if (!param.required) {
      continue;
    }

    const value = resolveParamValue(param, params, outputDir);
    if (param.type === "toggle") {
      if (value !== true) {
        throw new Error(`Missing required skill parameter: ${param.key}`);
      }
      continue;
    }

    if (isEmptyValue(value)) {
      throw new Error(`Missing required skill parameter: ${param.key}`);
    }
  }
}

function buildRuntimeCommand(workspaceRoot: string, schema: SkillParamSchema) {
  const entryPath = path.join(
    workspaceRoot,
    "vendor/baoyu-skills/skills",
    schema.skillName,
    process.env["CONTENT_WORKBENCH_PACKAGED"] === "1" ? schema.cliRelativePath.replace(/\.ts$/, ".js") : schema.cliRelativePath
  );

  if (process.env["CONTENT_WORKBENCH_PACKAGED"] === "1") {
    return { command: process.env["CONTENT_WORKBENCH_NODE_PATH"] ?? "node", args: [entryPath] };
  }

  if (schema.runtime === "bun") {
    return {
      command: "bun",
      args: [entryPath]
    };
  }

  return {
    command: "node",
    args: ["--import", "tsx", entryPath]
  };
}

function appendParamArgs(
  args: string[],
  param: SkillParamDef,
  params: Record<string, string | number | boolean>,
  outputDir: string
) {
  const value = resolveParamValue(param, params, outputDir);

  if (value === undefined) {
    return;
  }

  if (param.position !== undefined) {
    if (value !== "") {
      args.push(String(value));
    }
    return;
  }

  if (param.type === "toggle") {
    if (value === param.default) {
      return;
    }

    if (value === true) {
      args.push(param.key);
      return;
    }

    if (value === false && param.falseKey) {
      args.push(param.falseKey);
    }
    return;
  }

  if (value === param.default || value === "") {
    return;
  }

  args.push(param.key, String(value));
}

function parseStdout(stdout: string): unknown {
  try {
    return JSON.parse(stdout) as unknown;
  } catch {
    return {};
  }
}

function normalizeOutputPath(candidate: unknown, outputDir: string) {
  if (typeof candidate !== "string" || !candidate.trim()) {
    return undefined;
  }

  return path.isAbsolute(candidate) ? candidate : path.join(outputDir, candidate);
}

function collectOutputPaths(parsed: unknown, outputs: SkillOutputDef[], outputDir: string) {
  const resolved: string[] = [];

  for (const output of outputs) {
    if (output.pathFrom === "outputDir") {
      resolved.push(
        output.destinationHint ? path.join(outputDir, output.destinationHint) : outputDir
      );
      continue;
    }

    if (!output.field || !parsed || typeof parsed !== "object") {
      continue;
    }

    const raw = (parsed as Record<string, unknown>)[output.field];
    if (Array.isArray(raw)) {
      for (const item of raw) {
        const next = normalizeOutputPath(item, outputDir);
        if (next) {
          resolved.push(next);
        }
      }
      continue;
    }

    const next = normalizeOutputPath(raw, outputDir);
    if (next) {
      resolved.push(next);
    }
  }

  return resolved;
}

export function createSkillCliRunner(opts: {
  workspaceRoot: string;
  execLike: ExecLike;
}): SkillCliRunner {
  return {
    async run(input) {
      validateRequiredParams(input.schema, input.params, input.outputDir);

      const runtime = buildRuntimeCommand(opts.workspaceRoot, input.schema);
      const args = [...runtime.args];
      for (const param of input.schema.params) {
        appendParamArgs(args, param, input.params, input.outputDir);
      }

      const stdout = await opts.execLike({
        cmd: joinCommand(runtime.command, args),
        ...(process.env["CONTENT_WORKBENCH_PACKAGED"] === "1" ? { executable: runtime.command, args } : {}),
        env: process.env["CONTENT_WORKBENCH_PACKAGED"] === "1" && process.env["CONTENT_WORKBENCH_NODE_PATH"]
          ? { ...input.env, ELECTRON_RUN_AS_NODE: "1" } : input.env
      });
      const parsed = parseStdout(stdout);
      const outputPaths = collectOutputPaths(parsed, input.schema.outputs, input.outputDir);

      return {
        outputPath: outputPaths[0],
        outputPaths: outputPaths.length > 0 ? outputPaths : undefined,
        stdout,
        parsed
      };
    }
  };
}
